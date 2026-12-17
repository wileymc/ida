use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tracing::{debug, info};

use crate::db_config;

pub(crate) const PROFILES_DIR: &str = "profiles";
pub(crate) const PROFILES_DIR_DEV: &str = "profiles_dev";
const ACTIVE_PROFILE_FILE: &str = "active_profile.json";
const ACTIVE_PROFILE_FILE_DEV: &str = "active_profile_dev.json";
const SHARED_WORKSPACE_DIR: &str = "workspace_shared";
const LAST_ACTIVE_VAULT_FILE: &str = "last_active_vault.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActiveProfile {
    pub email: String,
    pub profile_dir: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct LastActiveVault {
    vault_id: String,
    updated_at: i64,
}

fn sanitize_prefix(value: &str) -> String {
    let mut cleaned = String::new();
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            cleaned.push(ch.to_ascii_lowercase());
        } else {
            cleaned.push('_');
        }
        if cleaned.len() >= 24 {
            break;
        }
    }
    if cleaned.is_empty() {
        "user".to_string()
    } else {
        cleaned
    }
}

fn profile_dir_name(email: &str) -> String {
    let normalized = email.trim().to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    let prefix = sanitize_prefix(normalized.split('@').next().unwrap_or("user"));
    format!("{}-{}", prefix, &hash[..12])
}

fn profiles_root_name() -> &'static str {
    if db_config::is_dev_build() {
        PROFILES_DIR_DEV
    } else {
        PROFILES_DIR
    }
}

fn active_profile_file_name() -> &'static str {
    if db_config::is_dev_build() {
        ACTIVE_PROFILE_FILE_DEV
    } else {
        ACTIVE_PROFILE_FILE
    }
}

pub fn profiles_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(profiles_root_name())
}

pub fn get_profile_dir(app_data_dir: &Path, email: &str) -> PathBuf {
    profiles_root(app_data_dir).join(profile_dir_name(email))
}

pub fn load_active_profile(app_data_dir: &Path) -> Option<ActiveProfile> {
    let path = app_data_dir.join(active_profile_file_name());
    let contents = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&contents).ok()
}

pub fn save_active_profile(app_data_dir: &Path, email: &str) -> Result<ActiveProfile> {
    let profile_dir_name = profile_dir_name(email);
    let profile = ActiveProfile {
        email: email.to_string(),
        profile_dir: profile_dir_name.clone(),
        updated_at: chrono::Utc::now().timestamp(),
    };

    let profile_root = profiles_root(app_data_dir);
    std::fs::create_dir_all(&profile_root)?;
    std::fs::create_dir_all(profile_root.join(&profile_dir_name))?;

    let path = app_data_dir.join(active_profile_file_name());
    let payload = serde_json::to_string_pretty(&profile)?;
    std::fs::write(path, payload)?;

    Ok(profile)
}

pub fn resolve_active_profile_dir(app_data_dir: &Path) -> PathBuf {
    if let Some(profile) = load_active_profile(app_data_dir) {
        profiles_root(app_data_dir).join(profile.profile_dir)
    } else {
        app_data_dir.to_path_buf()
    }
}

pub fn shared_workspace_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(SHARED_WORKSPACE_DIR)
}

fn last_active_vault_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join(LAST_ACTIVE_VAULT_FILE)
}

pub fn load_last_active_vault(profile_dir: &Path) -> Option<String> {
    let path = last_active_vault_path(profile_dir);
    let contents = std::fs::read_to_string(path).ok()?;
    let stored = serde_json::from_str::<LastActiveVault>(&contents).ok()?;
    let vault_id = stored.vault_id.trim();
    if vault_id.is_empty() {
        None
    } else {
        Some(vault_id.to_string())
    }
}

