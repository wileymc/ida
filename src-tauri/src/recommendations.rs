use serde::{Deserialize, Serialize};
use std::error::Error;

// Global HTTP client for connection pooling
lazy_static::lazy_static! {
    static ref HTTP_CLIENT: reqwest::Client = reqwest::Client::builder()
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .expect("Failed to create HTTP client");

    // Faster client for URL validation with short timeout
    static ref URL_CHECK_CLIENT: reqwest::Client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .expect("Failed to create URL check client");
}

/// Validate that a URL is reachable (not 404/410)
/// Returns true if URL is valid or unreachable (benefit of doubt)
/// Only returns false for explicit 404/410 responses
async fn validate_url(url: &str) -> bool {
    match URL_CHECK_CLIENT.head(url).send().await {
        Ok(response) => {
            let status = response.status();
            // Only filter out explicit "not found" responses
            // Other errors (403, 500, etc) might be HEAD-specific, so keep them
            if status.as_u16() == 404 || status.as_u16() == 410 {
                eprintln!(
                    "[URL-CHECK] URL returned {} (not found): {}",
                    status.as_u16(),
                    url
                );
                false
            } else {
                true
            }
        }
        Err(e) => {
            // Timeouts, connection errors, etc - give benefit of doubt
            eprintln!(
                "[URL-CHECK] Could not validate URL (keeping it): {} - {}",
                url, e
            );
            true
        }
    }
}

pub use ida_shared::recommendations::{DocumentSource, Recommendation};

#[derive(Debug, Serialize)]
struct OpenAIRequest {
    model: String,
    messages: Vec<OpenAIMessage>,
    temperature: f32,
    max_completion_tokens: u32,
    reasoning_effort: &'static str,
    include_reasoning: bool,
    response_format: serde_json::Value,
}

#[derive(Debug, Serialize)]
struct OpenAIMessage {
    role: String,
    content: String,
}

#[derive(Debug, Deserialize)]
struct OpenAIResponse {
    choices: Vec<OpenAIChoice>,
}

#[derive(Debug, Deserialize)]
struct OpenAIChoice {
    finish_reason: String,
    message: CompletionMessage,
}

#[derive(Debug, Deserialize)]
struct CompletionMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct RecommendationCompletion {
    recommendation: Option<String>,
}

impl OpenAIChoice {
    fn into_recommendation(self) -> Result<Option<String>, serde_json::Error> {
        if self.finish_reason != "stop" {
            eprintln!(
                "[RECS] Ignoring incomplete completion: {}",
                self.finish_reason
            );
            return Ok(None);
        }

        let Some(content) = self.message.content else {
            return Ok(None);
        };
        let completion: RecommendationCompletion = serde_json::from_str(&content)?;
        Ok(completion.recommendation)
    }
}

const SALES_ENGINEERING_PROMPT: &str = r#"Give the sales engineer a short answer they can use during the meeting. Focus on the most recent product question, objection, or technical issue in the transcript. A question may be reported indirectly, such as "the customer asked whether it supports SSO." Treat earlier topics as background.

Return a JSON object with a single field named "recommendation". When the documentation answers the current question or offers a concrete next step, put that answer in "recommendation". Set it to null when there is no actionable issue or the supplied documentation does not support a useful answer.

Use only facts and instructions explicitly supported by the supplied documentation. Start with the answer, use at most 75 words, and skip transcript summaries, acknowledgments, and commentary about missing information.
"#;

fn normalize_text_for_match(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
}

fn contains_keyword(transcript: &str, keyword: &str) -> bool {
    let transcript_lower = transcript.to_lowercase();
    let keyword_lower = keyword.to_lowercase();

    if keyword_lower.contains(' ') {
        return transcript_lower.contains(&keyword_lower);
    }

    let normalized = normalize_text_for_match(transcript);
    normalized
        .split_whitespace()
        .any(|token| token == keyword_lower)
}

