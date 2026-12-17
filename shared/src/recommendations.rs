use serde::{Deserialize, Serialize};

/// AI-generated recommendation with source attribution
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Recommendation {
    pub text: String,
    pub sources: Vec<DocumentSource>,
}

/// Source document that a recommendation was derived from
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DocumentSource {
    pub title: String,
    pub heading: String,
    pub url: Option<String>,
    pub score: f32,
}