pub fn save_last_active_vault(profile_dir: &Path, vault_id: Option<&str>) -> Result<()> {
    std::fs::create_dir_all(profile_dir)?;
    let path = last_active_vault_path(profile_dir);

    let Some(vault_id) = vault_id.map(str::trim).filter(|value| !value.is_empty()) else {
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        return Ok(());
    };

    let payload = LastActiveVault {
        vault_id: vault_id.to_string(),
        updated_at: chrono::Utc::now().timestamp(),
    };

    std::fs::write(path, serde_json::to_string_pretty(&payload)?)?;
    Ok(())
}

fn move_file_with_sidecars(src: &Path, dst: &Path) -> Result<bool> {
    if !src.exists() || dst.exists() {
        return Ok(false);
    }

    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }

    std::fs::rename(src, dst)
        .with_context(|| format!("Failed to move {} -> {}", src.display(), dst.display()))?;

    let src_shm = src.with_extension("db-shm");
    let src_wal = src.with_extension("db-wal");
    let dst_shm = dst.with_extension("db-shm");
    let dst_wal = dst.with_extension("db-wal");

    if src_shm.exists() && !dst_shm.exists() {
        let _ = std::fs::rename(&src_shm, &dst_shm);
    }
    if src_wal.exists() && !dst_wal.exists() {
        let _ = std::fs::rename(&src_wal, &dst_wal);
    }

    Ok(true)
}

/// Ensure workspace-scoped data is stored once per machine (shared across profiles).
///
/// Migrates profile-scoped workspace files to a shared directory when the shared
/// location is missing, then updates vault registry paths accordingly.
pub fn ensure_shared_workspace_data(app_data_dir: &Path, profile_dir: &Path) -> Result<()> {
    let shared_dir = shared_workspace_dir(app_data_dir);
    std::fs::create_dir_all(&shared_dir)?;

    if let Err(error) = db_config::migrate_legacy_session_db_filename(profile_dir) {
        debug!(error = %error, "Failed migrating legacy profile session DB filename");
    }
    if let Err(error) = db_config::migrate_legacy_session_db_filename(&shared_dir) {
        debug!(error = %error, "Failed migrating legacy shared session DB filename");
    }

    let profile_sessions = db_config::get_session_db_path(profile_dir);
    let shared_sessions = db_config::get_session_db_path(&shared_dir);
    let profile_learning = db_config::get_learning_db_path(profile_dir);
    let shared_learning = db_config::get_learning_db_path(&shared_dir);
    let profile_registry = db_config::get_vault_registry_path(profile_dir);
    let shared_registry = db_config::get_vault_registry_path(&shared_dir);
    let profile_vaults = db_config::get_vaults_dir(profile_dir);
    let shared_vaults = db_config::get_vaults_dir(&shared_dir);

    let moved_sessions = move_file_with_sidecars(&profile_sessions, &shared_sessions)?;
    let moved_learning = move_file_with_sidecars(&profile_learning, &shared_learning)?;
    let moved_registry = move_file_with_sidecars(&profile_registry, &shared_registry)?;

    let moved_vaults = if profile_vaults.exists() && !shared_vaults.exists() {
        if let Some(parent) = shared_vaults.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&profile_vaults, &shared_vaults).with_context(|| {
            format!(
                "Failed to move vaults directory {} -> {}",
                profile_vaults.display(),
                shared_vaults.display()
            )
        })?;
        true
    } else {
        false
    };

    if shared_registry.exists() {
        let _ = update_vault_paths_in_registry(&shared_registry, &profile_vaults, &shared_vaults);

        if shared_vaults.exists() {
            let _ = register_unregistered_vaults(&shared_registry, &shared_vaults);
        }
    }

    if moved_sessions || moved_learning || moved_registry || moved_vaults {
        info!(
            shared_dir = %shared_dir.display(),
            moved_sessions,
            moved_learning,
            moved_registry,
            moved_vaults,
            "Migrated workspace data to shared machine-level storage"
        );
    }

    Ok(())
}

/// Marker file to indicate migration has been completed for a profile
const MIGRATION_COMPLETE_MARKER: &str = ".migrated_from_root";