fn normalized_filter_text(text: &str) -> String {
    normalize_text_for_match(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn recommendation_suppression_reason(rec: &Recommendation) -> Option<&'static str> {
    let trimmed = rec.text.trim();
    if trimmed.is_empty() {
        return Some("empty recommendation");
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("listening") || lower.starts_with("set groq_api_key") {
        return Some("placeholder recommendation");
    }

    let normalized = normalized_filter_text(trimmed);
    // The model can return only part of the marker, such as NO_RECOMM.
    if normalized.starts_with("no rec") && "no recommendation".starts_with(&normalized) {
        return Some("unsupported recommendation");
    }

    let unhelpful_starts = [
        "it sounds like",
        "it seems like",
        "it seems that",
        "it appears",
        "i notice",
        "i see that",
        "i see you",
        "from what you re saying",
        "from your description",
        "based on what you ve said",
        "you re discussing",
        "you re talking about",
        "you mentioned",
    ];

    if unhelpful_starts
        .iter()
        .any(|prefix| normalized.starts_with(prefix))
    {
        return Some("meta-commentary recommendation");
    }

    let unsupported_patterns = [
        "i don t have information",
        "i do not have information",
        "i dont have information",
        "i don t have access",
        "i do not have access",
        "i cannot answer",
        "i can t answer",
        "this isn t covered",
        "this is not covered",
        "not covered in the documentation",
        "not covered by the documentation",
        "not in the indexed documentation",
        "not found in the indexed documentation",
        "indexed documentation does not",
        "indexed documentation doesn t",
        "provided context does not",
        "provided context doesn t",
        "documentation does not mention",
        "documentation doesn t mention",
        "documentation provided does not",
        "documentation provided doesn t",
        "no relevant documentation",
        "no information about that",
        "not explicitly stated in the documentation",
        "not explicitly covered",
    ];

    if unsupported_patterns
        .iter()
        .any(|pattern| normalized.contains(pattern))
    {
        return Some("unsupported recommendation");
    }

    if rec.sources.is_empty() {
        return Some("missing source attribution");
    }

    None
}

/// Detect if any keyword trigger matches the transcript
/// Returns the matching trigger's FTS query if found
fn detect_instant_trigger(
    transcript: &str,
    triggers: &[crate::vaults::KeywordTrigger],
) -> Option<String> {
    for trigger in triggers {
        if trigger.enabled
            && trigger
                .keywords
                .iter()
                .any(|keyword| contains_keyword(transcript, keyword))
        {
            eprintln!(
                "[RECS-FAST] Trigger '{}' matched",
                trigger.keywords.join(", ")
            );
            return Some(trigger.fts_query.clone());
        }
    }

    None
}

fn compact_snippet(content: &str, max_len: usize) -> String {
    let mut snippet = content.replace('\n', " ");
    snippet = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
    if snippet.len() > max_len {
        snippet.truncate(max_len);
        snippet.push('…');
    }
    snippet
}

fn build_instant_recommendation(results: &[crate::vectordb::SearchResult]) -> Recommendation {
    let mut sources = Vec::new();
    let mut lines = Vec::new();

    for result in results.iter().take(2) {
        let snippet = compact_snippet(&result.content, 220);
        let line = format!("{} — {}. {}", result.title, result.heading, snippet);
        lines.push(line);

        if sources.len() < 3 {
            sources.push(DocumentSource {
                title: result.title.clone(),
                heading: result.heading.clone(),
                url: result.url.clone(),
                score: result.score,
            });
        }
    }

    let text = if lines.is_empty() {
        "Listening...".to_string()
    } else {
        lines.join(" ")
    };

    Recommendation { text, sources }
}

/// Generate embedding for text using OpenAI API via proxy
#[allow(dead_code)]
async fn generate_embedding(text: &str) -> Result<Vec<f32>, Box<dyn Error + Send + Sync>> {
    #[derive(Serialize)]
    struct EmbeddingRequest {
        input: String,
        model: String,
    }

    #[derive(Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingData>,
    }

    #[derive(Deserialize)]
    struct EmbeddingData {
        embedding: Vec<f32>,
    }

    let request = EmbeddingRequest {
        input: text.to_string(),
        model: "text-embedding-3-small".to_string(),
    };

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::OPENAI_EMBEDDINGS, &request, None)
            .await?;

    if !response.status().is_success() {
        let status = response.status();
        let error_text = response.text().await?;
        return Err(format!("OpenAI Embedding API error {}: {}", status, error_text).into());
    }

    let embedding_response: EmbeddingResponse = response.json().await?;
    Ok(embedding_response.data[0].embedding.clone())
}

