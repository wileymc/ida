//! AI-generated avatar module
//!
//! Generates Sumi-e style avatars using DALL-E and caches them
//! in the user's profile directory for persistence across sessions.

use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tracing::{debug, info, warn};

use crate::proxy;

const AVATARS_DIR: &str = "avatars";

/// Get the avatars directory within the active profile
fn avatars_dir(app_handle: &AppHandle) -> Result<PathBuf> {
    let app_data_dir =
        crate::get_base_app_data_dir(app_handle).context("Failed to get app data directory")?;
    let profile_dir = crate::profiles::resolve_active_profile_dir(&app_data_dir);
    let dir = profile_dir.join(AVATARS_DIR);
    std::fs::create_dir_all(&dir).context("Failed to create avatars directory")?;
    Ok(dir)
}

/// Deterministic hash for a seed string (used for cache filename)
fn avatar_hash(seed: &str) -> String {
    let normalized = seed.trim().to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// Get the cached avatar file path for a seed
fn avatar_path(avatars_dir: &Path, seed: &str) -> PathBuf {
    let hash = avatar_hash(seed);
    avatars_dir.join(format!("{}.png", &hash[..16]))
}

/// Build the DALL-E prompt from a seed string.
/// Uses the seed to deterministically vary the subject matter
/// so each user gets a unique but reproducible Sumi-e scene.
fn build_sumie_prompt(seed: &str) -> String {
    let hash = avatar_hash(seed);
    let hash_bytes: Vec<u8> = (0..8)
        .map(|i| u8::from_str_radix(&hash[i * 2..i * 2 + 2], 16).unwrap_or(0))
        .collect();

    let subjects = [
        "a lone crane standing in misty water",
        "a koi fish gliding beneath rippled water",
        "a mountain peak dissolving into cloud and mist",
        "waves breaking against weathered coastal rocks",
        "a fox resting beneath a windswept pine",
        "a dragon emerging from swirling ink clouds",
        "bamboo stalks bending in wind with a perched sparrow",
        "a stone bridge over a quiet stream",
        "a gnarled plum tree branch with a few blossoms",
        "a full moon above a sea of ink-wash clouds",
        "a tiger mid-stride through tall grass",
        "a single lotus blossom on still water",
        "a hawk perched on a bare winter branch",
        "plum blossoms in falling snow",
        "a carp leaping against the current",
        "an owl silhouetted on a branch under moonlight",
    ];

    let moods = [
        "with bold, confident brushstrokes and dramatic negative space",
        "with delicate, feathered strokes fading into mist",
        "with dry-brush texture and raw, spontaneous energy",
        "with precise, meditative lines and vast emptiness",
        "with splashed ink pooling and bleeding at the edges",
        "with layered washes creating atmospheric depth",
        "with sharp calligraphic strokes and gentle grey washes",
        "with minimal strokes capturing the essence of the subject",
    ];

    let subject = subjects[hash_bytes[0] as usize % subjects.len()];
    let mood = moods[hash_bytes[1] as usize % moods.len()];

    format!(
        "A Sumi-e ink wash painting depicting {}, {}. \
         Traditional Japanese ink wash aesthetic on textured rice paper. \
         Monochrome black ink with subtle grey gradations. \
         Emphasis on empty space (ma), spontaneity, and the beauty of imperfection. \
         Square composition, no text, seals, or signatures. \
         Serene, contemplative, museum-quality.",
        subject, mood
    )
}

/// Base64 encode bytes (same approach as oauth.rs)
fn base64_encode(bytes: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    let mut i = 0;

    while i < bytes.len() {
        let b1 = bytes[i];
        let b2 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b3 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };

        result.push(CHARS[(b1 >> 2) as usize] as char);
        result.push(CHARS[(((b1 & 0x03) << 4) | (b2 >> 4)) as usize] as char);
        result.push(if i + 1 < bytes.len() {
            CHARS[(((b2 & 0x0f) << 2) | (b3 >> 6)) as usize] as char
        } else {
            '='
        });
        result.push(if i + 2 < bytes.len() {
            CHARS[(b3 & 0x3f) as usize] as char
        } else {
            '='
        });

        i += 3;
    }

    result
}

