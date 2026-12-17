use std::path::{Path, PathBuf};

/// Workspace database filename for development builds.
/// Contains sessions, accounts, notes, sync metadata, and consolidated local state.
const DEV_SESSION_DB_NAME: &str = "workspace_dev.db";

/// Workspace database filename for production/release builds
const PROD_SESSION_DB_NAME: &str = "workspace.db";

/// Legacy session database filename for development builds
const LEGACY_DEV_SESSION_DB_NAME: &str = "sessions_dev.db";

/// Legacy session database filename for production/release builds
const LEGACY_PROD_SESSION_DB_NAME: &str = "sessions.db";

/// Vaults directory for development builds
const DEV_VAULTS_DIR: &str = "vaults_dev";

/// Vaults directory for production/release builds
const PROD_VAULTS_DIR: &str = "vaults";

/// Vault registry filename for development builds
const DEV_VAULT_REGISTRY: &str = "vault_registry_dev.db";

/// Vault registry filename for production/release builds
const PROD_VAULT_REGISTRY: &str = "vault_registry.db";

/// Learning database filename for development builds (corrections, feedback)
const DEV_LEARNING_DB_NAME: &str = "learning_dev.db";

/// Learning database filename for production/release builds
const PROD_LEARNING_DB_NAME: &str = "learning.db";

/// Returns true if this is a debug/development build
pub fn is_dev_build() -> bool {
    cfg!(debug_assertions)
}

/// Default Google Calendar sync state for new/non-explicit profiles.
pub fn default_calendar_sync_enabled() -> bool {
    !is_dev_build()
}

/// Get the session database filename based on build type
pub fn get_session_db_name() -> &'static str {
    if is_dev_build() {
        DEV_SESSION_DB_NAME
    } else {
        PROD_SESSION_DB_NAME
    }
}

/// Get the legacy session database filename based on build type
pub fn get_legacy_session_db_name() -> &'static str {
    if is_dev_build() {
        LEGACY_DEV_SESSION_DB_NAME
    } else {
        LEGACY_PROD_SESSION_DB_NAME
    }
}

/// Get the vaults directory name based on build type
pub fn get_vaults_dir_name() -> &'static str {
    if is_dev_build() {
        DEV_VAULTS_DIR
    } else {
        PROD_VAULTS_DIR
    }
}

/// Get the vault registry filename based on build type
pub fn get_vault_registry_name() -> &'static str {
    if is_dev_build() {
        DEV_VAULT_REGISTRY
    } else {
        PROD_VAULT_REGISTRY
    }
}

/// Get the learning database filename based on build type
pub fn get_learning_db_name() -> &'static str {
    if is_dev_build() {
        DEV_LEARNING_DB_NAME
    } else {
        PROD_LEARNING_DB_NAME
    }
}

/// Get the session database path given an app data directory
pub fn get_session_db_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(get_session_db_name())
}

/// Get the legacy session database path given an app data directory
pub fn get_legacy_session_db_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(get_legacy_session_db_name())
}

/// Migrate legacy `sessions*.db` filename to the newer workspace DB filename.
///
/// Returns `Ok(true)` when a rename occurred.
pub fn migrate_legacy_session_db_filename(app_data_dir: &Path) -> std::io::Result<bool> {
    let target = get_session_db_path(app_data_dir);
    let legacy = get_legacy_session_db_path(app_data_dir);

    if target.exists() || !legacy.exists() {
        return Ok(false);
    }

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }

    std::fs::rename(&legacy, &target)?;

    let legacy_shm = legacy.with_extension("db-shm");
    let legacy_wal = legacy.with_extension("db-wal");
    let target_shm = target.with_extension("db-shm");
    let target_wal = target.with_extension("db-wal");

    if legacy_shm.exists() && !target_shm.exists() {
        let _ = std::fs::rename(&legacy_shm, &target_shm);
    }
    if legacy_wal.exists() && !target_wal.exists() {
        let _ = std::fs::rename(&legacy_wal, &target_wal);
    }

    Ok(true)
}

/// Get the vaults directory path given an app data directory
pub fn get_vaults_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(get_vaults_dir_name())
}

/// Get the vault registry path given an app data directory
pub fn get_vault_registry_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(get_vault_registry_name())
}

/// Get the learning database path given an app data directory
pub fn get_learning_db_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(get_learning_db_name())
}

/// Get environment label for logging
#[allow(dead_code)]
pub fn get_env_label() -> &'static str {
    if is_dev_build() {
        "development"
    } else {
        "production"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_session_db_name_based_on_build() {
        let name = get_session_db_name();
        // In test mode (debug), should be dev workspace db
        assert_eq!(name, DEV_SESSION_DB_NAME);
    }

    #[test]
    fn test_calendar_sync_default_based_on_build() {
        assert_eq!(default_calendar_sync_enabled(), !is_dev_build());
    }

    #[test]
    fn test_session_db_path() {
        let app_dir = PathBuf::from("/tmp/example/Library/Application Support/ida");
        let db_path = get_session_db_path(&app_dir);
        assert!(db_path.ends_with(DEV_SESSION_DB_NAME) || db_path.ends_with(PROD_SESSION_DB_NAME));
    }
}