pub async fn generate_sales_recommendations(
    transcript: &str,
    vault_manager: &std::sync::Arc<std::sync::Mutex<Option<crate::vaults::VaultManager>>>,
    instant_fts_enabled: bool,
    _filters: Option<&()>,
) -> Result<Option<Recommendation>, Box<dyn Error + Send + Sync>> {
    let word_count = transcript.trim().split_whitespace().count();
    eprintln!(
        "[DEBUG] generate_sales_recommendations called with transcript length: {}",
        transcript.len()
    );
    eprintln!("[DEBUG] Transcript word count: {}", word_count);

    eprintln!("[DEBUG] Processing transcript for recommendations...");
    eprintln!("[DEBUG] API calls will go through proxy");

    // Retrieve relevant documentation if vault manager is available
    let mut context_parts = vec![];
    let mut sources = vec![];

    // Get active vault ID for recommendations from the workspace config
    let vault_id_for_recs = vault_manager
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|vm| vm.get_active_vault_id_for_recommendations().ok().flatten())
        })
        .unwrap_or_default();

    let has_vaults = !vault_id_for_recs.is_empty();
    eprintln!(
        "[RECS-RAG] Active vault for recommendations: {}",
        vault_id_for_recs
    );

    if has_vaults && instant_fts_enabled {
        if let Ok(manager_guard) = vault_manager.lock() {
            if let Some(ref vm) = *manager_guard {
                // Load keyword triggers from database
                let triggers = vm.get_enabled_keyword_triggers().unwrap_or_default();

                if let Some(fts_query) = detect_instant_trigger(transcript, &triggers) {
                    eprintln!("[RECS-FAST] Running instant FTS with query: {}", fts_query);
                    match vm.search_single_vault_fts(&fts_query, &vault_id_for_recs, 6) {
                        Ok(results) if !results.is_empty() => {
                            eprintln!("[RECS-FAST] Returning {} instant results", results.len());
                            return Ok(Some(build_instant_recommendation(&results)));
                        }
                        Ok(_) => {
                            eprintln!("[RECS-FAST] No FTS results for query '{}'", fts_query);
                        }
                        Err(e) => {
                            eprintln!("[RECS-FAST] FTS search failed: {}", e);
                        }
                    }
                }
            }
        }
    }

    // Don't process if transcript is too short (need at least 3 words for meaningful recommendations)
    if word_count < 3 {
        eprintln!(
            "[DEBUG] Transcript too short ({} words), skipping recommendation",
            word_count
        );
        return Ok(None);
    }

    if has_vaults {
        eprintln!(
            "[DEBUG] Vaults available, retrieving relevant docs for query: '{}'",
            transcript.chars().take(100).collect::<String>()
        );
        // Generate embedding without holding any locks
        match crate::vectordb::generate_embedding(transcript).await {
            Ok(query_embedding) => {
                eprintln!("[DEBUG] Successfully generated embedding");
                // Now search across all enabled vaults
                if let Ok(manager_guard) = vault_manager.lock() {
                    if let Some(ref vm) = *manager_guard {
                        match vm.search_single_vault_hybrid(
                            transcript,
                            query_embedding,
                            &vault_id_for_recs,
                            7,
                        ) {
                            Ok(results) => {
                                eprintln!("[DEBUG] Found {} relevant doc chunks (single-vault hybrid search)", results.len());
                                for (i, result) in results.iter().enumerate() {
                                    eprintln!("[DEBUG] Doc chunk {}: score={:.4}, title='{}', heading='{}'",
                                        i + 1, result.score, result.title, result.heading);
                                    if result.score > 0.15 {
                                        // Lowered threshold for better recall
                                        let doc_context = format!(
                                            "**{}** ({}): {}",
                                            result.title,
                                            result.heading,
                                            result.content.chars().take(500).collect::<String>()
                                        );
                                        context_parts.push(doc_context);

                                        // Only add to sources if we haven't already added 3
                                        if sources.len() < 3 {
                                            sources.push(DocumentSource {
                                                title: result.title.clone(),
                                                heading: result.heading.clone(),
                                                url: result.url.clone(),
                                                score: result.score,
                                            });
                                            eprintln!("[DEBUG] ✓ Using doc chunk {} with score {:.4} (added to sources)", i + 1, result.score);
                                        } else {
                                            eprintln!("[DEBUG] ✓ Using doc chunk {} with score {:.4} (context only, not in sources)", i + 1, result.score);
                                        }
                                    } else {
                                        eprintln!(
                                            "[DEBUG] ✗ Skipping doc chunk {} (score {:.4} <= 0.15)",
                                            i + 1,
                                            result.score
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                eprintln!("[ERROR] Failed to search vaults: {}", e);
                            }
                        }
                    } else {
                        eprintln!("[WARN] VaultManager is None");
                    }
                } else {
                    eprintln!("[ERROR] Failed to lock VaultManager");
                }
            }
            Err(e) => {
                eprintln!("[ERROR] Failed to generate query embedding: {}", e);
                if let Ok(manager_guard) = vault_manager.lock() {
                    if let Some(ref vm) = *manager_guard {
                        match vm.search_single_vault_fts(transcript, &vault_id_for_recs, 6) {
                            Ok(results) if !results.is_empty() => {
                                eprintln!(
                                    "[RECS-FTS] Embedding failed; returning FTS-only results"
                                );
                                return Ok(Some(build_instant_recommendation(&results)));
                            }
                            Ok(_) => {
                                eprintln!(
                                    "[RECS-FTS] Embedding failed and FTS returned no results"
                                );
                            }
                            Err(err) => {
                                eprintln!("[RECS-FTS] FTS fallback failed: {}", err);
                            }
                        }
                    }
                }
            }
        }
    } else {
        eprintln!("[WARN] No vaults enabled for recommendations");
    }

    // Only generate recommendation if we found relevant documentation
    if context_parts.is_empty() {
        eprintln!("[DEBUG] No relevant documentation found, skipping Groq call");
        return Ok(None);
    }

    // Validate URLs in sources in parallel (remove any that 404)
    let validation_futures: Vec<_> = sources
        .into_iter()
        .map(|source| async move {
            if let Some(ref url) = source.url {
                let is_valid = validate_url(url).await;
                if is_valid {
                    Some(source)
                } else {
                    eprintln!("[DEBUG] Removing source with invalid URL: {}", url);
                    None
                }
            } else {
                // Keep sources without URLs (local files)
                Some(source)
            }
        })
        .collect();

    let results = futures::future::join_all(validation_futures).await;
    let sources: Vec<DocumentSource> = results.into_iter().flatten().collect();
    eprintln!("[DEBUG] {} sources after URL validation", sources.len());
    if sources.is_empty() {
        return Ok(None);
    }

    eprintln!(
        "[DEBUG] Found {} relevant doc chunks, generating recommendation",
        context_parts.len()
    );

    let mut messages = vec![OpenAIMessage {
        role: "system".to_string(),
        content: SALES_ENGINEERING_PROMPT.to_string(),
    }];

    // Add documentation context if available
    if !context_parts.is_empty() {
        let context_message = format!(
            "**Relevant Documentation:**\n\n{}\n\n---\n\nUse this documentation to provide accurate answers.",
            context_parts.join("\n\n")
        );
        messages.push(OpenAIMessage {
            role: "system".to_string(),
            content: context_message,
        });
    }

    messages.push(OpenAIMessage {
        role: "user".to_string(),
        content: transcript.to_string(),
    });

    let request = OpenAIRequest {
        // Recommendations are short, grounded outputs; the 20B production
        // model is the best price/performance fit for this path.
        model: crate::chat::GROQ_FAST_MODEL.to_string(),
        messages,
        temperature: 0.3,
        // The completion budget covers model reasoning as well as the short answer.
        max_completion_tokens: 512,
        reasoning_effort: "low",
        include_reasoning: false,
        response_format: serde_json::json!({
            "type": "json_schema",
            "json_schema": {
                "name": "live_recommendation",
                "strict": true,
                "schema": {
                    "type": "object",
                    "properties": {
                        "recommendation": {"type": ["string", "null"]}
                    },
                    "required": ["recommendation"],
                    "additionalProperties": false
                }
            }
        }),
    };

    eprintln!("[DEBUG] Sending request to Groq API via proxy");
    let response = crate::proxy::proxy_post_json(
        crate::proxy::endpoints::GROQ_CHAT,
        &request,
        None, // No auth required for now
    )
    .await
    .map_err(|e| {
        eprintln!("[ERROR] Failed to send request to proxy: {}", e);
        format!("Failed to send request to proxy: {}", e)
    })?;
    eprintln!(
        "[DEBUG] Received response with status: {}",
        response.status()
    );

    if !response.status().is_success() {
        let status = response.status();
        let error_text = response.text().await?;
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;

    let recommendation = api_response
        .choices
        .into_iter()
        .next()
        .ok_or("No response from Groq")?
        .into_recommendation()?;

    Ok(recommendation.map(|text| Recommendation { text, sources }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(text: &str) -> Recommendation {
        Recommendation {
            text: text.to_string(),
            sources: vec![DocumentSource {
                title: "Docs".to_string(),
                heading: "Section".to_string(),
                url: None,
                score: 0.9,
            }],
        }
    }

    fn completion(finish_reason: &str, content: &str) -> OpenAIChoice {
        OpenAIChoice {
            finish_reason: finish_reason.to_string(),
            message: CompletionMessage {
                content: Some(content.to_string()),
            },
        }
    }

    #[test]
    fn reads_completed_recommendation_and_no_result() {
        assert_eq!(
            completion(
                "stop",
                r#"{"recommendation":"Use the documented connector."}"#
            )
            .into_recommendation()
            .unwrap()
            .as_deref(),
            Some("Use the documented connector.")
        );
        assert_eq!(
            completion("stop", r#"{"recommendation":null}"#)
                .into_recommendation()
                .unwrap(),
            None
        );
    }

    #[test]
    fn ignores_token_limited_completions_and_rejects_unstructured_text() {
        assert_eq!(
            completion("length", r#"{"recommendation":"Use the"}"#)
                .into_recommendation()
                .unwrap(),
            None
        );
        assert!(completion("stop", "NO_RECOMMEND")
            .into_recommendation()
            .is_err());
    }

    #[test]
    fn suppresses_indexed_documentation_refusals() {
        assert_eq!(
            recommendation_suppression_reason(&rec(
                "I don't have information about that in the indexed documentation."
            )),
            Some("unsupported recommendation")
        );
    }

    #[test]
    fn suppresses_full_and_truncated_no_recommendation_markers() {
        for text in [
            "NO_RECOMMENDATION",
            "NO_RECOMM",
            "NO_RECOMMEND",
            " `no_recommen…` ",
            "NO_REC",
        ] {
            assert_eq!(
                recommendation_suppression_reason(&rec(text)),
                Some("unsupported recommendation"),
                "{text:?}"
            );
        }
    }

    #[test]
    fn allows_recommendation_text_that_starts_like_the_marker() {
        assert_eq!(
            recommendation_suppression_reason(&rec(
                "No recommendations appear while the feature is disabled."
            )),
            None
        );
    }

    #[test]
    fn allows_grounded_recommendations_with_sources() {
        assert_eq!(
            recommendation_suppression_reason(&rec(
                "Ida captures system audio directly, so it works across meeting apps without bots."
            )),
            None
        );
    }
}