/// Check if legacy data exists at the root app_data_dir that should be migrated
/// to the new profile directory. This handles the transition from the old
/// non-profile-scoped storage to per-user profile directories.
pub fn migrate_legacy_data_to_profile(app_data_dir: &Path, profile_dir: &Path) -> Result<bool> {
    // If it's the same directory, nothing to migrate
    if app_data_dir == profile_dir {
        debug!("Profile dir is same as app data dir, no migration needed");
        return Ok(false);
    }

    // Check if migration already completed for this profile
    let marker_file = profile_dir.join(MIGRATION_COMPLETE_MARKER);
    if marker_file.exists() {
        debug!("Migration marker exists, skipping migration");
        return Ok(false);
    }

    if let Err(error) = db_config::migrate_legacy_session_db_filename(app_data_dir) {
        debug!(error = %error, "Failed migrating legacy root session DB filename");
    }
    if let Err(error) = db_config::migrate_legacy_session_db_filename(profile_dir) {
        debug!(error = %error, "Failed migrating legacy profile session DB filename");
    }

    // Check if the new profile directory's vault registry already has data
    let new_registry = db_config::get_vault_registry_path(profile_dir);
    let new_vaults_dir = db_config::get_vaults_dir(profile_dir);

    // Check if legacy data exists at root level
    let legacy_vaults_dir = db_config::get_vaults_dir(app_data_dir);
    let legacy_registry = db_config::get_vault_registry_path(app_data_dir);
    let legacy_sessions = db_config::get_session_db_path(app_data_dir);
    let legacy_learning = db_config::get_learning_db_path(app_data_dir);

    // Only migrate if legacy data exists AND new profile doesn't have significant data
    if !legacy_vaults_dir.exists() {
        debug!(
            "No legacy vaults directory found at {:?}",
            legacy_vaults_dir
        );
        // Mark as complete so we don't check every time
        std::fs::write(&marker_file, "no_legacy_data").ok();
        return Ok(false);
    }

    // Count items in legacy vs new vaults directories
    let legacy_vault_count = std::fs::read_dir(&legacy_vaults_dir)
        .map(|d| d.filter(|e| e.is_ok()).count())
        .unwrap_or(0);

    let new_vault_count = if new_vaults_dir.exists() {
        std::fs::read_dir(&new_vaults_dir)
            .map(|d| d.filter(|e| e.is_ok()).count())
            .unwrap_or(0)
    } else {
        0
    };

    debug!(
        legacy_vaults = legacy_vault_count,
        new_vaults = new_vault_count,
        "Checking vault counts for migration"
    );

    // If legacy has more vaults than new, we should migrate
    // (new might have an auto-created empty "default" vault)
    if legacy_vault_count > 0 && legacy_vault_count > new_vault_count {
        info!(
            legacy_path = %legacy_vaults_dir.display(),
            profile_path = %profile_dir.display(),
            "Migrating legacy vault data to new profile directory"
        );

        // Ensure profile directories exist
        std::fs::create_dir_all(profile_dir)?;
        std::fs::create_dir_all(&new_vaults_dir)?;

        // Copy the vault registry database
        if legacy_registry.exists() && !new_registry.exists() {
            info!(
                "Copying vault registry: {:?} -> {:?}",
                legacy_registry, new_registry
            );
            std::fs::copy(&legacy_registry, &new_registry)
                .context("Failed to copy vault registry")?;

            // Also copy WAL files if they exist
            let legacy_shm = legacy_registry.with_extension("db-shm");
            let legacy_wal = legacy_registry.with_extension("db-wal");
            if legacy_shm.exists() {
                std::fs::copy(&legacy_shm, new_registry.with_extension("db-shm")).ok();
            }
            if legacy_wal.exists() {
                std::fs::copy(&legacy_wal, new_registry.with_extension("db-wal")).ok();
            }

            // Update vault paths in the registry to point to new location
            update_vault_paths_in_registry(&new_registry, &legacy_vaults_dir, &new_vaults_dir)?;
        } else if new_registry.exists() {
            // If we're adding vaults to an existing registry, update paths for any that might have old paths
            update_vault_paths_in_registry(&new_registry, &legacy_vaults_dir, &new_vaults_dir).ok();
        }

        // Copy each vault directory
        for entry in std::fs::read_dir(&legacy_vaults_dir)? {
            let entry = entry?;
            let vault_name = entry.file_name();
            let source_vault = entry.path();
            let dest_vault = new_vaults_dir.join(&vault_name);

            if source_vault.is_dir() && !dest_vault.exists() {
                info!("Copying vault: {:?} -> {:?}", source_vault, dest_vault);
                copy_dir_recursive(&source_vault, &dest_vault)?;
            }
        }

        // Copy sessions database
        if legacy_sessions.exists() {
            let new_sessions = db_config::get_session_db_path(profile_dir);
            if !new_sessions.exists()
                || std::fs::metadata(&new_sessions)
                    .map(|m| m.len())
                    .unwrap_or(0)
                    < 8192
            {
                info!("Copying sessions database");
                std::fs::copy(&legacy_sessions, &new_sessions)
                    .context("Failed to copy sessions database")?;

                // Copy WAL files
                let legacy_shm = legacy_sessions.with_extension("db-shm");
                let legacy_wal = legacy_sessions.with_extension("db-wal");
                if legacy_shm.exists() {
                    std::fs::copy(&legacy_shm, new_sessions.with_extension("db-shm")).ok();
                }
                if legacy_wal.exists() {
                    std::fs::copy(&legacy_wal, new_sessions.with_extension("db-wal")).ok();
                }
            }
        }

        // Copy learning database
        if legacy_learning.exists() {
            let new_learning = db_config::get_learning_db_path(profile_dir);
            if !new_learning.exists()
                || std::fs::metadata(&new_learning)
                    .map(|m| m.len())
                    .unwrap_or(0)
                    < 8192
            {
                info!("Copying learning database");
                std::fs::copy(&legacy_learning, &new_learning)
                    .context("Failed to copy learning database")?;

                // Copy WAL files
                let legacy_shm = legacy_learning.with_extension("db-shm");
                let legacy_wal = legacy_learning.with_extension("db-wal");
                if legacy_shm.exists() {
                    std::fs::copy(&legacy_shm, new_learning.with_extension("db-shm")).ok();
                }
                if legacy_wal.exists() {
                    std::fs::copy(&legacy_wal, new_learning.with_extension("db-wal")).ok();
                }
            }
        }

        // Write migration complete marker
        std::fs::write(
            &marker_file,
            format!(
                "Migrated from {} at {}",
                legacy_vaults_dir.display(),
                chrono::Utc::now().to_rfc3339()
            ),
        )?;

        // After copying, register any unregistered vaults
        register_unregistered_vaults(&new_registry, &new_vaults_dir)?;

        info!("Legacy data migration completed successfully");
        return Ok(true);
    }

    // Even if we didn't copy files, check for unregistered vaults
    // (covers case where files were copied in a previous partial migration)
    if new_registry.exists() && new_vaults_dir.exists() {
        match register_unregistered_vaults(&new_registry, &new_vaults_dir) {
            Ok(count) if count > 0 => {
                info!(count, "Registered previously unregistered vaults");
            }
            Err(e) => {
                debug!("Failed to register unregistered vaults: {}", e);
            }
            _ => {}
        }
    }

    // No migration needed - mark complete
    std::fs::write(&marker_file, "no_migration_needed").ok();
    Ok(false)
}

