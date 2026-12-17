use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use walkdir::WalkDir;

use crate::account_favicons::{is_cached_favicon, ACCOUNT_FAVICONS_DIR};
use crate::profiles::{shared_workspace_dir, PROFILES_DIR, PROFILES_DIR_DEV};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageFolderKind {
    AppData,
    Cache,
}

#[derive(Serialize)]
struct StorageFolder {
    kind: StorageFolderKind,
    path: String,
    bytes: u64,
}

#[derive(Default, Serialize)]
pub struct StorageUsage {
    workspace_bytes: u64,
    profile_bytes: u64,
    cache_bytes: u64,
    other_bytes: u64,
    cached_account_icon_bytes: u64,
    folders: Vec<StorageFolder>,
    incomplete: bool,
}

fn resolve_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map_err(|error| error.to_string())
}

fn scan_usage(app_data: PathBuf, cache: Option<PathBuf>, usage: &mut StorageUsage) {
    let workspace = shared_workspace_dir(&app_data);
    let profiles = app_data.join(PROFILES_DIR);
    let profiles_dev = app_data.join(PROFILES_DIR_DEV);
    let icons = app_data.join(ACCOUNT_FAVICONS_DIR);
    let nested_cache = cache
        .as_deref()
        .filter(|path| path.starts_with(&app_data) && *path != app_data);
    let mut folders = vec![(StorageFolderKind::AppData, app_data.as_path())];
    if let Some(path) = cache.as_deref().filter(|path| !path.starts_with(&app_data)) {
        folders.push((StorageFolderKind::Cache, path));
    }

    for (kind, folder) in folders {
        let mut bytes = 0;
        for entry in WalkDir::new(folder)
            .follow_root_links(false)
            .into_iter()
            .filter_entry(|entry| {
                // When the cache contains the app data directory, count that directory only once.
                matches!(kind, StorageFolderKind::AppData) || entry.path() != app_data
            })
        {
            let metadata = match entry.and_then(|entry| entry.metadata().map(|meta| (entry, meta)))
            {
                Ok((entry, metadata)) if metadata.is_file() => (entry, metadata),
                Ok(_) => continue,
                Err(error) => {
                    if !error
                        .io_error()
                        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
                    {
                        usage.incomplete = true;
                    }
                    continue;
                }
            };
            let (entry, metadata) = metadata;
            let path = entry.path();
            let size = metadata.len();
            bytes += size;
            if path.parent() == Some(icons.as_path()) && is_cached_favicon(entry.file_name()) {
                usage.cached_account_icon_bytes += size;
            }
            if path.starts_with(&icons)
                || nested_cache.is_some_and(|cache_dir| path.starts_with(cache_dir))
                || matches!(kind, StorageFolderKind::Cache)
            {
                usage.cache_bytes += size;
            } else if path.starts_with(&workspace) {
                usage.workspace_bytes += size;
            } else if path.starts_with(&profiles) || path.starts_with(&profiles_dev) {
                usage.profile_bytes += size;
            } else {
                usage.other_bytes += size;
            }
        }
        usage.folders.push(StorageFolder {
            kind,
            path: folder.to_string_lossy().into_owned(),
            bytes,
        });
    }
}

#[tauri::command]
pub async fn get_local_storage_usage(app: AppHandle) -> Result<StorageUsage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app_data = crate::resolve_base_app_data_dir(&app)?
            .canonicalize()
            .map_err(|error| error.to_string())?;
        let mut usage = StorageUsage::default();
        let cache = match resolve_cache_dir(&app).map(|path| path.canonicalize()) {
            Ok(Ok(path)) => Some(path),
            Ok(Err(error)) if error.kind() == io::ErrorKind::NotFound => None,
            _ => {
                usage.incomplete = true;
                None
            }
        };
        scan_usage(app_data, cache, &mut usage);
        Ok(usage)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn open_local_storage_folder(
    app: AppHandle,
    kind: StorageFolderKind,
) -> Result<(), String> {
    let path = match kind {
        StorageFolderKind::AppData => crate::resolve_base_app_data_dir(&app)?,
        StorageFolderKind::Cache => resolve_cache_dir(&app)?,
    };
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|error| error.to_string())
}

fn clear_account_icons(dir: &Path) -> io::Result<u64> {
    match fs::symlink_metadata(dir) {
        Ok(metadata) if !metadata.is_dir() => return Ok(0),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    }

    let mut bytes = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if !is_cached_favicon(&entry.file_name()) {
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        match fs::remove_file(entry.path()) {
            Ok(()) => bytes += metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn clear_cached_account_icons(app: AppHandle) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = crate::resolve_base_app_data_dir(&app)?;
        clear_account_icons(&base.join(ACCOUNT_FAVICONS_DIR)).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_file(path: &Path, bytes: usize) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![0; bytes]).unwrap();
    }

    #[test]
    fn folder_totals_match_the_breakdown_without_counting_nested_cache_twice() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("data");
        let cache = app_data.join("cache");
        write_file(&shared_workspace_dir(&app_data).join("workspace.db"), 10);
        write_file(&app_data.join(PROFILES_DIR).join("preferences.json"), 20);
        write_file(
            &app_data.join(PROFILES_DIR_DEV).join("preferences.json"),
            30,
        );
        write_file(
            &app_data
                .join(ACCOUNT_FAVICONS_DIR)
                .join("1234567890abcdef.bin"),
            40,
        );
        write_file(&app_data.join("settings.json"), 50);
        write_file(&cache.join("preview"), 60);

        let mut usage = StorageUsage::default();
        scan_usage(app_data, Some(cache), &mut usage);

        assert_eq!(usage.workspace_bytes, 10);
        assert_eq!(usage.profile_bytes, 50);
        assert_eq!(usage.cache_bytes, 100);
        assert_eq!(usage.cached_account_icon_bytes, 40);
        assert_eq!(usage.other_bytes, 50);
        assert_eq!(usage.folders.len(), 1);
        assert_eq!(usage.folders[0].bytes, 210);
        assert!(!usage.incomplete);
    }

    #[cfg(unix)]
    #[test]
    fn clearing_icons_preserves_unrelated_files_and_skips_symlinks() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("data");
        let icons = app_data.join(ACCOUNT_FAVICONS_DIR);
        let real_icon = icons.join("1234567890abcdef.bin");
        let linked_icon = icons.join("abcdef0123456789.bin");
        let unrelated = icons.join("unrelated.bin");
        let external = root.path().join("external");
        write_file(&real_icon, 10);
        write_file(&unrelated, 20);
        write_file(&external, 30);
        symlink(&external, &linked_icon).unwrap();

        let mut usage = StorageUsage::default();
        scan_usage(app_data, None, &mut usage);
        assert_eq!(usage.cache_bytes, 30);
        assert_eq!(usage.cached_account_icon_bytes, 10);

        assert_eq!(clear_account_icons(&icons).unwrap(), 10);
        assert_eq!(clear_account_icons(&icons).unwrap(), 0);
        assert!(!real_icon.exists());
        assert!(linked_icon.is_symlink());
        assert!(unrelated.exists());
        assert!(external.exists());

        let linked_dir = root.path().join("linked-icons");
        symlink(&icons, &linked_dir).unwrap();
        write_file(&real_icon, 10);
        assert_eq!(clear_account_icons(&linked_dir).unwrap(), 0);
        assert!(real_icon.exists());
    }
}
