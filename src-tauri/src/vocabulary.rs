use anyhow::Result;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{OnceLock, RwLock};
use tokio::fs;
use tracing::{debug, error, info};

pub use ida_shared::vocabulary::CustomVocabulary;

/// Global vocabulary storage
static VOCABULARY_BY_SCOPE: OnceLock<RwLock<HashMap<String, CustomVocabulary>>> = OnceLock::new();
static ACTIVE_SCOPE: OnceLock<RwLock<Option<String>>> = OnceLock::new();
const DEFAULT_SCOPE: &str = "__global__";

/// Initialize or get the global vocabulary
fn get_vocabulary_lock() -> &'static RwLock<HashMap<String, CustomVocabulary>> {
    VOCABULARY_BY_SCOPE.get_or_init(|| RwLock::new(HashMap::new()))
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

/// Get the current vocabulary (clone)
pub fn get_vocabulary() -> CustomVocabulary {
    get_vocabulary_for_vault(None)
}

pub fn get_vocabulary_for_vault(vault_id: Option<&str>) -> CustomVocabulary {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_vocabulary_lock();
    lock.read()
        .ok()
        .and_then(|guard| guard.get(&scope).cloned())
        .unwrap_or_default()
}

/// Set the vocabulary (replaces existing)
pub fn set_vocabulary(vocab: CustomVocabulary) {
    set_vocabulary_for_vault(None, vocab);
}

pub fn set_vocabulary_for_vault(vault_id: Option<&str>, vocab: CustomVocabulary) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_vocabulary_lock();
    if let Ok(mut guard) = lock.write() {
        guard.insert(scope, vocab);
    }
}

/// Add a single term to the global store
pub fn add_term(term: String) {
    add_term_for_vault(None, term);
}

pub fn add_term_for_vault(vault_id: Option<&str>, term: String) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_vocabulary_lock();
    if let Ok(mut guard) = lock.write() {
        guard
            .entry(scope)
            .or_insert_with(CustomVocabulary::new)
            .add(term);
    }
}

/// Remove a single term from the global store
#[allow(dead_code)]
pub fn remove_term(term: &str) {
    remove_term_for_vault(None, term);
}

#[allow(dead_code)]
pub fn remove_term_for_vault(vault_id: Option<&str>, term: &str) {
    let scope = vault_id
        .map(|value| normalize_scope(Some(value)))
        .unwrap_or_else(current_scope);
    let lock = get_vocabulary_lock();
    if let Ok(mut guard) = lock.write() {
        guard
            .entry(scope)
            .or_insert_with(CustomVocabulary::new)
            .remove(term);
    }
}

/// Get vocabulary as JSON array string for AssemblyAI
pub fn get_vocabulary_json_array() -> String {
    let vocab = get_vocabulary();
    vocab.to_json_array()
}

/// Load vocabulary from a JSON file
pub async fn load_vocabulary_from_file(path: &Path) -> Result<CustomVocabulary> {
    debug!(path = %path.display(), "Loading vocabulary from file");

    if !path.exists() {
        debug!("Vocabulary file does not exist, returning empty");
        return Ok(CustomVocabulary::new());
    }

    let contents = fs::read_to_string(path).await?;
    let vocab: CustomVocabulary = serde_json::from_str(&contents)?;

    info!(count = vocab.terms.len(), "Loaded vocabulary from file");
    Ok(vocab)
}

/// Save vocabulary to a JSON file
pub async fn save_vocabulary_to_file(vocab: &CustomVocabulary, path: &Path) -> Result<()> {
    debug!(path = %path.display(), count = vocab.terms.len(), "Saving vocabulary to file");

    // Ensure parent directory exists
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }

    let json = serde_json::to_string_pretty(vocab)?;
    fs::write(path, json).await?;

    info!("Vocabulary saved successfully");
    Ok(())
}

/// Initialize vocabulary from app data directory
#[allow(dead_code)]
pub async fn init_vocabulary(app_data_dir: &Path) -> Result<()> {
    init_vocabulary_for_vault(app_data_dir, None).await
}

fn vocabulary_path_for_vault(app_data_dir: &Path, vault_id: Option<&str>) -> std::path::PathBuf {
    let scope = normalize_scope(vault_id);
    app_data_dir
        .join("vault_terms")
        .join(scope)
        .join("vocabulary.json")
}

pub async fn init_vocabulary_for_vault(app_data_dir: &Path, vault_id: Option<&str>) -> Result<()> {
    let vocab_path = vocabulary_path_for_vault(app_data_dir, vault_id);

    match load_vocabulary_from_file(&vocab_path).await {
        Ok(vocab) => {
            info!(count = vocab.terms.len(), "Initialized vocabulary");
            set_vocabulary_for_vault(vault_id, vocab);
            Ok(())
        }
        Err(e) => {
            error!(error = %e, "Failed to load vocabulary, using empty set");
            set_vocabulary_for_vault(vault_id, CustomVocabulary::new());
            Err(e)
        }
    }
}

/// Persist current vocabulary to app data directory
pub async fn persist_vocabulary(app_data_dir: &Path) -> Result<()> {
    persist_vocabulary_for_vault(app_data_dir, None).await
}

pub async fn persist_vocabulary_for_vault(
    app_data_dir: &Path,
    vault_id: Option<&str>,
) -> Result<()> {
    let vocab_path = vocabulary_path_for_vault(app_data_dir, vault_id);
    let vocab = get_vocabulary_for_vault(vault_id);
    save_vocabulary_to_file(&vocab, &vocab_path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_add_remove_terms() {
        let mut vocab = CustomVocabulary::new();
        vocab.add("PostgreSQL".to_string());
        vocab.add("Kubernetes".to_string());

        assert_eq!(vocab.terms.len(), 2);
        assert!(vocab.terms.contains(&"PostgreSQL".to_string()));

        vocab.remove("PostgreSQL");
        assert_eq!(vocab.terms.len(), 1);
        assert!(!vocab.terms.contains(&"PostgreSQL".to_string()));
    }

    #[test]
    fn test_no_duplicates() {
        let mut vocab = CustomVocabulary::new();
        vocab.add("PostgreSQL".to_string());
        vocab.add("PostgreSQL".to_string());

        assert_eq!(vocab.terms.len(), 1);
    }

    #[test]
    fn test_json_array() {
        let mut vocab = CustomVocabulary::new();
        vocab.add("PostgreSQL".to_string());
        vocab.add("OAuth".to_string());

        let json = vocab.to_json_array();
        assert!(json.contains("PostgreSQL"));
        assert!(json.contains("OAuth"));
    }
}