/// Recursively copy a directory and all its contents
fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    std::fs::create_dir_all(dst)?;

    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());

        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)?;
        }
    }

    Ok(())
}

/// Update vault paths in the registry to replace old base path with new base path
fn update_vault_paths_in_registry(
    registry_path: &Path,
    old_vaults_dir: &Path,
    new_vaults_dir: &Path,
) -> Result<()> {
    use rusqlite::Connection;

    let conn =
        Connection::open(registry_path).context("Failed to open vault registry for path update")?;

    // Get all vaults with paths containing the old directory
    let old_dir_str = old_vaults_dir.to_string_lossy();
    let new_dir_str = new_vaults_dir.to_string_lossy();

    let mut stmt = conn.prepare("SELECT id, path FROM vaults WHERE path LIKE ?1")?;
    let pattern = format!("{}%", old_dir_str);
    let vaults: Vec<(String, String)> = stmt
        .query_map([&pattern], |row| Ok((row.get(0)?, row.get(1)?)))?
        .filter_map(|r| r.ok())
        .collect();

    drop(stmt);

    // Update each vault's path
    for (vault_id, old_path) in vaults {
        let new_path = old_path.replace(&*old_dir_str, &*new_dir_str);
        info!(
            vault_id = %vault_id,
            old_path = %old_path,
            new_path = %new_path,
            "Updating vault path in registry"
        );
        conn.execute(
            "UPDATE vaults SET path = ?1 WHERE id = ?2",
            rusqlite::params![new_path, vault_id],
        )?;
    }

    Ok(())
}

