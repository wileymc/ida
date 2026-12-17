use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Company acronyms for expansion in chat
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Acronyms {
    /// Map of acronym -> full expansion (e.g., "QRS" -> "Query Reporting Service")
    pub mappings: HashMap<String, String>,
}

impl Acronyms {
    pub fn new() -> Self {
        Self {
            mappings: HashMap::new(),
        }
    }

    /// Add or update an acronym
    pub fn add(&mut self, acronym: String, expansion: String) {
        let normalized_acronym = acronym.trim().to_uppercase();
        let normalized_expansion = expansion.trim().to_string();

        if !normalized_acronym.is_empty() && !normalized_expansion.is_empty() {
            self.mappings
                .insert(normalized_acronym, normalized_expansion);
        }
    }

    /// Remove an acronym
    pub fn remove(&mut self, acronym: &str) {
        let normalized = acronym.trim().to_uppercase();
        self.mappings.remove(&normalized);
    }

    /// Merge with another Acronyms instance
    pub fn merge(&mut self, other: &Acronyms) {
        for (acronym, expansion) in &other.mappings {
            self.mappings.insert(acronym.clone(), expansion.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_add_remove() {
        let mut acronyms = Acronyms::new();
        acronyms.add("QRS".to_string(), "Query Reporting Service".to_string());

        assert_eq!(
            acronyms.mappings.get("QRS"),
            Some(&"Query Reporting Service".to_string())
        );

        acronyms.remove("QRS");
        assert!(acronyms.mappings.is_empty());
    }

    #[test]
    fn test_merge() {
        let mut a = Acronyms::new();
        a.add("A".to_string(), "Alpha".to_string());

        let mut b = Acronyms::new();
        b.add("B".to_string(), "Beta".to_string());

        a.merge(&b);
        assert_eq!(a.mappings.len(), 2);
    }
}
