//! Quick Look needs a local file. Stage a bounded download in Ida's cache and
//! remove it when the preview process exits, including failed launches.
#[tauri::command]
pub async fn preview_pinned_file(
    app: tauri::AppHandle,
    url: String,
    file_name: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, url, file_name);
        Err("Quick Look is available on macOS only.".into())
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        use tokio::io::AsyncWriteExt;
        const LIMIT: u64 = 100 * 1024 * 1024;
        let parsed = reqwest::Url::parse(&url).map_err(|_| "Invalid file URL")?;
        if !matches!(parsed.scheme(), "https" | "http") {
            return Err("Quick Look requires an HTTP or HTTPS file URL.".into());
        }
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .map_err(|_| "Couldn’t prepare the download")?;
        let mut response = client
            .get(parsed)
            .send()
            .await
            .map_err(|_| "Couldn’t download the file for Quick Look")?
            .error_for_status()
            .map_err(|_| "Couldn’t download the file for Quick Look")?;
        if response.content_length().unwrap_or(0) > LIMIT {
            return Err(
                "Quick Look supports files up to 100 MB. Download this file to open it.".into(),
            );
        }
        let directory = app
            .path()
            .app_cache_dir()
            .map_err(|_| "Couldn’t locate the preview cache")?
            .join("resource-previews")
            .join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(|_| "Couldn’t create the preview cache")?;
        let result = async {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|_| "Couldn’t secure the preview cache")?;
            let safe_name = super::sanitize_download_file_name(&file_name);
            // Strip dot-only names and bound path components while retaining the extension.
            if safe_name.trim_matches('.').is_empty() || safe_name.len() > 240 {
                return Err("Choose a shorter filename before using Quick Look.".to_string());
            }
            let path = directory.join(safe_name);
            let mut file = tokio::fs::File::create(&path)
                .await
                .map_err(|_| "Couldn’t prepare the preview file")?;
            let mut size = 0_u64;
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| "Couldn’t download the preview file")?
            {
                size += chunk.len() as u64;
                if size > LIMIT {
                    return Err(
                        "Quick Look supports files up to 100 MB. Download this file to open it."
                            .into(),
                    );
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|_| "Couldn’t write the preview file")?;
            }
            file.flush()
                .await
                .map_err(|_| "Couldn’t finish the preview file")?;
            drop(file);
            tokio::process::Command::new("/usr/bin/qlmanage")
                .arg("-p")
                .arg(&path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|_| "Couldn’t open Quick Look".to_string())
        }
        .await;
        match result {
            Ok(mut child) => {
                tauri::async_runtime::spawn(async move {
                    let _ = child.wait().await;
                    let _ = tokio::fs::remove_dir_all(directory).await;
                });
                Ok(())
            }
            Err(error) => {
                let _ = tokio::fs::remove_dir_all(directory).await;
                Err(error)
            }
        }
    }
}