/// Scan the vaults directory for vault.json files and register any vaults not in the registry
fn register_unregistered_vaults(registry_path: &Path, vaults_dir: &Path) -> Result<usize> {
    use rusqlite::Connection;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct VaultJson {
        id: String,
        name: String,
        created_at: i64,
        updated_at: i64,
    }

    let conn = Connection::open(registry_path)
        .context("Failed to open vault registry for vault registration")?;

    let mut registered_count = 0;

    // Iterate over subdirectories in vaults_dir
    if let Ok(entries) = std::fs::read_dir(vaults_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let vault_path = entry.path();
            if !vault_path.is_dir() {
                continue;
            }

            let vault_json_path = vault_path.join("vault.json");
            if !vault_json_path.exists() {
                continue;
            }

            // Read vault.json
            let contents = match std::fs::read_to_string(&vault_json_path) {
                Ok(c) => c,
                Err(_) => continue,
            };

            let vault: VaultJson = match serde_json::from_str(&contents) {
                Ok(v) => v,
                Err(_) => continue,
            };

            // Check if already registered
            let exists: bool = conn
                .query_row(
                    "SELECT 1 FROM vaults WHERE id = ?1",
                    rusqlite::params![vault.id],
                    |_| Ok(true),
                )
                .unwrap_or(false);

            if !exists {
                info!(
                    vault_id = %vault.id,
                    name = %vault.name,
                    path = %vault_path.display(),
                    "Registering unregistered vault"
                );

                conn.execute(
                    "INSERT INTO vaults (id, name, path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![
                        vault.id,
                        vault.name,
                        vault_path.to_string_lossy(),
                        vault.created_at,
                        vault.updated_at,
                    ],
                )?;

                // Also add to active_vaults in workspace config
                if let Ok(config_json) = conn.query_row(
                    "SELECT value FROM workspace_config WHERE key = 'config'",
                    [],
                    |row| row.get::<_, String>(0),
                ) {
                    if let Ok(mut config) = serde_json::from_str::<serde_json::Value>(&config_json)
                    {
                        if let Some(active_vaults) = config
                            .get_mut("active_vaults")
                            .and_then(|v| v.as_array_mut())
                        {
                            let priority = active_vaults.len() + 1;
                            active_vaults.push(serde_json::json!({
                                "vault_id": vault.id,
                                "enabled_for_chat": true,
                                "enabled_for_recommendations": true,
                                "priority": priority
                            }));

                            if let Ok(updated_config) = serde_json::to_string(&config) {
                                conn.execute(
                                    "UPDATE workspace_config SET value = ?1 WHERE key = 'config'",
                                    rusqlite::params![updated_config],
                                )
                                .ok();
                            }
                        }
                    }
                }

                registered_count += 1;
            }
        }
    }

    Ok(registered_count)
}
