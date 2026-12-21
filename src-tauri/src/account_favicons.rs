//! Durable account favicon cache.
//!
//! Account logos are tiny but numerous. Keeping the bytes on disk lets the UI
//! recover instantly after machine sleep even if WebView networking is still
//! waking up.

use anyhow::{Context, Result};
use base64::Engine as _;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::AppHandle;
use tracing::{debug, warn};

pub(crate) const ACCOUNT_FAVICONS_DIR: &str = "account_favicons";
const MAX_FAVICON_BYTES: usize = 64 * 1024;

pub(crate) fn is_cached_favicon(file_name: &std::ffi::OsStr) -> bool {
    file_name
        .to_str()
        .and_then(|name| name.strip_suffix(".bin"))
        .is_some_and(|hash| hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn favicons_dir(app_handle: &AppHandle) -> Result<PathBuf> {
    let app_data_dir =
        crate::get_base_app_data_dir(app_handle).context("Failed to get app data directory")?;
    let dir = app_data_dir.join(ACCOUNT_FAVICONS_DIR);
    std::fs::create_dir_all(&dir).context("Failed to create account favicon directory")?;
    Ok(dir)
}

fn normalize_domain(domain: &str) -> Option<String> {
    let trimmed = domain.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }

    let without_protocol = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(&trimmed);
    let host = without_protocol
        .split(['/', '?', '#'])
        .next()?
        .trim()
        .to_string();
    if host.is_empty() {
        return None;
    }

    if host
        .chars()
        .any(|ch| !(ch.is_ascii_alphanumeric() || ch == '.' || ch == '-'))
    {
        return None;
    }

    Some(host)
}

fn favicon_hash(domain: &str, size: u32) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b":");
    hasher.update(size.to_string().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn favicon_path(dir: &Path, domain: &str, size: u32) -> PathBuf {
    let hash = favicon_hash(domain, size);
    dir.join(format!("{}.bin", &hash[..16]))
}

fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return "image/jpeg";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(&[0, 0, 1, 0]) {
        return "image/x-icon";
    }
    "image/png"
}

fn data_url_for_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_FAVICON_BYTES {
        return None;
    }

    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!(
        "data:{};base64,{}",
        sniff_image_mime(bytes),
        encoded
    ))
}

fn read_cached_favicon(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    data_url_for_bytes(&bytes)
}

async fn download_favicon(domain: &str, size: u32) -> Result<Vec<u8>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .context("Failed to create favicon HTTP client")?;
    let url = format!(
        "https://www.google.com/s2/favicons?domain={}&sz={}",
        urlencoding::encode(domain),
        size,
    );

    let response = client
        .get(url)
        .send()
        .await
        .context("Failed to fetch account favicon")?;

    if !response.status().is_success() {
        anyhow::bail!("Favicon request failed with status {}", response.status());
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if !content_type.to_ascii_lowercase().starts_with("image/") {
        anyhow::bail!("Favicon response was not an image");
    }

    let bytes = response
        .bytes()
        .await
        .context("Failed to read account favicon bytes")?;
    if bytes.is_empty() || bytes.len() > MAX_FAVICON_BYTES {
        anyhow::bail!("Favicon response size was invalid");
    }

    Ok(bytes.to_vec())
}

#[tauri::command]
pub async fn get_cached_account_favicon(
    app_handle: AppHandle,
    domain: String,
    size: Option<u32>,
    allow_remote: bool,
) -> Result<Option<String>, String> {
    let Some(normalized_domain) = normalize_domain(&domain) else {
        return Ok(None);
    };
    let size = size.unwrap_or(64).clamp(16, 256);
    let dir = favicons_dir(&app_handle).map_err(|e| e.to_string())?;
    let path = favicon_path(&dir, &normalized_domain, size);

    if path.exists() {
        if let Some(data_url) = read_cached_favicon(&path) {
            debug!(domain = %normalized_domain, "Returning cached account favicon");
            return Ok(Some(data_url));
        }
    }

    // Only a user or distribution opt-in allows a download. A local operator
    // can still disable network access regardless of the UI preference.
    if !allow_remote || std::env::var("ENABLE_REMOTE_FAVICONS").is_ok_and(|v| v != "true") {
        return Ok(None);
    }

    let bytes = match download_favicon(&normalized_domain, size).await {
        Ok(bytes) => bytes,
        Err(error) => {
            warn!(domain = %normalized_domain, error = %error, "Failed to download account favicon");
            return Ok(None);
        }
    };

    if let Err(error) = std::fs::write(&path, &bytes) {
        warn!(domain = %normalized_domain, error = %error, "Failed to write account favicon cache");
    }

    Ok(data_url_for_bytes(&bytes))
}