/// Read a cached avatar and return as data URL, or None if not cached
fn read_cached_avatar(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(format!("data:image/png;base64,{}", base64_encode(&bytes)))
}

/// Download image from URL and save to cache
async fn download_and_cache(url: &str, cache_path: &Path) -> Result<Vec<u8>> {
    debug!("Downloading avatar image from DALL-E URL");
    let client = reqwest::Client::new();
    let response = client
        .get(url)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .context("Failed to download generated avatar image")?;

    if !response.status().is_success() {
        anyhow::bail!("Image download failed with status: {}", response.status());
    }

    let bytes = response
        .bytes()
        .await
        .context("Failed to read image bytes")?;

    // Save to cache
    std::fs::write(cache_path, &bytes).context("Failed to cache avatar image")?;
    info!("Cached avatar image at {:?}", cache_path);

    Ok(bytes.to_vec())
}

/// Get a cached avatar as a data URL. Returns None if not yet generated.
#[tauri::command]
pub async fn get_avatar(app_handle: AppHandle, seed: String) -> Result<Option<String>, String> {
    let dir = avatars_dir(&app_handle).map_err(|e| e.to_string())?;
    let path = avatar_path(&dir, &seed);

    if path.exists() {
        Ok(read_cached_avatar(&path))
    } else {
        Ok(None)
    }
}

/// Generate a new Sumi-e avatar via DALL-E for the given seed.
/// Returns the image as a base64 data URL and caches it to disk.
#[tauri::command]
pub async fn generate_avatar(app_handle: AppHandle, seed: String) -> Result<String, String> {
    let dir = avatars_dir(&app_handle).map_err(|e| e.to_string())?;
    let path = avatar_path(&dir, &seed);

    // Return cached version if it exists
    if path.exists() {
        if let Some(data_url) = read_cached_avatar(&path) {
            debug!("Returning cached avatar for seed: {}", seed);
            return Ok(data_url);
        }
    }

    info!("Generating new Sumi-e avatar for seed: {}", seed);
    let prompt = build_sumie_prompt(&seed);

    // Build DALL-E request body
    let body = serde_json::json!({
        "model": "dall-e-3",
        "prompt": prompt,
        "n": 1,
        "size": "1024x1024",
        "quality": "standard",
        "response_format": "url"
    });

    // Call via proxy
    let response = proxy::proxy_post_json(proxy::endpoints::OPENAI_IMAGES, &body, None)
        .await
        .map_err(|e| format!("Failed to call DALL-E API: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let error_text = response.text().await.unwrap_or_default();
        warn!("DALL-E API error: {} - {}", status, error_text);
        return Err(format!("DALL-E API error: {} - {}", status, error_text));
    }

    let response_json: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse DALL-E response: {}", e))?;

    // Extract image URL from response
    let image_url = response_json["data"][0]["url"]
        .as_str()
        .ok_or_else(|| "No image URL in DALL-E response".to_string())?;

    // Download and cache
    let bytes = download_and_cache(image_url, &path)
        .await
        .map_err(|e| format!("Failed to download avatar: {}", e))?;

    let data_url = format!("data:image/png;base64,{}", base64_encode(&bytes));
    Ok(data_url)
}

/// Delete a cached avatar for the given seed
#[tauri::command]
pub async fn delete_avatar(app_handle: AppHandle, seed: String) -> Result<(), String> {
    let dir = avatars_dir(&app_handle).map_err(|e| e.to_string())?;
    let path = avatar_path(&dir, &seed);
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("Failed to delete avatar: {}", e))?;
        info!("Deleted cached avatar for seed: {}", seed);
    }
    Ok(())
}
