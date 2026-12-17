use anyhow::Result;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{OnceLock, RwLock};
use tokio::fs;
use tracing::{debug, error, info};

pub use ida_shared::acronyms::Acronyms;

/// Extension trait for Acronyms that provides text expansion (requires regex)
pub trait AcronymsExpand {
    fn expand_text(&self, text: &str) -> String;
}

impl AcronymsExpand for Acronyms {
    /// Expand acronyms in the given text
    /// Returns the expanded text with acronyms replaced
    fn expand_text(&self, text: &str) -> String {
        if self.mappings.is_empty() {
            return text.to_string();
        }

        let mut result = text.to_string();

        // Sort by length (longest first) to handle overlapping acronyms correctly
        let mut sorted_acronyms: Vec<(&String, &String)> = self.mappings.iter().collect();
        sorted_acronyms.sort_by(|a, b| b.0.len().cmp(&a.0.len()));

        for (acronym, expansion) in sorted_acronyms {
            // Use word boundary matching to avoid partial replacements
            // Match the acronym as a whole word (case-insensitive)
            let pattern = format!(r"\b{}\b", regex::escape(acronym));
            if let Ok(re) = regex::RegexBuilder::new(&pattern)
                .case_insensitive(true)
                .build()
            {
                // Replace with expansion, showing both for clarity
                let replacement = format!("{} ({})", acronym, expansion);
                result = re.replace_all(&result, replacement.as_str()).to_string();
            }
        }

        result
    }
}

/// Global acronym storage
static ACRONYMS_BY_SCOPE: OnceLock<RwLock<HashMap<String, Acronyms>>> = OnceLock::new();
static ACTIVE_SCOPE: OnceLock<RwLock<Option<String>>> = OnceLock::new();
const DEFAULT_SCOPE: &str = "__global__";

/// Initialize or get the global acronyms
fn get_acronyms_lock() -> &'static RwLock<HashMap<String, Acronyms>> {
    ACRONYMS_BY_SCOPE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn get_active_scope_lock() -> &'static RwLock<Option<String>> {
    ACTIVE_SCOPE.get_or_init(|| RwLock::new(None))
}

fn normalize_scope(scope: Option<&str>) -> String {
    scope
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_SCOPE)
        .to_string()
}

fn current_scope() -> String {
    get_active_scope_lock()
        .read()
        .ok()
        .and_then(|guard| guard.clone())
        .unwrap_or_else(|| DEFAULT_SCOPE.to_string())
}

pub fn set_active_vault(vault_id: Option<String>) {
    if let Ok(mut guard) = get_active_scope_lock().write() {
        *guard = Some(normalize_scope(vault_id.as_deref()));
    }
}

/// Get the current acronyms (clone)
pub fn get_acronyms() -> Acronyms {
    get_acronyms_for_vault(None)
}

pub fn get_acronyms_for_vault(vault_id: Option<&str>) -> Acronyms {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_acronyms_lock();
    lock.read()
        .ok()
        .and_then(|guard| guard.get(&scope).cloned())
        .unwrap_or_default()
}

/// Set the acronyms (replaces existing)
pub fn set_acronyms(acronyms: Acronyms) {
    set_acronyms_for_vault(None, acronyms);
}

pub fn set_acronyms_for_vault(vault_id: Option<&str>, acronyms: Acronyms) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_acronyms_lock();
    if let Ok(mut guard) = lock.write() {
        guard.insert(scope, acronyms);
    }
}

/// Add a single acronym to the global store
pub fn add_acronym(acronym: String, expansion: String) {
    add_acronym_for_vault(None, acronym, expansion);
}

pub fn add_acronym_for_vault(vault_id: Option<&str>, acronym: String, expansion: String) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_acronyms_lock();
    if let Ok(mut guard) = lock.write() {
        guard
            .entry(scope)
            .or_insert_with(Acronyms::new)
            .add(acronym, expansion);
    }
}

/// Remove a single acronym from the global store
pub fn remove_acronym(acronym: &str) {
    remove_acronym_for_vault(None, acronym);
}

pub fn remove_acronym_for_vault(vault_id: Option<&str>, acronym: &str) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_acronyms_lock();
    if let Ok(mut guard) = lock.write() {
        guard
            .entry(scope)
            .or_insert_with(Acronyms::new)
            .remove(acronym);
    }
}

