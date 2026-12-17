use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{de, Deserialize, Deserializer, Serialize};
use tracing::{debug, warn};
/// Error response for authentication and API failures
#[derive(Debug, Serialize)]
pub struct AuthError {
    pub error: String,
    pub message: String,
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        // Map error types to appropriate HTTP status codes
        let status = match self.error.as_str() {
            "missing_auth"
            | "invalid_auth_format"
            | "invalid_token"
            | "token_validation_failed" => StatusCode::UNAUTHORIZED,
            "invalid_request" => StatusCode::BAD_REQUEST,
            "conflict" => StatusCode::CONFLICT,
            "forbidden" | "email_not_verified" | "feature_disabled" => StatusCode::FORBIDDEN,
            "db_error" | "parse_error" => StatusCode::INTERNAL_SERVER_ERROR,
            "gmail_api_error" => StatusCode::BAD_GATEWAY,
            "not_found" => StatusCode::NOT_FOUND,
            _ => StatusCode::UNAUTHORIZED, // Default for unknown auth errors
        };
        let body = Json(&self);
        (status, body).into_response()
    }
}

/// Google's token info response
#[derive(Debug, Deserialize)]
struct GoogleTokenInfo {
    #[serde(default)]
    email: Option<String>,
    #[serde(deserialize_with = "deserialize_bool_from_string_or_bool")]
    email_verified: bool,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    picture: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleUserInfoResponse {
    email: String,
    #[serde(default)]
    verified_email: Option<bool>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    picture: Option<String>,
}

fn deserialize_bool_from_string_or_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum BoolLike {
        Bool(bool),
        String(String),
    }

    match BoolLike::deserialize(deserializer)? {
        BoolLike::Bool(value) => Ok(value),
        BoolLike::String(value) => match value.as_str() {
            "true" | "TRUE" | "1" => Ok(true),
            "false" | "FALSE" | "0" => Ok(false),
            _ => Err(de::Error::custom("invalid email_verified value")),
        },
    }
}

/// Validate a Google OAuth access token and return user info
pub async fn validate_google_token(
    access_token: &str,
) -> Result<(String, String, Option<String>), AuthError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| AuthError {
            error: "token_validation_failed".into(),
            message: "Unable to initialize authentication".into(),
        })?;

    // Use Google's tokeninfo endpoint to validate the access token
    let response = client
        .get("https://www.googleapis.com/oauth2/v3/tokeninfo")
        .query(&[("access_token", access_token)])
        .send()
        .await
        .map_err(|e| AuthError {
            error: "token_validation_failed".to_string(),
            message: format!("Failed to validate token: {}", e),
        })?;

    if !response.status().is_success() {
        return Err(AuthError {
            error: "invalid_token".to_string(),
            message: "The provided access token is invalid or expired".to_string(),
        });
    }

    let response_body = response.text().await.map_err(|e| AuthError {
        error: "token_validation_failed".to_string(),
        message: format!("Failed to read token validation response: {}", e),
    })?;

    let token_info: GoogleTokenInfo = serde_json::from_str(&response_body).map_err(|e| {
        let preview: String = response_body.chars().take(160).collect();
        AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse token info: {} (body: {:?})", e, preview),
        }
    })?;

    if !token_info.email_verified {
        return Err(AuthError {
            error: "email_not_verified".to_string(),
            message: "Email address is not verified".to_string(),
        });
    }

    let mut email = token_info.email.clone();
    let mut name = token_info.name.clone();
    let mut picture = token_info.picture.clone();

    // Some Google access tokens (e.g. onepick drive.file) can validate but omit
    // email in tokeninfo or may omit profile fields. Fall back to userinfo
    // when email/name/picture claims are incomplete.
    let email_missing = email.as_deref().unwrap_or("").trim().is_empty();
    let name_missing = name.as_deref().unwrap_or("").trim().is_empty();
    let picture_missing = picture.as_deref().unwrap_or("").trim().is_empty();

    if email_missing || name_missing || picture_missing {
        match client
            .get("https://www.googleapis.com/oauth2/v2/userinfo")
            .bearer_auth(access_token)
            .send()
            .await
        {
            Ok(userinfo_response) => {
                if !userinfo_response.status().is_success() {
                    if email_missing {
                        return Err(AuthError {
                            error: "invalid_token".to_string(),
                            message: "Token validated but user identity is unavailable (missing email scope). Please re-authenticate.".to_string(),
                        });
                    }

                    warn!(
                        status = %userinfo_response.status(),
                        "Tokeninfo was missing profile claims and userinfo lookup failed"
                    );
                } else {
                    match userinfo_response.json::<GoogleUserInfoResponse>().await {
                        Ok(userinfo) => {
                            if userinfo.verified_email == Some(false) {
                                return Err(AuthError {
                                    error: "email_not_verified".to_string(),
                                    message: "Email address is not verified".to_string(),
                                });
                            }

                            if email_missing {
                                email = Some(userinfo.email);
                            }
                            if name_missing {
                                name = userinfo.name;
                            }
                            if picture_missing {
                                picture = userinfo.picture;
                            }
                        }
                        Err(e) => {
                            if email_missing {
                                return Err(AuthError {
                                    error: "parse_error".to_string(),
                                    message: format!(
                                        "Failed to parse Google userinfo response: {}",
                                        e
                                    ),
                                });
                            }

                            warn!(
                                error = %e,
                                "Failed to parse Google userinfo response while enriching profile claims"
                            );
                        }
                    }
                }
            }
            Err(e) => {
                if email_missing {
                    return Err(AuthError {
                        error: "token_validation_failed".to_string(),
                        message: format!("Failed to fetch user info for token: {}", e),
                    });
                }

                warn!(
                    error = %e,
                    "Failed to fetch Google userinfo while enriching profile claims"
                );
            }
        }
    }

    let email = email
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AuthError {
            error: "invalid_token".to_string(),
            message: "Token is missing an email claim. Please sign in again.".to_string(),
        })?;

    let name = name.unwrap_or_else(|| email.clone());

    debug!(email = %email, "Token validated successfully");
    Ok((email, name, picture))
}

pub mod web;

pub mod workspace;
