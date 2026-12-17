use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
    pub date: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppBuildInfo {
    pub version: String,
    pub commit: String,
    pub build_date: String,
}

// Keep the command interface available to the UI without trusting a hosted distributor.
#[tauri::command]
pub async fn check_for_updates() -> Result<Option<UpdateInfo>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn install_update() -> Result<(), String> {
    Err("Community builds use manual updates.".into())
}

/// Get the current app version
#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Get app build metadata for diagnostics and support.
#[tauri::command]
pub fn get_app_build_info() -> AppBuildInfo {
    AppBuildInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        commit: option_env!("IDA_GIT_COMMIT")
            .unwrap_or("unknown")
            .to_string(),
        build_date: option_env!("IDA_BUILD_DATE")
            .unwrap_or("unknown")
            .to_string(),
    }
}