/// Expand acronyms in the given text using the global store
pub fn expand_acronyms_in_text(text: &str) -> String {
    let acronyms = get_acronyms();
    acronyms.expand_text(text)
}

/// Load acronyms from a JSON file
pub async fn load_acronyms_from_file(path: &Path) -> Result<Acronyms> {
    debug!(path = %path.display(), "Loading acronyms from file");

    if !path.exists() {
        debug!("Acronyms file does not exist, returning empty");
        return Ok(Acronyms::new());
    }

    let contents = fs::read_to_string(path).await?;
    let acronyms: Acronyms = serde_json::from_str(&contents)?;

    info!(count = acronyms.mappings.len(), "Loaded acronyms from file");
    Ok(acronyms)
}

/// Save acronyms to a JSON file
pub async fn save_acronyms_to_file(acronyms: &Acronyms, path: &Path) -> Result<()> {
    debug!(path = %path.display(), count = acronyms.mappings.len(), "Saving acronyms to file");

    // Ensure parent directory exists
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }

    let json = serde_json::to_string_pretty(acronyms)?;
    fs::write(path, json).await?;

    info!("Acronyms saved successfully");
    Ok(())
}

/// Initialize acronyms from app data directory
#[allow(dead_code)]
pub async fn init_acronyms(app_data_dir: &Path) -> Result<()> {
    init_acronyms_for_vault(app_data_dir, None).await
}

fn acronyms_path_for_vault(app_data_dir: &Path, vault_id: Option<&str>) -> std::path::PathBuf {
    let scope = normalize_scope(vault_id);
    app_data_dir
        .join("vault_terms")
        .join(scope)
        .join("acronyms.json")
}

pub async fn init_acronyms_for_vault(app_data_dir: &Path, vault_id: Option<&str>) -> Result<()> {
    let acronyms_path = acronyms_path_for_vault(app_data_dir, vault_id);

    match load_acronyms_from_file(&acronyms_path).await {
        Ok(acronyms) => {
            info!(count = acronyms.mappings.len(), "Initialized acronyms");
            set_acronyms_for_vault(vault_id, acronyms);
            Ok(())
        }
        Err(e) => {
            error!(error = %e, "Failed to load acronyms, using empty set");
            set_acronyms_for_vault(vault_id, Acronyms::new());
            Err(e)
        }
    }
}

/// Persist current acronyms to app data directory
pub async fn persist_acronyms(app_data_dir: &Path) -> Result<()> {
    persist_acronyms_for_vault(app_data_dir, None).await
}

pub async fn persist_acronyms_for_vault(app_data_dir: &Path, vault_id: Option<&str>) -> Result<()> {
    let acronyms_path = acronyms_path_for_vault(app_data_dir, vault_id);
    let acronyms = get_acronyms_for_vault(vault_id);
    save_acronyms_to_file(&acronyms, &acronyms_path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_expand_acronyms() {
        let mut acronyms = Acronyms::new();
        acronyms.add("QRS".to_string(), "Query Reporting Service".to_string());
        acronyms.add(
            "API".to_string(),
            "Application Programming Interface".to_string(),
        );

        let text = "We use QRS for our data needs and expose an API.";
        let expanded = acronyms.expand_text(text);

        assert!(expanded.contains("Query Reporting Service"));
        assert!(expanded.contains("Application Programming Interface"));
    }

    #[test]
    fn test_case_insensitive() {
        let mut acronyms = Acronyms::new();
        acronyms.add("qrs".to_string(), "Query Reporting Service".to_string());

        let text = "Tell me about QRS and qrs.";
        let expanded = acronyms.expand_text(text);

        // Both should be expanded
        assert!(expanded.matches("Query Reporting Service").count() >= 1);
    }

    #[test]
    fn test_word_boundary() {
        let mut acronyms = Acronyms::new();
        acronyms.add("IT".to_string(), "Information Technology".to_string());

        let text = "IT is important but ITERATION is different.";
        let expanded = acronyms.expand_text(text);

        // Should expand IT but not affect ITERATION
        assert!(expanded.contains("Information Technology"));
        assert!(expanded.contains("ITERATION"));
        assert!(!expanded.contains("INFORMATION TECHNOLOGYERATION"));
    }
}
