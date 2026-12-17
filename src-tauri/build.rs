fn main() {
    use std::process::Command;

    for key in [
        "IDA_SERVER_URL",
        "PROXY_URL",
        "IDA_WEBAPP_URL",
        "IDA_OAUTH_SESSION_STORAGE",
        "DESKTOP_OAUTH2_CLIENT_ID",
        "DESKTOP_OAUTH2_AUTH_URL",
        "DESKTOP_OAUTH2_TOKEN_URL",
    ] {
        println!("cargo:rerun-if-env-changed={}", key);
    }

    // Tell the linker to use the bundled libsqlite3 from rusqlite
    println!("cargo:rustc-link-lib=sqlite3");

    // Get the monorepo root directory (parent of src-tauri)
    // CARGO_MANIFEST_DIR is the absolute path to src-tauri
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR not set");
    let manifest_path = std::path::PathBuf::from(&manifest_dir);
    let monorepo_root = manifest_path
        .parent()
        .expect("Could not find parent directory of src-tauri");
    // macOS Keychain ACLs identify ad-hoc signed applications by their exact
    // code hash. Since that hash changes on every local rebuild, using the
    // Keychain in an ad-hoc build causes a password prompt after each build.
    // For stable signed builds, the configured
    // Developer ID identity survives updates, and continue using Keychain.
    // An explicit override is available for unusual build pipelines.
    let oauth_storage_override = std::env::var("IDA_OAUTH_SESSION_STORAGE")
        .ok()
        .map(|value| match value.as_str() {
            "credential-store" | "development-file" => value,
            _ => {
                panic!("IDA_OAUTH_SESSION_STORAGE must be 'credential-store' or 'development-file'")
            }
        });
    let oauth_session_storage = oauth_storage_override.unwrap_or_else(|| {
        let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
        if target_os != "macos" {
            return "credential-store".to_string();
        }

        let stable_signing_identity = std::env::var("TAURI_CONFIG")
            .ok()
            .and_then(|config| serde_json::from_str::<serde_json::Value>(&config).ok())
            .and_then(|config| {
                config
                    .pointer("/bundle/macOS/signingIdentity")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .map(str::to_string)
            })
            .is_some_and(|identity| !identity.is_empty() && identity != "-");

        if stable_signing_identity {
            "credential-store".to_string()
        } else {
            "development-file".to_string()
        }
    });
    println!(
        "cargo:rustc-env=IDA_OAUTH_SESSION_STORAGE={}",
        oauth_session_storage
    );
    if oauth_session_storage == "development-file" {
        println!(
            "cargo:warning=Ad-hoc macOS build: using the private development OAuth session file to avoid unstable Keychain ACL prompts"
        );
    }

    // Native clients are public. Never load confidential server environment files.
    for (name, default) in [
        ("DESKTOP_OAUTH2_CLIENT_ID", ""),
        (
            "DESKTOP_OAUTH2_AUTH_URL",
            "https://accounts.google.com/o/oauth2/v2/auth",
        ),
        (
            "DESKTOP_OAUTH2_TOKEN_URL",
            "https://oauth2.googleapis.com/token",
        ),
    ] {
        let value = std::env::var(name).unwrap_or_else(|_| default.into());
        assert!(!value.contains(['\n', '\r']));
        println!("cargo:rustc-env={name}={value}");
    }

    // Embed Proxy URL for API calls (all API calls go through this)
    let server_url = std::env::var("IDA_SERVER_URL")
        .ok()
        .or_else(|| std::env::var("PROXY_URL").ok())
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| "http://localhost:3000".into());

    if !server_url.is_empty() {
        println!("cargo:rustc-env=IDA_SERVER_URL={}", server_url);
        println!("cargo:rustc-env=PROXY_URL={}", server_url);
    } else {
        println!("cargo:rustc-env=IDA_SERVER_URL=");
        println!("cargo:rustc-env=PROXY_URL=");
        println!("cargo:warning=IDA_SERVER_URL not found in environment - API calls will fail");
    }

    // Embed webapp origin for share-link generation.
    // Defaults are handled in application code when unset.
    let webapp_url = std::env::var("IDA_WEBAPP_URL").unwrap_or_default();
    println!("cargo:rustc-env=IDA_WEBAPP_URL={}", webapp_url);

    // Embed build metadata for the About dialog
    let build_date = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    println!("cargo:rustc-env=IDA_BUILD_DATE={}", build_date);

    // Git commit SHA (best-effort)
    let git_commit = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(monorepo_root)
        .output()
        .ok()
        .and_then(|o| {
            if o.status.success() {
                String::from_utf8(o.stdout).ok()
            } else {
                None
            }
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(commit) = git_commit {
        println!("cargo:rustc-env=IDA_GIT_COMMIT={}", commit);
    } else {
        println!("cargo:rustc-env=IDA_GIT_COMMIT=unknown");
        println!("cargo:warning=Unable to determine git commit SHA for build metadata");
    }

    // Rust compiler version (best-effort)
    let rustc_version = Command::new("rustc")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| {
            if o.status.success() {
                String::from_utf8(o.stdout).ok()
            } else {
                None
            }
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(v) = rustc_version {
        println!("cargo:rustc-env=IDA_RUSTC_VERSION={}", v);
    } else {
        println!("cargo:rustc-env=IDA_RUSTC_VERSION=unknown");
    }

    tauri_build::build()
}
