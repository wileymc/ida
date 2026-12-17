use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(dead_code)]
pub struct AnalyticsEvent {
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_data: Option<serde_json::Value>,
}

/// Internal telemetry tracker for app usage and diagnostics.
pub struct TelemetryTracker;

impl TelemetryTracker {
    /// Get or create a persistent device ID
    pub fn get_or_create_device_id() -> Result<String> {
        // Use home directory for device ID storage (works cross-platform)
        let home_dir = if cfg!(target_os = "windows") {
            std::env::var("USERPROFILE").context("Could not determine home directory")?
        } else {
            std::env::var("HOME").context("Could not determine home directory")?
        };

        let config_dir = std::path::PathBuf::from(home_dir).join(".ida");
        std::fs::create_dir_all(&config_dir).ok();

        let device_id_file = config_dir.join("device_id.txt");

        if device_id_file.exists() {
            let id = std::fs::read_to_string(&device_id_file)
                .context("Failed to read device ID")?
                .trim()
                .to_string();
            Ok(id)
        } else {
            let id = Uuid::new_v4().to_string();
            std::fs::write(&device_id_file, &id).context("Failed to write device ID")?;
            Ok(id)
        }
    }

    /// Track an internal telemetry event by sending it to the analytics server.
    pub async fn track_event(
        app: &AppHandle,
        event_type: &str,
        mut event_data: Option<serde_json::Value>,
    ) -> Result<()> {
        let mut data = event_data.unwrap_or_else(|| serde_json::json!({}));
        if data.is_null() {
            data = serde_json::json!({});
        }
        if !data.is_object() {
            data = serde_json::json!({ "value": data });
        }

        if let Some(obj) = data.as_object_mut() {
            obj.entry("source".to_string())
                .or_insert_with(|| serde_json::json!("tauri"));
            obj.entry("app_version".to_string())
                .or_insert_with(|| serde_json::json!(env!("CARGO_PKG_VERSION")));
        }

        // Try to inject user email if available. Use the same base directory as
        // the rest of the app; on macOS this is not Tauri's default app_data_dir.
        let base_dir = crate::get_base_app_data_dir(app).or_else(|| app.path().app_data_dir().ok());
        if let Some(base_dir) = base_dir {
            if let Some(profile) = crate::profiles::load_active_profile(&base_dir) {
                if let Some(obj) = data.as_object_mut() {
                    obj.entry("user_email".to_string())
                        .or_insert_with(|| serde_json::json!(profile.email));
                }
            }
        }
        event_data = Some(data);

        // Use the same server URL as sync to keep dev/prod consistent
        let server_url = crate::sync::SyncConfig::default().server_url;

        let url = format!("{}/api/analytics/track", server_url);

        // Clone data for the async block (to avoid lifetime issues)
        let event_type_owned = event_type.to_string();
        let body = serde_json::json!({
            "event_type": event_type_owned,
            "event_data": event_data,
            "version": env!("CARGO_PKG_VERSION"),
        });

        // Send event in background, don't block on failure
        tokio::spawn(async move {
            match reqwest::Client::new().post(&url).json(&body).send().await {
                Ok(_) => {
                    eprintln!("[DEBUG] Telemetry event tracked: {}", body["event_type"]);
                }
                Err(e) => {
                    eprintln!("[WARN] Failed to track telemetry event: {}", e);
                }
            }
        });

        Ok(())
    }

    /// Track app launch
    #[allow(dead_code)]
    pub async fn track_app_launch(app: &AppHandle) -> Result<()> {
        Self::track_event(app, "app_launch", None).await
    }

    /// Track feature usage
    #[allow(dead_code)]
    pub async fn track_feature_use(app: &AppHandle, feature: &str) -> Result<()> {
        Self::track_event(
            app,
            "feature_use",
            Some(serde_json::json!({ "feature": feature.to_string() })),
        )
        .await
    }

    /// Track document indexed
    #[allow(dead_code)]
    pub async fn track_doc_indexed(app: &AppHandle, doc_count: usize) -> Result<()> {
        Self::track_event(
            app,
            "doc_indexed",
            Some(serde_json::json!({ "count": doc_count })),
        )
        .await
    }

    /// Track audio transcribed
    #[allow(dead_code)]
    pub async fn track_audio_transcribed(app: &AppHandle, duration_secs: u32) -> Result<()> {
        Self::track_event(
            app,
            "audio_transcribed",
            Some(serde_json::json!({ "duration_secs": duration_secs })),
        )
        .await
    }

    /// Track recommendation generated
    #[allow(dead_code)]
    pub async fn track_recommendation_generated(app: &AppHandle) -> Result<()> {
        Self::track_event(app, "recommendation_generated", None).await
    }

    /// Track session created
    #[allow(dead_code)]
    pub async fn track_session_created(app: &AppHandle) -> Result<()> {
        Self::track_event(app, "session_created", None).await
    }

    /// Track vault created
    #[allow(dead_code)]
    pub async fn track_vault_created(app: &AppHandle) -> Result<()> {
        Self::track_event(app, "vault_created", None).await
    }

    /// Track an error with context
    pub async fn track_error(
        app: &AppHandle,
        error_type: &str,
        error_message: &str,
        context: Option<serde_json::Value>,
    ) -> Result<()> {
        Self::track_event(
            app,
            "error",
            Some(serde_json::json!({
                "error_type": error_type,
                "message": error_message,
                "context": context,
            })),
        )
        .await
    }

    /// Track performance metrics for operations
    pub async fn track_performance(
        app: &AppHandle,
        operation: &str,
        duration_ms: u64,
        metadata: Option<serde_json::Value>,
    ) -> Result<()> {
        Self::track_event(
            app,
            "performance",
            Some(serde_json::json!({
                "operation": operation,
                "duration_ms": duration_ms,
                "metadata": metadata,
            })),
        )
        .await
    }
}
