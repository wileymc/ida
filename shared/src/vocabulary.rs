use serde::{Deserialize, Serialize};

/// Custom vocabulary terms for transcription accuracy
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CustomVocabulary {
    /// List of terms (company names, product names, technical terms, etc.)
    pub terms: Vec<String>,
}

impl CustomVocabulary {
    pub fn new() -> Self {
        Self { terms: Vec::new() }
    }

    /// Add a term to the vocabulary
    pub fn add(&mut self, term: String) {
        let normalized = term.trim().to_string();
        if !normalized.is_empty() && !self.terms.contains(&normalized) {
            self.terms.push(normalized);
        }
    }

    /// Remove a term from the vocabulary
    pub fn remove(&mut self, term: &str) {
        let normalized = term.trim();
        self.terms.retain(|t| t != normalized);
    }

    /// Get terms as a JSON array string for AssemblyAI
    pub fn to_json_array(&self) -> String {
        serde_json::to_string(&self.terms).unwrap_or_else(|_| "[]".to_string())
    }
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
