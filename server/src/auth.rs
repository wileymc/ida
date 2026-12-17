use axum::{extract::FromRequestParts, http::request::Parts};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{debug, warn};

use crate::db::CloudDB;

/// User information extracted from Google OAuth token
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthenticatedUser {
    pub email: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub picture: Option<String>,
    pub org_ids: Vec<String>,       // Organizations user has access to
    pub writable_orgs: Vec<String>, // Organizations user can write to
}

pub use ::auth::AuthError;
pub async fn validate_google_token(
    access_token: &str,
) -> Result<(String, String, Option<String>), AuthError> {
    let test_bypass = std::env::var("IDA_TEST_AUTH_BYPASS")
        .map(|value| matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"))
        .unwrap_or(false);

    if cfg!(test) || test_bypass {
        if let Some(email) = access_token.strip_prefix("test-token:") {
            let email = email.to_lowercase();
            return Ok((email.clone(), "Test User".to_string(), None));
        }
        if access_token == "test-token" {
            return Ok((
                "test@example.com".to_string(),
                "Test User".to_string(),
                None,
            ));
        }
    }

    ::auth::validate_google_token(access_token).await
}

/// State required for auth extraction
#[derive(Clone)]
pub struct AuthState {
    pub db: Arc<CloudDB>,
}

/// Extractor for authenticated users from request headers or cookies
impl FromRequestParts<Arc<AuthState>> for AuthenticatedUser {
    type Rejection = AuthError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AuthState>,
    ) -> Result<Self, Self::Rejection> {
        // Workspace middleware authenticates once, then caches the identity so
        // downstream handlers cannot accidentally perform auth outside the same
        // database tenant context (and do not repeat token validation).
        if let Some(user) = parts.extensions.get::<AuthenticatedUser>() {
            return Ok(user.clone());
        }

        // Try Authorization header first (Bearer token — used by Tauri desktop app)
        let bearer_result = parts
            .headers
            .get("Authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer ").map(|t| t.to_string()));
        let used_bearer_auth = bearer_result.is_some();

        // Try cookie-based session (used by webapp)
        let cookie_email = if bearer_result.is_none() {
            if let Some(cookie_header) = parts.headers.get("Cookie").and_then(|v| v.to_str().ok()) {
                if let Some(session_token) =
                    crate::oauth::extract_session_token_from_cookies(cookie_header)
                {
                    match state.db.get_web_session_email(&session_token).await {
                        Ok(email) => email,
                        Err(e) => {
                            warn!(error = %e, "Failed to look up web session");
                            None
                        }
                    }
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let (email, mut name, mut picture, mut username, mut role) =
            if let Some(token) = bearer_result {
                // Validate the token with Google
                let (email, name, picture) = validate_google_token(&token).await?;
                (email, name, picture, None, None)
            } else if let Some(email) = cookie_email {
                // Cookie session — look up user info from database
                let user = state.db.get_user_by_email(&email).await.map_err(|e| {
                    warn!(error = %e, "Failed to get user for cookie session");
                    AuthError {
                        error: "db_error".to_string(),
                        message: "Failed to look up user".to_string(),
                    }
                })?;
                match user {
                    Some(u) => (u.email, u.name, u.picture, u.username, u.role),
                    None => {
                        return Err(AuthError {
                            error: "invalid_token".to_string(),
                            message: "Session user not found".to_string(),
                        });
                    }
                }
            } else {
                return Err(AuthError {
                    error: "missing_auth".to_string(),
                    message: "Authorization header or session cookie is required".to_string(),
                });
            };

        // Track login: upsert user and update last_login_at
        if let Err(e) = state
            .db
            .upsert_user_on_login(
                &email,
                &name,
                // A cookie request only has a database snapshot, not a fresh
                // Google photo. Do not let it overwrite a concurrent refresh.
                if used_bearer_auth {
                    picture.as_deref()
                } else {
                    None
                },
                "google",
            )
            .await
        {
            warn!(error = %e, email = %email, "Failed to upsert user on login");
        }

        // For bearer-token requests, prefer persisted profile fields from DB so
        // custom profile edits (name, username, avatar) are reflected immediately.
        if used_bearer_auth {
            if let Ok(Some(stored_user)) = state.db.get_user_by_email(&email).await {
                name = stored_user.name;
                picture = stored_user.picture;
                username = stored_user.username;
                role = stored_user.role;
            }
        }

        // Auto-provision user based on email domain
        // This grants access to any organizations that have registered the user's domain
        if let Err(e) = state.db.auto_provision_user_by_domain(&email).await {
            // Log but don't fail - user might just not have a matching domain
            debug!(error = %e, email = %email, "No domain-based auto-provisioning");
        }

        // Look up user's organization permissions from database
        let org_ids = state.db.get_user_organizations(&email).await.map_err(|e| {
            warn!(error = %e, email = %email, "Failed to get user organizations");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to look up user permissions".to_string(),
            }
        })?;

        // Check which orgs the user can write to
        let mut writable_orgs = Vec::new();
        for org_id in &org_ids {
            if state
                .db
                .has_write_permission(&email, org_id)
                .await
                .unwrap_or(false)
            {
                writable_orgs.push(org_id.to_string());
            }
        }

        // Do not broadcast org-users updates on every authenticated request.
        // This extractor runs for all API calls, and emitting realtime org-user
        // sync events here creates a request/invalidation feedback loop.

        Ok(AuthenticatedUser {
            email,
            name,
            username,
            role,
            picture,
            org_ids,
            writable_orgs,
        })
    }
}

/// Helper to check if user can read from an organization
/// "personal" is a special org_id that allows any authenticated user to read their own data
#[allow(dead_code)]
pub fn can_read_org(user: &AuthenticatedUser, org_id: &str) -> bool {
    org_id == "personal" || user.org_ids.contains(&org_id.to_string())
}

/// Helper to check if user can write to an organization
/// "personal" is a special org_id that allows any authenticated user to write their own data
#[allow(dead_code)]
pub fn can_write_org(user: &AuthenticatedUser, org_id: &str) -> bool {
    org_id == "personal" || user.writable_orgs.contains(&org_id.to_string())
}

#[allow(dead_code)]
async fn broadcast_org_users_sync_events(
    state: &Arc<AuthState>,
    actor_email: &str,
    org_ids: &[String],
) {
    let _ = (state, actor_email, org_ids);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_can_read_org() {
        let user = AuthenticatedUser {
            email: "test@example.com".to_string(),
            name: "Test User".to_string(),
            username: None,
            role: None,
            picture: None,
            org_ids: vec!["org1".to_string(), "org2".to_string()],
            writable_orgs: vec!["org1".to_string()],
        };

        assert!(can_read_org(&user, "org1"));
        assert!(can_read_org(&user, "org2"));
        assert!(!can_read_org(&user, "org3"));
    }

    #[test]
    fn test_can_write_org() {
        let user = AuthenticatedUser {
            email: "test@example.com".to_string(),
            name: "Test User".to_string(),
            username: None,
            role: None,
            picture: None,
            org_ids: vec!["org1".to_string(), "org2".to_string()],
            writable_orgs: vec!["org1".to_string()],
        };

        assert!(can_write_org(&user, "org1"));
        assert!(!can_write_org(&user, "org2"));
    }
}
