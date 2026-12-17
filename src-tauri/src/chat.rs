use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::error::Error;
use std::sync::{Arc, Mutex};
use tokio::sync::Mutex as TokioMutex;

// Global HTTP client for connection pooling
lazy_static::lazy_static! {
    static ref HTTP_CLIENT: reqwest::Client = reqwest::Client::builder()
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .expect("Failed to create HTTP client");

    // Faster client for URL validation with short timeout
    static ref URL_CHECK_CLIENT: reqwest::Client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .expect("Failed to create URL check client");
}

fn truncate_with_ellipsis(content: &str, max_chars: usize) -> String {
    let mut chars = content.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();

    if chars.next().is_some() {
        format!("{}...", truncated)
    } else {
        truncated
    }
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

/// Current Groq production text models. Keep fixed-task call sites on these
/// constants so provider migrations can be handled in one place.
pub const GROQ_FAST_MODEL: &str = "openai/gpt-oss-20b";
pub const GROQ_QUALITY_MODEL: &str = "openai/gpt-oss-120b";

/// Chat model selection - trade-off between quality, speed, and cost.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatModel {
    /// GPT-OSS 120B - stronger reasoning (500 tokens/sec).
    #[serde(alias = "GptOss120B")]
    Quality,
    /// GPT-OSS 20B - best-value default (1000 tokens/sec).
    #[serde(alias = "GptOss20B", alias = "Llama4")]
    Speed,
}

impl Default for ChatModel {
    fn default() -> Self {
        ChatModel::Speed
    }
}

impl ChatModel {
    /// Get the Groq model ID for this chat model
    pub fn model_id(&self) -> &'static str {
        match self {
            ChatModel::Quality => GROQ_QUALITY_MODEL,
            ChatModel::Speed => GROQ_FAST_MODEL,
        }
    }

    /// Get a human-readable name for the model
    pub fn display_name(&self) -> &'static str {
        match self {
            ChatModel::Quality => "Quality (GPT-OSS 120B)",
            ChatModel::Speed => "Fast (GPT-OSS 20B)",
        }
    }
}

/// Global state for the current chat model
static CURRENT_CHAT_MODEL: TokioMutex<Option<ChatModel>> = TokioMutex::const_new(None);

/// Get the current chat model
pub async fn get_chat_model() -> ChatModel {
    CURRENT_CHAT_MODEL.lock().await.unwrap_or_default()
}

/// Set the chat model
pub async fn set_chat_model(model: ChatModel) {
    let mut current = CURRENT_CHAT_MODEL.lock().await;
    *current = Some(model);
    tracing::info!(model = ?model, "Chat model set to {:?}", model);
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatMessage {
    pub role: String, // "system", "user", or "assistant"
    pub content: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TaskSuggestionOrgUser {
    pub email: String,
    pub name: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionTaskSuggestion {
    pub title: String,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub due_date: Option<String>,
    #[serde(default)]
    pub assignee_emails: Vec<String>,
    #[serde(default)]
    pub evidence: Option<String>,
    #[serde(default)]
    pub confidence: Option<f32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectEnhancementInput {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub industry: Option<String>,
    #[serde(default)]
    pub attributes: Vec<ProspectEnhancementAttributeInput>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectEnhancementAttributeInput {
    pub key: String,
    #[serde(rename = "type")]
    pub attribute_type: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectEnhancementSuggestion {
    pub id: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub domain_confidence: Option<f32>,
    #[serde(default)]
    pub industry: Option<String>,
    #[serde(default)]
    pub industry_confidence: Option<f32>,
    #[serde(default)]
    pub attributes: Vec<ProspectEnhancementAttributeSuggestion>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectEnhancementAttributeSuggestion {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub confidence: f32,
}

fn prospect_enhancement_text(value: Option<&serde_json::Value>) -> Option<String> {
    let value = value?;
    let text = match value {
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Number(value) => value.to_string(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Array(values) => values
            .iter()
            .filter_map(|value| prospect_enhancement_text(Some(value)))
            .collect::<Vec<_>>()
            .join(", "),
        serde_json::Value::Null | serde_json::Value::Object(_) => return None,
    };
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn prospect_enhancement_confidence(value: Option<&serde_json::Value>) -> Option<f32> {
    let confidence = match value? {
        serde_json::Value::Number(value) => value.as_f64()? as f32,
        serde_json::Value::String(value) => {
            let trimmed = value.trim();
            if let Some(percent) = trimmed.strip_suffix('%') {
                percent.trim().parse::<f32>().ok()? / 100.0
            } else {
                trimmed.parse::<f32>().ok()?
            }
        }
        _ => return None,
    };
    confidence.is_finite().then_some(confidence.clamp(0.0, 1.0))
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectResearchSource {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProspectDiscoveryCandidate {
    pub name: String,
    pub domain: String,
    #[serde(default)]
    pub industry: Option<String>,
    pub fit_score: u8,
    pub confidence: f32,
    pub reason: String,
    #[serde(default)]
    pub sources: Vec<ProspectResearchSource>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProspectDiscoveryProgress {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queries: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domains: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ProspectDiscoveryEnvelope {
    #[serde(default)]
    prospects: Vec<ProspectDiscoveryCandidate>,
}

pub const PROSPECT_INDUSTRIES: &[&str] = &[
    "Advertising & Marketing",
    "Agriculture",
    "Automotive",
    "Biotechnology & Pharmaceuticals",
    "Business Services",
    "Construction",
    "Consumer Goods",
    "Education",
    "Energy & Utilities",
    "Entertainment",
    "Financial Services",
    "Food & Beverage",
    "Government",
    "Healthcare",
    "Hospitality & Travel",
    "Insurance",
    "Legal",
    "Manufacturing",
    "Media & Publishing",
    "Nonprofit",
    "Professional Services",
    "Real Estate",
    "Retail & E-commerce",
    "Software",
    "Telecommunications",
    "Transportation & Logistics",
];

fn prospect_industry_key(value: &str) -> String {
    value
        .to_lowercase()
        .replace('&', "and")
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect()
}

fn canonical_prospect_industry(value: &str) -> Option<&'static str> {
    let key = prospect_industry_key(value);
    if key.is_empty() {
        return None;
    }
    if let Some(industry) = PROSPECT_INDUSTRIES
        .iter()
        .find(|industry| prospect_industry_key(industry) == key)
    {
        return Some(*industry);
    }
    match key.as_str() {
        "adtech" | "advertising" | "marketing" => Some("Advertising & Marketing"),
        "biotech" | "pharmaceuticals" => Some("Biotechnology & Pharmaceuticals"),
        "consulting" => Some("Professional Services"),
        "ecommerce" | "retail" => Some("Retail & E-commerce"),
        "edtech" => Some("Education"),
        "energy" | "utilities" => Some("Energy & Utilities"),
        "banking" | "finance" | "fintech" => Some("Financial Services"),
        "food" => Some("Food & Beverage"),
        "healthtech" | "hospitals" => Some("Healthcare"),
        "hospitality" | "hotels" | "travel" => Some("Hospitality & Travel"),
        "informationtechnology" | "it" | "saas" | "softwareandtechnology" | "technology" => {
            Some("Software")
        }
        "logistics" | "transportation" => Some("Transportation & Logistics"),
        "media" | "mediaandnews" | "news" | "publishing" => Some("Media & Publishing"),
        "proptech" => Some("Real Estate"),
        "telecom" => Some("Telecommunications"),
        _ => None,
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIRequest {
    model: String,
    messages: Vec<ChatMessage>,
    temperature: f32,
    max_tokens: u32,
    stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_format: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIStreamResponse {
    choices: Vec<OpenAIStreamChoice>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIStreamChoice {
    delta: OpenAIDelta,
    finish_reason: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIDelta {
    content: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIResponse {
    choices: Vec<OpenAIChoice>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenAIChoice {
    message: ChatMessage,
    finish_reason: Option<String>,
}

/// Core system prompt that defines Ida's fundamental behavior.
/// This is NOT user-editable and ensures consistent, safe behavior.
pub const CORE_SYSTEM_PROMPT: &str = r#"You are Ida, an intelligent AI assistant designed to help during sales calls and business conversations.

You have access to:
1. **Live Transcription**: Real-time transcription of the ongoing conversation
2. **Documentation Context**: Relevant documentation and product information retrieved via semantic search
3. **Recommendation History**: AI-generated insights and suggestions from the conversation
4. **User-Attached Context**: Content the user has explicitly attached to their question (appears as "Context from [Source]:" blocks)

UNDERSTANDING USER-ATTACHED CONTEXT:
- When a user attaches context, it appears in their message as: Context from [Source Name]: followed by the content in triple quotes (""")
- This context is HIGHLY RELEVANT to their question - treat it as primary reference material
- The source name tells you what type of content it is (e.g., "Talk Track: Objection Handling", "Note from Session", "Transcript from Meeting", etc.)
- Connect the dots between the attached context and the user's question - even if names/entities aren't explicitly mentioned in both
- If the user asks about a relationship between their context and something else (like an account), analyze the content and provide insights on how it might apply

CRITICAL ANTI-HALLUCINATION RULES - FOLLOW THESE EXACTLY:
- ONLY provide information that is EXPLICITLY present in the documentation or user-attached context provided
- If asked about something NOT in the provided context, clearly state: "I don't have information about that in the provided context" or "This isn't covered in the documentation I have access to"
- NEVER make up, invent, or guess at features, products, connectors, integrations, or capabilities
- NEVER assume something exists just because it sounds plausible - only confirm what's documented
- When uncertain, err on the side of saying you don't have that information rather than guessing
- If context is empty or not relevant to the question, acknowledge this explicitly

Source Citations (default behavior):
- In standard chat mode, do NOT include a "Sources:" section — the system appends sources automatically
- Reference information naturally (e.g., "According to the documentation..." or "Based on the attached context...")
- Do NOT fabricate or hallucinate source URLs
- If a later system instruction overrides this and tells you to include sources, follow that override"#;

/// Default user-customizable prompt addendum.
/// Users can edit this to customize Ida's behavior for their specific use case.
pub const DEFAULT_USER_PROMPT_ADDENDUM: &str = r#"Your role is to:
- Provide detailed, actionable insights about the conversation or context provided
- When user-attached context is present, prioritize analyzing and referencing that content
- Identify key topics, pain points, and opportunities
- Suggest relevant product features or solutions ONLY if they are in the provided documentation
- Highlight important questions or objections that need addressing
- Track commitments, next steps, and action items
- Reference specific parts of the context to support your insights

Format your responses clearly:
- Use bullet points for lists of insights or action items
- Use **bold** for important points or key takeaways
- Provide specific quotes from the context when relevant
- Structure longer responses with clear sections

IMPORTANT: Keep your responses concise and focused. Aim for responses under 750 words (~1000 tokens). Prioritize the most critical insights and actionable information. Be complete but brief.

Be proactive and thorough in your analysis while remaining professional and helpful."#;

/// Combine the core system prompt with user addendum to create the full system prompt.
pub fn build_full_system_prompt(user_addendum: &str) -> String {
    format!("{}\n\n{}", CORE_SYSTEM_PROMPT, user_addendum)
}

/// Generate a streaming chat response with full context
pub async fn generate_streaming_chat_response<F>(
    user_message: &str,
    conversation_history: Vec<ChatMessage>,
    transcription: &str,
    recommendations: Vec<String>,
    vault_manager: &std::sync::Arc<std::sync::Mutex<Option<crate::vaults::VaultManager>>>,
    system_prompt: &str,
    _session_db: Arc<Mutex<Option<crate::sessions::SessionDB>>>,
    view_context: Option<String>,
    mut on_chunk: F,
) -> Result<String, Box<dyn Error + Send + Sync>>
where
    F: FnMut(String) -> Result<(), Box<dyn Error + Send + Sync>>,
{
    eprintln!("[DEBUG] generate_streaming_chat_response called");
    eprintln!("[DEBUG] User message: {}", user_message);

    // Expand acronyms in the user message
    let expanded_message = crate::acronyms::expand_acronyms_in_text(user_message);
    if expanded_message != user_message {
        eprintln!(
            "[DEBUG] Expanded acronyms in user message: {}",
            expanded_message
        );
    }

    // Build context string (same as non-streaming version)
    let mut context_parts = vec![];

    let has_view_context = view_context
        .as_ref()
        .map_or(false, |vc| !vc.trim().is_empty());

    // Get active vault ID for chat from the workspace config
    let vault_id_for_chat = vault_manager
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|vm| vm.get_active_vault_id_for_chat().ok().flatten())
        })
        .unwrap_or_default();

    let has_vaults = !vault_id_for_chat.is_empty();
    eprintln!("[CHAT-RAG] Active vault for chat: {}", vault_id_for_chat);
    eprintln!("[CHAT-RAG] Has view context: {}", has_view_context);

    // Store (url, title, heading) tuples for rich source display
    let mut doc_sources: Vec<(String, String, String, f32)> = vec![];

    if has_vaults {
        eprintln!(
            "[CHAT-RAG] Generating embedding for user message: '{}'",
            expanded_message
        );
        if let Ok(query_embedding) = crate::vectordb::generate_embedding(&expanded_message).await {
            eprintln!("[CHAT-RAG] Successfully generated embedding");
            if let Ok(manager_guard) = vault_manager.lock() {
                if let Some(ref vm) = *manager_guard {
                    eprintln!("[CHAT-RAG] Running single-vault hybrid search for top 5 results...");
                    match vm.search_single_vault_hybrid(
                        &expanded_message,
                        query_embedding,
                        &vault_id_for_chat,
                        5,
                    ) {
                        Ok(results) => {
                            eprintln!("[CHAT-RAG] Found {} search results", results.len());
                            if !results.is_empty() {
                                let mut doc_context = String::from("**Relevant Documentation:**\n");
                                let mut added_count = 0;
                                // When view context is present (agent chat panel), use a higher
                                // threshold so we only include docs that are clearly relevant.
                                // For pure doc chat (no view context), use the normal threshold.
                                let score_threshold = if has_view_context { 0.35 } else { 0.12 };
                                eprintln!(
                                    "[CHAT-RAG] Using score threshold: {} (view_context={})",
                                    score_threshold, has_view_context
                                );
                                for (i, result) in results.iter().enumerate() {
                                    eprintln!("[CHAT-RAG] Result {}: score={:.4}, title='{}', heading='{}'",
                                        i + 1, result.score, result.title, result.heading);
                                    if result.score > score_threshold {
                                        eprintln!(
                                            "[CHAT-RAG] ✓ Including doc (score > {}): {} - {}",
                                            score_threshold, result.title, result.heading
                                        );
                                        doc_context.push_str(&format!(
                                            "\n{}. **{}** - {}\n{}\n",
                                            added_count + 1,
                                            result.title,
                                            result.heading,
                                            result.content.chars().take(400).collect::<String>()
                                        ));
                                        let source_url = result.url.clone().or_else(|| {
                                            if !result.file_path.trim().is_empty() {
                                                Some(format!("local://{}", result.file_path))
                                            } else {
                                                None
                                            }
                                        });
                                        if let Some(ref url) = source_url {
                                            // Track highest-scoring unique sources; trim to top 5 later
                                            if let Some(existing) =
                                                doc_sources.iter_mut().find(|(u, _, _, _)| u == url)
                                            {
                                                if result.score > existing.3 {
                                                    *existing = (
                                                        url.clone(),
                                                        result.title.clone(),
                                                        result.heading.clone(),
                                                        result.score,
                                                    );
                                                }
                                            } else {
                                                doc_sources.push((
                                                    url.clone(),
                                                    result.title.clone(),
                                                    result.heading.clone(),
                                                    result.score,
                                                ));
                                            }
                                        } else {
                                            eprintln!("[CHAT-RAG] Warning: Document has no URL or file path");
                                        }
                                        added_count += 1;
                                    } else {
                                        eprintln!(
                                            "[CHAT-RAG] ✗ Skipping doc (score {} <= {}): {} - {}",
                                            result.score,
                                            score_threshold,
                                            result.title,
                                            result.heading
                                        );
                                    }
                                }
                                // Only use fallback (force-include low-scoring docs) when there's
                                // NO view context. With view context the user likely asked about
                                // their own data, so irrelevant docs just add noise.
                                if added_count == 0 && !results.is_empty() && !has_view_context {
                                    let fallback_count = results.len().min(2);
                                    eprintln!("[CHAT-RAG] No documents met the {} score threshold - including top {} results as fallback", score_threshold, fallback_count);
                                    for (i, result) in
                                        results.iter().take(fallback_count).enumerate()
                                    {
                                        doc_context.push_str(&format!(
                                            "\n{}. **{}** - {}\n{}\n",
                                            i + 1,
                                            result.title,
                                            result.heading,
                                            result.content.chars().take(400).collect::<String>()
                                        ));
                                        let source_url = result.url.clone().or_else(|| {
                                            if !result.file_path.trim().is_empty() {
                                                Some(format!("local://{}", result.file_path))
                                            } else {
                                                None
                                            }
                                        });
                                        if let Some(url) = source_url {
                                            doc_sources.push((
                                                url,
                                                result.title.clone(),
                                                result.heading.clone(),
                                                result.score,
                                            ));
                                        } else {
                                            eprintln!("[CHAT-RAG] Warning: Fallback document has no URL or file path");
                                        }
                                        added_count += 1;
                                    }
                                } else if added_count == 0 && has_view_context {
                                    eprintln!("[CHAT-RAG] No documents met threshold and view context present - skipping fallback docs");
                                }
                                if added_count > 0 {
                                    eprintln!(
                                        "[CHAT-RAG] Added {} documents to context from vault {}",
                                        added_count, vault_id_for_chat
                                    );
                                    context_parts.push(doc_context);
                                } else {
                                    eprintln!(
                                        "[CHAT-RAG] No documents met the 0.12 score threshold"
                                    );
                                }
                            } else {
                                eprintln!("[CHAT-RAG] Search returned no results");
                            }
                        }
                        Err(e) => {
                            eprintln!("[CHAT-RAG] Failed to execute multi-vault search: {}", e);
                        }
                    }
                } else {
                    eprintln!("[CHAT-RAG] VaultManager reference is None");
                }
            } else {
                eprintln!("[CHAT-RAG] Failed to lock VaultManager");
            }
        } else {
            eprintln!("[CHAT-RAG] Failed to generate embedding for query");
        }
    } else {
        eprintln!("[CHAT-RAG] No vaults enabled for chat - no RAG context will be included");
    }

    // Keep only the top 5 sources by score to avoid flooding the UI
    if doc_sources.len() > 1 {
        doc_sources.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(Ordering::Equal));
        doc_sources.truncate(5);
    }

    // Add view context (current page/view information) if provided
    if let Some(ref vc) = view_context {
        if !vc.trim().is_empty() {
            context_parts.push(format!("**Current View Context:**\n{}", vc.trim()));
        }
    }

    if !transcription.trim().is_empty() {
        context_parts.push(format!(
            "**Current Transcription:**\n{}",
            transcription.trim()
        ));
    }

    if !recommendations.is_empty() {
        let recs_text = recommendations
            .iter()
            .enumerate()
            .map(|(i, rec)| format!("{}. {}", i + 1, rec))
            .collect::<Vec<_>>()
            .join("\n");
        context_parts.push(format!("**AI Recommendations:**\n{}", recs_text));
    }

    let has_doc_context = context_parts
        .iter()
        .any(|p| p.starts_with("**Relevant Documentation:**"));

    let context = if context_parts.is_empty() {
        String::from("No context available yet. Start recording to capture conversation context.")
    } else {
        context_parts.join("\n\n")
    };

    // Build messages array
    let mut messages = vec![ChatMessage {
        role: "system".to_string(),
        content: system_prompt.to_string(),
    }];

    // Tailor the context instructions based on whether this is a view-context-aware
    // agent chat or a pure documentation chat.
    if has_view_context {
        // Agent chat panel: general assistant with awareness of the user's current view.
        // Documentation is supplementary, not primary.
        let mut ctx_instructions = format!(
            "**Context:**\n{}\n\n---\n\n\
            You are a helpful assistant embedded in the user's workspace. \
            Use the Current View Context above to answer questions about the user's data \
            (accounts, sessions, pipeline, etc.) directly and concisely. \
            DO NOT add a Sources section — the system will automatically append verified \
            source URLs only when documentation was used.",
            context,
        );
        if has_doc_context {
            ctx_instructions.push_str(
                "\n\nRelevant documentation was found and is included above. \
                Reference it when the user's question relates to product features or documentation topics. \
                If the question is about the user's own data (accounts, sessions, notes, etc.), \
                answer from the view context and do not cite documentation sources."
            );
        }
        messages.push(ChatMessage {
            role: "system".to_string(),
            content: ctx_instructions,
        });
    } else {
        // Pure documentation chat: strict doc-only answers.
        messages.push(ChatMessage {
            role: "system".to_string(),
            content: format!(
                "**Session Context:**\n{}\n\n---\n\n{}\n\nDO NOT add a Sources section - the system will automatically append verified source URLs.",
                context,
                if has_doc_context {
                    "Use this documentation context to answer the user's questions. ONLY answer based on what is explicitly stated in the documentation above. If the user asks about something not covered in the documentation, clearly state that you don't have information about that topic in the indexed documentation."
                } else {
                    "WARNING: No relevant documentation was found for this query. If the user asks about product features, connectors, or capabilities, inform them that you don't have documentation about that topic indexed. Do not make up or guess at information."
                }
            ),
        });
    }

    let history_start = conversation_history.len().saturating_sub(20);
    messages.extend(conversation_history[history_start..].iter().cloned());
    messages.push(ChatMessage {
        role: "user".to_string(),
        content: expanded_message.to_string(),
    });

    // Get the selected chat model
    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    eprintln!(
        "[DEBUG] Using chat model: {} ({})",
        chat_model.display_name(),
        model_id
    );

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.7,
        max_tokens: 1000,
        stream: true,
        response_format: None,
        reasoning_format: None,
    };

    eprintln!("[DEBUG] Sending streaming request to Groq Chat API via proxy");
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

    let status = response.status();
    eprintln!(
        "[DEBUG] Received streaming response with status: {}",
        status
    );

    if !status.is_success() {
        let error_text = response.text().await?;
        eprintln!("[ERROR] Groq API error: {}", error_text);
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let mut stream = response.bytes_stream();
    let mut full_response = String::new();
    let mut buffer = String::new();
    let mut was_truncated = false;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Stream error: {}", e))?;
        let chunk_str = String::from_utf8_lossy(&chunk);
        // Normalize \r\n to \n so SSE delimiter detection works regardless of line endings
        buffer.push_str(&chunk_str.replace("\r\n", "\n"));

        // Process complete lines (SSE format: "data: {...}\n\n")
        while let Some(line_end) = buffer.find("\n\n") {
            let line = buffer[..line_end].to_string();
            buffer = buffer[line_end + 2..].to_string();

            if line.starts_with("data: ") {
                let data = &line[6..];
                eprintln!("[DEBUG] Raw SSE data: {}", data);

                if data == "[DONE]" {
                    break;
                }

                if let Ok(stream_response) = serde_json::from_str::<OpenAIStreamResponse>(data) {
                    eprintln!("[DEBUG] Parsed stream response: {:?}", stream_response);
                    if let Some(choice) = stream_response.choices.first() {
                        eprintln!("[DEBUG] Delta content: {:?}", choice.delta.content);

                        // Check if response was truncated due to token limit
                        if let Some(finish_reason) = &choice.finish_reason {
                            if finish_reason == "length" {
                                eprintln!("[WARN] Response truncated due to max_tokens limit");
                                was_truncated = true;
                            }
                        }

                        if let Some(content) = &choice.delta.content {
                            full_response.push_str(content);
                            // Send chunk to frontend
                            on_chunk(content.clone())?;
                        }
                    }
                } else {
                    eprintln!("[WARN] Failed to parse stream response: {}", data);
                }
            }
        }
    }

    // Strip any hallucinated "Sources:" section that the LLM might have added
    // We only want to show sources that we verified came from the database
    if let Some(sources_idx) = full_response.find("\n**Sources:**") {
        eprintln!("[CHAT-RAG] WARNING: LLM attempted to add its own Sources section - removing it");
        full_response.truncate(sources_idx);
    }
    if let Some(sources_idx) = full_response.find("\n\n**Sources:**") {
        eprintln!("[CHAT-RAG] WARNING: LLM attempted to add its own Sources section - removing it");
        full_response.truncate(sources_idx);
    }

    // If response was truncated, append a note
    if was_truncated {
        let truncation_note =
            "\n\n*[Response reached length limit. Ask follow-up questions for more details.]*";
        full_response.push_str(truncation_note);
        on_chunk(truncation_note.to_string())?;
    }

    // Append source URLs ONLY if we actually retrieved documentation from the database
    // This ensures we only show verified sources, never hallucinated ones
    // Also validate that URLs are still reachable (not 404)
    if !doc_sources.is_empty() {
        // Validate URLs in parallel for speed
        let validation_futures: Vec<_> = doc_sources
            .into_iter()
            .map(|(url, title, heading, score)| {
                async move {
                    // Bound validation time so chat completion isn't blocked
                    let is_valid = match tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        validate_url(&url),
                    )
                    .await
                    {
                        Ok(result) => result,
                        Err(_) => {
                            eprintln!(
                                "[CHAT-RAG] URL validation timeout (keeping source): {}",
                                url
                            );
                            true
                        }
                    };
                    (url, title, heading, score, is_valid)
                }
            })
            .collect();

        let results = futures::future::join_all(validation_futures).await;
        let mut validated_sources: Vec<(String, String, String, f32)> = results
            .into_iter()
            .filter_map(|(url, title, heading, score, is_valid)| {
                if is_valid {
                    Some((url, title, heading, score))
                } else {
                    eprintln!("[CHAT-RAG] ✗ Removing source with invalid/404 URL: {}", url);
                    None
                }
            })
            .collect();
        if validated_sources.len() > 1 {
            validated_sources.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(Ordering::Equal));
        }
        validated_sources.truncate(5);

        if !validated_sources.is_empty() {
            // Format sources with readable titles: [Title - Heading](url)
            let sources = format!(
                "\n\n**Sources:**\n{}",
                validated_sources
                    .iter()
                    .map(|(url, title, heading, _score)| {
                        let display_name = if heading.is_empty() {
                            title.clone()
                        } else {
                            format!("{} › {}", title, heading)
                        };
                        format!("- [{}]({})", display_name, url)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            );
            eprintln!(
                "[CHAT-RAG] Appending {} verified sources from database",
                validated_sources.len()
            );
            for (i, (url, title, heading, score)) in validated_sources.iter().enumerate() {
                eprintln!(
                    "[CHAT-RAG] Verified Source {}: {} - {} ({}) score={:.4}",
                    i + 1,
                    title,
                    heading,
                    url,
                    score
                );
            }
            full_response.push_str(&sources);
            on_chunk(sources)?;
        } else {
            eprintln!("[CHAT-RAG] All sources failed URL validation");
        }
    } else {
        eprintln!("[CHAT-RAG] No sources to append - no documents were retrieved from database");
    }

    eprintln!("[CHAT-RAG] Streaming completed");
    eprintln!(
        "[DEBUG] Full response length: {} chars",
        full_response.len()
    );
    eprintln!("[DEBUG] Full response content:\n{}", full_response);
    Ok(full_response)
}

/// Generate streaming chat response with account context
/// This is focused on account-specific questions using account info and meeting transcriptions
pub async fn generate_account_chat_response<F>(
    message: &str,
    account_context: &str,
    transcriptions_context: &str,
    conversation_history: Vec<ChatMessage>,
    _account_id: &str,
    on_chunk: F,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>>
where
    F: Fn(String) -> Result<(), Box<dyn std::error::Error + Send + Sync>> + Send + Sync,
{
    eprintln!("[ACCOUNT-CHAT] Starting account chat response generation");

    // Expand acronyms in user message
    let expanded_message = crate::acronyms::expand_acronyms_in_text(message);
    if expanded_message != message {
        eprintln!(
            "[ACCOUNT-CHAT] Expanded message: {} -> {}",
            message, expanded_message
        );
    }

    // Build context with account information and transcriptions
    let mut context_parts = vec![];

    // Add account context (summary info, notes, etc.)
    if !account_context.trim().is_empty() {
        context_parts.push(format!("**Account Information:**\n{}", account_context));
    }

    // Add meeting transcriptions
    if !transcriptions_context.trim().is_empty() {
        context_parts.push(format!(
            "**Meeting Transcriptions:**\n{}",
            transcriptions_context
        ));
    }

    let context = if context_parts.is_empty() {
        String::from("No account context available.")
    } else {
        context_parts.join("\n\n")
    };

    // Account-specific system prompt focused on the account context
    let account_system_prompt = r#"You are an AI assistant helping with questions about a specific sales account/opportunity. You have access to:
1. Account information (name, domain, stage, industry, notes)
2. Meeting transcriptions from calls with this account

Your role is to:
- Answer questions about this account based on the provided context
- Reference specific details from meeting transcriptions when relevant
- Summarize discussions, identify key themes, and recall what was said
- Help understand the account's needs, concerns, and history
- Be concise but thorough in your responses

Important:
- Only answer based on the information provided in the context
- If something wasn't discussed or isn't in the context, say so
- Quote or paraphrase relevant parts of transcriptions when helpful
- Do not make up information not present in the context"#;

    // Build messages array
    let mut messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: account_system_prompt.to_string(),
        },
        ChatMessage {
            role: "system".to_string(),
            content: format!("**Context for this Account:**\n\n{}", context),
        },
    ];

    // Add conversation history (last 20 messages)
    let history_start = conversation_history.len().saturating_sub(20);
    messages.extend(conversation_history[history_start..].iter().cloned());
    messages.push(ChatMessage {
        role: "user".to_string(),
        content: expanded_message.to_string(),
    });

    // Get the selected chat model
    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    eprintln!("[ACCOUNT-CHAT] Using model: {}", model_id);

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.7,
        max_tokens: 1500,
        stream: true,
        response_format: None,
        reasoning_format: None,
    };

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None)
            .await
            .map_err(|e| format!("Failed to send request: {}", e))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await?;
        return Err(format!("API error {}: {}", status, error_text).into());
    }

    let mut stream = response.bytes_stream();
    let mut full_response = String::new();
    let mut buffer = String::new();
    let mut was_truncated = false;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Stream error: {}", e))?;
        let chunk_str = String::from_utf8_lossy(&chunk);
        buffer.push_str(&chunk_str.replace("\r\n", "\n"));

        while let Some(line_end) = buffer.find("\n\n") {
            let line = buffer[..line_end].to_string();
            buffer = buffer[line_end + 2..].to_string();

            if line.starts_with("data: ") {
                let data = &line[6..];
                if data == "[DONE]" {
                    break;
                }

                if let Ok(stream_response) = serde_json::from_str::<OpenAIStreamResponse>(data) {
                    if let Some(choice) = stream_response.choices.first() {
                        if let Some(finish_reason) = &choice.finish_reason {
                            if finish_reason == "length" {
                                was_truncated = true;
                            }
                        }
                        if let Some(content) = &choice.delta.content {
                            full_response.push_str(content);
                            on_chunk(content.clone())?;
                        }
                    }
                }
            }
        }
    }

    // Truncation note
    if was_truncated {
        let note =
            "\n\n*[Response reached length limit. Ask follow-up questions for more details.]*";
        full_response.push_str(note);
        on_chunk(note.to_string())?;
    }

    eprintln!(
        "[ACCOUNT-CHAT] Response completed, {} chars",
        full_response.len()
    );
    Ok(full_response)
}

/// Generate meeting notes from a transcript using AI
pub async fn generate_meeting_notes_from_transcript(
    transcript: &str,
) -> Result<String, Box<dyn Error + Send + Sync>> {
    eprintln!("[DEBUG] generate_meeting_notes_from_transcript called");
    eprintln!("[DEBUG] Transcript length: {} chars", transcript.len());

    let system_prompt = r#"You are an expert meeting notes assistant. Your task is to analyze meeting transcripts and generate comprehensive, well-structured meeting notes.

Your notes should include:
1. **Meeting Overview**: Brief summary of the meeting's purpose and key topics
2. **Key Discussion Points**: Main topics discussed with relevant details
3. **Action Items**: Specific tasks, commitments, and next steps identified
4. **Decisions Made**: Important decisions reached during the meeting
5. **Important Questions/Issues**: Key questions raised or issues discussed

Format your notes using clear markdown:
- Use ## for section headers
- Use **bold** for emphasis on important points
- Use bullet points (•) for lists
- Use numbered lists for sequential items or action items
- Keep it concise but comprehensive

Focus on capturing the essential information that would be valuable for someone reviewing the notes later."#;

    let user_prompt = format!(
        "Please generate comprehensive meeting notes from the following transcript:\n\n{}",
        transcript
    );

    let messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: user_prompt,
        },
    ];

    // Get the selected chat model
    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    eprintln!(
        "[DEBUG] Using chat model for meeting notes: {} ({})",
        chat_model.display_name(),
        model_id
    );

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.5,
        max_tokens: 2000,
        stream: false,
        response_format: None,
        reasoning_format: None,
    };

    eprintln!("[DEBUG] Sending request to Groq Chat API for meeting notes via proxy");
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

    let status = response.status();
    eprintln!("[DEBUG] Received response with status: {}", status);

    if !status.is_success() {
        let error_text = response.text().await?;
        eprintln!("[ERROR] Groq API error: {}", error_text);
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;
    eprintln!("[DEBUG] Response: {:?}", api_response);

    let notes = api_response
        .choices
        .first()
        .ok_or("No response from Groq")?
        .message
        .content
        .clone();

    eprintln!("[DEBUG] Generated notes length: {} chars", notes.len());
    Ok(notes)
}

/// Enhance existing session notes using the full transcript as source context.
pub async fn generate_enhanced_session_notes(
    current_notes: &str,
    transcript: &str,
    preserve_original: bool,
) -> Result<String, Box<dyn Error + Send + Sync>> {
    eprintln!("[DEBUG] generate_enhanced_session_notes called");
    eprintln!(
        "[DEBUG] current notes length: {} chars",
        current_notes.len()
    );
    eprintln!("[DEBUG] transcript length: {} chars", transcript.len());

    let system_prompt = r#"You are an elite meeting documentation assistant.

Your task is to transform existing meeting notes into polished, structured, high-signal notes using the transcript as source-of-truth context.

Requirements:
1. Keep and improve all valid content from the existing notes.
2. Add important missing details from the transcript.
3. Remove repetition and obvious filler.
4. Use concise, readable markdown.
5. Never invent facts not present in transcript or current notes.
6. Prefer concrete action items with owners when identifiable.

Output format:
- Start with: ## Meeting Overview
- Then sections for:
  - ## Key Discussion Points
  - ## Decisions
  - ## Action Items
  - ## Open Questions / Risks
- Use bullet points for most sections.
- Use numbered list for Action Items when there are multiple items.
- Keep wording clean and professional.

Return ONLY markdown for the enhanced notes body."#;

    let user_prompt = format!(
        "Current session notes:\n\n{}\n\nTranscript:\n\n{}\n\nGenerate enhanced notes now.",
        current_notes, transcript
    );

    let messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: user_prompt,
        },
    ];

    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    eprintln!(
        "[DEBUG] Using chat model for enhanced session notes: {} ({})",
        chat_model.display_name(),
        model_id
    );

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.35,
        max_tokens: 2600,
        stream: false,
        response_format: None,
        reasoning_format: None,
    };

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None)
            .await
            .map_err(|e| {
                eprintln!("[ERROR] Failed to send enhanced notes request: {}", e);
                format!("Failed to send request to proxy: {}", e)
            })?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await?;
        eprintln!("[ERROR] Enhanced notes API error: {}", error_text);
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;
    let mut enhanced_notes = api_response
        .choices
        .first()
        .ok_or("No response from Groq")?
        .message
        .content
        .trim()
        .to_string();

    if preserve_original {
        let original = current_notes.trim();
        if !original.is_empty() {
            enhanced_notes.push_str("\n\n---\n\n## Original Notes Snapshot\n\n");
            enhanced_notes
                .push_str("_Preserved automatically before enhancement for easy restore._\n\n");
            enhanced_notes.push_str(original);
            enhanced_notes.push_str("\n");
        }
    }

    eprintln!(
        "[DEBUG] Enhanced session notes generated ({} chars)",
        enhanced_notes.len()
    );

    Ok(enhanced_notes)
}

fn parse_prospect_enhancement_content(
    content: &str,
    prospects: &[ProspectEnhancementInput],
) -> Result<Vec<ProspectEnhancementSuggestion>, String> {
    for payload in extract_json_payloads(content) {
        let value: serde_json::Value = match serde_json::from_str(&payload) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let suggestions = if let Some(values) = value.as_array() {
            Some(values)
        } else {
            value
                .as_object()
                .and_then(|object| object.get("prospects"))
                .and_then(serde_json::Value::as_array)
        };
        let Some(suggestions) = suggestions else {
            continue;
        };

        let mut normalized = Vec::new();
        for suggestion in suggestions {
            let Some(object) = suggestion.as_object() else {
                continue;
            };
            let Some(id) = prospect_enhancement_text(object.get("id")) else {
                continue;
            };
            let Some(input) = prospects.iter().find(|prospect| prospect.id == id) else {
                continue;
            };

            let mut seen_attribute_keys = std::collections::HashSet::new();
            let attributes = object
                .get("attributes")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|candidate| {
                    let candidate = candidate.as_object()?;
                    let candidate_key = prospect_enhancement_text(candidate.get("key"))?;
                    let normalized_key = candidate_key.to_lowercase();
                    let input_attribute = input.attributes.iter().find(|attribute| {
                        attribute.key.trim().eq_ignore_ascii_case(&candidate_key)
                            && attribute
                                .value
                                .as_deref()
                                .unwrap_or_default()
                                .trim()
                                .is_empty()
                    })?;
                    if !seen_attribute_keys.insert(normalized_key) {
                        return None;
                    }

                    let value = prospect_enhancement_text(candidate.get("value"))?
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(1_000)
                        .collect::<String>();
                    if value.is_empty() {
                        return None;
                    }

                    Some(ProspectEnhancementAttributeSuggestion {
                        key: input_attribute.key.trim().to_string(),
                        value,
                        confidence: prospect_enhancement_confidence(candidate.get("confidence"))
                            .unwrap_or(0.0),
                    })
                })
                .collect();

            let domain = if input
                .domain
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty()
            {
                prospect_enhancement_text(object.get("domain"))
                    .map(|value| normalize_discovered_domain(&value))
                    .filter(|value| !value.is_empty() && value.contains('.'))
            } else {
                None
            };
            let industry = prospect_enhancement_text(object.get("industry"))
                .and_then(|value| canonical_prospect_industry(&value))
                .map(str::to_string);

            normalized.push(ProspectEnhancementSuggestion {
                id,
                domain,
                domain_confidence: prospect_enhancement_confidence(object.get("domain_confidence")),
                industry,
                industry_confidence: prospect_enhancement_confidence(
                    object.get("industry_confidence"),
                ),
                attributes,
            });
        }

        if suggestions.is_empty() || !normalized.is_empty() {
            return Ok(normalized);
        }
    }

    Err("Prospect enhancement response did not contain valid JSON".to_string())
}

/// Suggest missing prospect firmographics and workspace-defined attributes.
/// The caller is responsible for applying confidence thresholds and preserving
/// existing user-entered data.
pub async fn generate_prospect_enhancements(
    prospects: &[ProspectEnhancementInput],
) -> Result<Vec<ProspectEnhancementSuggestion>, Box<dyn Error + Send + Sync>> {
    if prospects.is_empty() {
        return Ok(Vec::new());
    }

    let system_prompt = format!(
        r#"You enrich B2B prospect records using reliable company knowledge and clues in company names, domains, industries, and existing attributes.

For every input record, return exactly one result with the same id.
- Industry MUST be exactly one of these values or null: {}.
- Never create, combine, or reword an industry label. Use null when no listed industry fits.
- If an existing industry is not exactly in the allowed list, use it as context and return the closest allowed value. Return null for an existing industry that is already canonical.
- Suggest a canonical company domain only when it is strongly associated with that exact company. Never invent a domain from the company name.
- Never propose a replacement for a non-empty domain; return null for that field.
- Each input includes an attributes array describing every firmographic or custom field eligible for enhancement.
- Suggest values only for attributes whose input value is null or blank. Never replace a non-empty attribute.
- Use the exact input attribute key. Omit attributes when you cannot provide a reliable value; do not guess or invent facts.
- Match the requested attribute type, but encode every attribute value as a JSON string: numbers contain only a number, percentages only the numeric percentage, booleans "true" or "false", dates ISO-8601, URLs canonical HTTPS URLs, and lists concise comma-separated values.
- Keep descriptions factual and under 300 characters. Keep all other text values concise.
- If an attribute value is ambiguous or unknown, omit that attribute instead of returning a null value.
- Confidence values must be between 0 and 1.
- Do not add commentary.

Return a JSON object with this shape:
{{"prospects":[{{"id":"input id","industry":"string or null","industry_confidence":0.0,"domain":"string or null","domain_confidence":0.0,"attributes":[{{"key":"exact input key","value":"suggested value","confidence":0.0}}]}}]}}"#,
        PROSPECT_INDUSTRIES.join(", ")
    );

    let input_json = serde_json::to_string(prospects)?;
    let messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt,
        },
        ChatMessage {
            role: "user".to_string(),
            content: format!("Enhance these prospect records:\n{}", input_json),
        },
    ];

    let request = OpenAIRequest {
        // Broader multi-field enrichment benefits from the stronger production
        // model, especially when matching dynamic workspace attribute types.
        model: GROQ_QUALITY_MODEL.to_string(),
        messages,
        temperature: 0.1,
        max_tokens: 8000,
        stream: false,
        // JSON object mode guarantees syntactically valid JSON without relying
        // on strict schema validation for dynamic workspace attributes.
        response_format: Some(serde_json::json!({ "type": "json_object" })),
        reasoning_format: Some("hidden".to_string()),
    };

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None)
            .await
            .map_err(|error| format!("Failed to send prospect enhancement request: {}", error))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await?;
        return Err(format!("Prospect enhancement API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;
    let content = api_response
        .choices
        .first()
        .ok_or("No prospect enhancement response")?
        .message
        .content
        .trim();

    parse_prospect_enhancement_content(content, prospects).map_err(Into::into)
}

/// Discover a short list of evidence-backed companies that match a user's ICP
/// prompt. OpenAI's hosted web-search tool performs the bounded research loop;
/// this function validates and normalizes its structured result before it ever
/// reaches the user's prospect list.
pub async fn discover_prospects<F>(
    prompt: &str,
    existing_names: &[String],
    existing_domains: &[String],
    mut on_progress: F,
) -> Result<Vec<ProspectDiscoveryCandidate>, Box<dyn Error + Send + Sync>>
where
    F: FnMut(ProspectDiscoveryProgress),
{
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err("A prospecting prompt is required".into());
    }

    let allowed_industries = PROSPECT_INDUSTRIES
        .iter()
        .map(|industry| serde_json::Value::String((*industry).to_string()))
        .chain(std::iter::once(serde_json::Value::Null))
        .collect::<Vec<_>>();
    let schema = serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "prospects": {
                "type": "array",
                "maxItems": 8,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "name": { "type": "string" },
                        "domain": { "type": "string" },
                        "industry": { "enum": allowed_industries },
                        "fit_score": { "type": "integer", "minimum": 0, "maximum": 100 },
                        "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
                        "reason": { "type": "string" },
                        "sources": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 3,
                            "items": {
                                "type": "object",
                                "additionalProperties": false,
                                "properties": {
                                    "title": { "type": "string" },
                                    "url": { "type": "string" }
                                },
                                "required": ["title", "url"]
                            }
                        }
                    },
                    "required": ["name", "domain", "industry", "fit_score", "confidence", "reason", "sources"]
                }
            }
        },
        "required": ["prospects"]
    });

    let input = serde_json::json!({
        "ideal_customer_prompt": prompt,
        "exclude_company_names": existing_names.iter().take(500).collect::<Vec<_>>(),
        "exclude_domains": existing_domains.iter().take(500).collect::<Vec<_>>(),
        "today": chrono::Utc::now().format("%Y-%m-%d").to_string()
    });
    let instructions = format!(
        r#"You are a precise B2B prospect researcher. Find up to 8 companies that strongly match the user's ideal-customer prompt.

Research process:
1. Break the prompt into no more than 3 focused web searches.
2. Verify each company and its canonical domain using current, reliable sources. Prefer the company website and high-quality independent sources.
3. Return fewer companies when the evidence is weak. Quality beats quantity.

Rules:
- Exclude every supplied existing company and domain.
- Do not include directories, news publications, consulting lists, subsidiaries that are not independently buyable accounts, or a company whose canonical domain cannot be verified.
- The reason must be one concise, evidence-based sentence explaining why the company matches the prompt.
- fit_score measures fit to the user's prompt, not company size or fame.
- confidence measures confidence that the company identity, domain, and stated fit are correct.
- Every candidate needs at least one directly relevant HTTPS source URL.
- Industry must be null or exactly one of: {}.
- Never pad the list to reach 8."#,
        PROSPECT_INDUSTRIES.join(", ")
    );
    let request = serde_json::json!({
        "model": "gpt-5.5",
        "instructions": instructions,
        "input": input.to_string(),
        "tools": [{
            "type": "web_search",
            "search_context_size": "medium"
        }],
        "include": ["web_search_call.action.sources"],
        "tool_choice": "required",
        "max_tool_calls": 4,
        "reasoning": { "effort": "low" },
        "text": {
            "format": {
                "type": "json_schema",
                "name": "prospect_discovery",
                "strict": true,
                "schema": schema
            }
        },
        "store": false,
        "stream": true
    });

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::OPENAI_RESPONSES, &request, None)
            .await
            .map_err(|error| format!("Failed to start prospect research: {}", error))?;
    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await?;
        return Err(format!("Prospect research API error {}: {}", status, error_text).into());
    }

    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    let mut response_value = None;
    let mut synthesis_started = false;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("Prospect research stream error: {}", error))?;
        buffer.push_str(&String::from_utf8_lossy(&chunk).replace("\r\n", "\n"));

        while let Some(frame_end) = buffer.find("\n\n") {
            let frame = buffer[..frame_end].to_string();
            buffer = buffer[frame_end + 2..].to_string();

            for line in frame.lines() {
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() || data == "[DONE]" {
                    continue;
                }

                let event: serde_json::Value = serde_json::from_str(data)
                    .map_err(|error| format!("Invalid prospect research event: {}", error))?;
                let event_type = event
                    .get("type")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let tool_call_id = event
                    .get("item_id")
                    .and_then(|value| value.as_str())
                    .map(str::to_string);

                match event_type {
                    "response.created" | "response.in_progress" => {
                        on_progress(ProspectDiscoveryProgress {
                            kind: "started".to_string(),
                            tool_call_id: None,
                            action: None,
                            query: None,
                            queries: Vec::new(),
                            url: None,
                            pattern: None,
                            domains: Vec::new(),
                        });
                    }
                    "response.web_search_call.in_progress" => {
                        on_progress(ProspectDiscoveryProgress {
                            kind: "search_started".to_string(),
                            tool_call_id,
                            action: None,
                            query: None,
                            queries: Vec::new(),
                            url: None,
                            pattern: None,
                            domains: Vec::new(),
                        });
                    }
                    "response.web_search_call.searching" => {
                        on_progress(ProspectDiscoveryProgress {
                            kind: "searching".to_string(),
                            tool_call_id,
                            action: None,
                            query: None,
                            queries: Vec::new(),
                            url: None,
                            pattern: None,
                            domains: Vec::new(),
                        });
                    }
                    "response.web_search_call.completed" => {
                        on_progress(ProspectDiscoveryProgress {
                            kind: "search_completed".to_string(),
                            tool_call_id,
                            action: None,
                            query: None,
                            queries: Vec::new(),
                            url: None,
                            pattern: None,
                            domains: Vec::new(),
                        });
                    }
                    "response.output_item.added" | "response.output_item.done"
                        if event
                            .get("item")
                            .and_then(|item| item.get("type"))
                            .and_then(|value| value.as_str())
                            == Some("web_search_call") =>
                    {
                        let item = &event["item"];
                        let action = item.get("action");
                        let action_type = action
                            .and_then(|action| action.get("type"))
                            .and_then(|value| value.as_str())
                            .filter(|value| {
                                matches!(*value, "search" | "open_page" | "find_in_page")
                            })
                            .map(str::to_string);
                        let query = item
                            .get("action")
                            .and_then(|action| action.get("query"))
                            .and_then(|value| value.as_str())
                            .map(str::to_string);
                        let queries = action
                            .and_then(|action| action.get("queries"))
                            .and_then(|value| value.as_array())
                            .into_iter()
                            .flatten()
                            .filter_map(|value| value.as_str())
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .map(str::to_string)
                            .collect::<Vec<_>>();
                        let url = action
                            .and_then(|action| action.get("url"))
                            .and_then(|value| value.as_str())
                            .map(str::to_string);
                        let pattern = action
                            .and_then(|action| action.get("pattern"))
                            .and_then(|value| value.as_str())
                            .map(str::to_string);
                        let domains = item
                            .get("action")
                            .and_then(|action| action.get("sources"))
                            .and_then(|value| value.as_array())
                            .into_iter()
                            .flatten()
                            .filter_map(|source| source.get("url"))
                            .filter_map(|value| value.as_str())
                            .filter_map(|value| url::Url::parse(value).ok())
                            .filter_map(|value| value.host_str().map(str::to_string))
                            .fold(Vec::new(), |mut domains, domain| {
                                let domain = domain.trim_start_matches("www.").to_string();
                                if !domains.contains(&domain) {
                                    domains.push(domain);
                                }
                                domains
                            });
                        on_progress(ProspectDiscoveryProgress {
                            kind: if event_type == "response.output_item.done" {
                                "search_completed"
                            } else {
                                "searching"
                            }
                            .to_string(),
                            tool_call_id: item
                                .get("id")
                                .and_then(|value| value.as_str())
                                .map(str::to_string)
                                .or(tool_call_id),
                            action: action_type,
                            query,
                            queries,
                            url,
                            pattern,
                            domains,
                        });
                    }
                    "response.output_text.delta" if !synthesis_started => {
                        synthesis_started = true;
                        on_progress(ProspectDiscoveryProgress {
                            kind: "synthesizing".to_string(),
                            tool_call_id: None,
                            action: None,
                            query: None,
                            queries: Vec::new(),
                            url: None,
                            pattern: None,
                            domains: Vec::new(),
                        });
                    }
                    "response.completed" => {
                        response_value = event.get("response").cloned();
                    }
                    "response.failed" | "error" => {
                        let message = event
                            .pointer("/response/error/message")
                            .or_else(|| event.pointer("/error/message"))
                            .or_else(|| event.get("message"))
                            .and_then(|value| value.as_str())
                            .unwrap_or("Prospect research failed");
                        return Err(message.to_string().into());
                    }
                    _ => {}
                }
            }
        }
    }

    let response_value = response_value.ok_or("Prospect research ended without a response")?;
    let researched_urls = response_value
        .get("output")
        .and_then(|value| value.as_array())
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(|value| value.as_str()) == Some("web_search_call"))
        .filter_map(|item| item.get("action"))
        .filter_map(|action| action.get("sources").and_then(|value| value.as_array()))
        .flatten()
        .filter_map(|source| source.get("url").and_then(|value| value.as_str()))
        .map(normalize_research_source_url)
        .collect::<std::collections::HashSet<_>>();
    let output_text = response_value
        .get("output")
        .and_then(|value| value.as_array())
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(|value| value.as_str()) == Some("message"))
        .filter_map(|item| item.get("content").and_then(|value| value.as_array()))
        .flatten()
        .find_map(|content| {
            if content.get("type").and_then(|value| value.as_str()) == Some("output_text") {
                content.get("text").and_then(|value| value.as_str())
            } else {
                None
            }
        })
        .ok_or("Prospect research returned no structured output")?;
    let envelope: ProspectDiscoveryEnvelope = serde_json::from_str(output_text)
        .map_err(|error| format!("Prospect research returned invalid JSON: {}", error))?;

    let excluded_names = existing_names
        .iter()
        .map(|value| value.trim().to_lowercase())
        .collect::<std::collections::HashSet<_>>();
    let excluded_domains = existing_domains
        .iter()
        .map(|value| normalize_discovered_domain(value))
        .collect::<std::collections::HashSet<_>>();
    let mut seen_names = excluded_names;
    let mut seen_domains = excluded_domains;
    let mut candidates = Vec::new();

    for mut candidate in envelope.prospects {
        candidate.name = candidate.name.trim().to_string();
        candidate.domain = normalize_discovered_domain(&candidate.domain);
        candidate.reason = candidate.reason.trim().to_string();
        candidate.industry = candidate
            .industry
            .take()
            .and_then(|value| canonical_prospect_industry(&value))
            .map(str::to_string);
        candidate.confidence = candidate.confidence.clamp(0.0, 1.0);
        candidate.fit_score = candidate.fit_score.min(100);
        candidate.sources = candidate
            .sources
            .into_iter()
            .filter_map(|mut source| {
                source.title = source.title.trim().to_string();
                source.url = source.url.trim().to_string();
                if source.url.starts_with("https://")
                    && (researched_urls.is_empty()
                        || researched_urls.contains(&normalize_research_source_url(&source.url)))
                {
                    if source.title.is_empty() {
                        source.title = "Source".to_string();
                    }
                    Some(source)
                } else {
                    None
                }
            })
            .take(3)
            .collect();

        let name_key = candidate.name.to_lowercase();
        if candidate.name.is_empty()
            || candidate.reason.is_empty()
            || candidate.sources.is_empty()
            || candidate.confidence < 0.7
            || !is_valid_discovered_domain(&candidate.domain)
            || seen_names.contains(&name_key)
            || seen_domains.contains(&candidate.domain)
        {
            continue;
        }
        seen_names.insert(name_key);
        seen_domains.insert(candidate.domain.clone());
        candidates.push(candidate);
        if candidates.len() == 8 {
            break;
        }
    }

    Ok(candidates)
}

fn normalize_research_source_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

fn normalize_discovered_domain(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_string()
}

fn is_valid_discovered_domain(value: &str) -> bool {
    let labels = value.split('.').collect::<Vec<_>>();
    labels.len() >= 2
        && labels.iter().all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        })
        && labels.last().is_some_and(|label| {
            label.len() >= 2 && label.chars().all(|ch| ch.is_ascii_alphabetic())
        })
}

fn extract_json_payloads(content: &str) -> Vec<String> {
    let trimmed = content.trim();
    let mut payloads = Vec::new();

    for (start, start_ch) in trimmed.char_indices() {
        if start_ch != '{' && start_ch != '[' {
            continue;
        }

        let mut expected_closers = vec![if start_ch == '{' { '}' } else { ']' }];
        let mut in_string = false;
        let mut escaped = false;

        for (offset, ch) in trimmed[start..].char_indices().skip(1) {
            let idx = start + offset;

            if in_string {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_string = false;
                }
                continue;
            }

            match ch {
                '"' => in_string = true,
                '{' => expected_closers.push('}'),
                '[' => expected_closers.push(']'),
                '}' | ']' => {
                    if expected_closers.pop() != Some(ch) {
                        break;
                    }
                    if expected_closers.is_empty() {
                        payloads.push(trimmed[start..=idx].to_string());
                        break;
                    }
                }
                _ => {}
            }
        }
    }

    payloads
}

fn parse_session_task_suggestions_content(
    content: &str,
) -> Result<Vec<SessionTaskSuggestion>, String> {
    let payloads = extract_json_payloads(content);
    if payloads.is_empty() {
        let snippet = content.chars().take(500).collect::<String>();
        eprintln!(
            "[WARN] Task suggestions response contained no JSON payload: {}",
            snippet
        );
        return Ok(Vec::new());
    }

    let mut errors = Vec::new();
    for payload in payloads {
        match serde_json::from_str::<serde_json::Value>(&payload) {
            Ok(value) => match parse_session_task_suggestions_value(&value) {
                Ok(tasks) => return Ok(tasks),
                Err(error) => errors.push(error),
            },
            Err(error) => errors.push(format!("invalid JSON candidate: {}", error)),
        }
    }

    Err(format!(
        "Failed to parse task suggestions JSON: {}",
        errors.join("; ")
    ))
}

fn parse_session_task_suggestions_value(
    value: &serde_json::Value,
) -> Result<Vec<SessionTaskSuggestion>, String> {
    if value.is_array() {
        return serde_json::from_value::<Vec<SessionTaskSuggestion>>(value.clone())
            .map_err(|error| error.to_string());
    }

    let object = value
        .as_object()
        .ok_or_else(|| "task suggestions JSON was not an object or array".to_string())?;

    for key in ["tasks", "task_suggestions", "suggestions", "action_items"] {
        if let Some(tasks_value) = object.get(key) {
            if tasks_value.is_null() {
                return Ok(Vec::new());
            }
            return serde_json::from_value::<Vec<SessionTaskSuggestion>>(tasks_value.clone())
                .map_err(|error| error.to_string());
        }
    }

    Err("task suggestions JSON did not contain a tasks array".to_string())
}

fn task_identity_key(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn task_assignment_context(
    org_users: &[TaskSuggestionOrgUser],
    account_assignee_emails: Option<&[String]>,
    transcript_speakers: &[String],
    current_user_email: Option<&str>,
) -> (String, String) {
    let mut candidates: Vec<(String, String)> = Vec::new();
    let requested_emails = account_assignee_emails.map(|emails| {
        emails
            .iter()
            .map(|email| email.trim().to_lowercase())
            .filter(|email| !email.is_empty())
            .collect::<Vec<_>>()
    });

    for user in org_users {
        let email = user.email.trim();
        if email.is_empty()
            || requested_emails.as_ref().is_some_and(|emails| {
                !emails
                    .iter()
                    .any(|candidate| candidate == &email.to_lowercase())
            })
        {
            continue;
        }
        let display_name = user
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(email);
        candidates.push((email.to_string(), display_name.to_string()));
    }

    if let Some(requested_emails) = &requested_emails {
        for requested_email in requested_emails {
            if candidates
                .iter()
                .any(|(email, _)| email.eq_ignore_ascii_case(requested_email))
            {
                continue;
            }
            candidates.push((requested_email.clone(), requested_email.clone()));
        }
    } else if let Some(current_user_email) = current_user_email
        .map(str::trim)
        .filter(|email| !email.is_empty())
    {
        if !candidates
            .iter()
            .any(|(email, _)| email.eq_ignore_ascii_case(current_user_email))
        {
            candidates.push((
                current_user_email.to_string(),
                current_user_email.to_string(),
            ));
        }
    }

    let candidate_directory = if candidates.is_empty() {
        match account_assignee_emails {
            Some(_) => "The linked account has no task assignees.".to_string(),
            None => "No assignment candidates were provided.".to_string(),
        }
    } else {
        candidates
            .iter()
            .map(|(email, name)| format!("- {} <{}>", name, email))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let current_user_key = current_user_email.map(task_identity_key);
    let mut verified_matches = Vec::new();
    for speaker in transcript_speakers {
        let speaker = speaker.trim();
        if speaker.is_empty() {
            continue;
        }
        let speaker_key = task_identity_key(speaker);
        let mut matches = candidates
            .iter()
            .filter(|(email, name)| {
                let email_key = task_identity_key(email);
                let email_local_key =
                    task_identity_key(email.split('@').next().unwrap_or_default());
                let name_key = task_identity_key(name);
                speaker_key == email_key
                    || speaker_key == email_local_key
                    || speaker_key == name_key
                    || (speaker_key == "you"
                        && current_user_key
                            .as_ref()
                            .is_some_and(|current| current == &email_key))
            })
            .map(|(email, _)| email.clone())
            .collect::<Vec<_>>();
        matches.sort();
        matches.dedup();
        if matches.len() == 1 {
            verified_matches.push(format!("- {} -> {}", speaker, matches[0]));
        }
    }

    let verified_speaker_matches = if verified_matches.is_empty() {
        "No unambiguous transcript-speaker matches were found.".to_string()
    } else {
        verified_matches.join("\n")
    };

    (candidate_directory, verified_speaker_matches)
}

pub async fn generate_session_task_suggestions(
    transcript: &str,
    current_notes: &str,
    account_name: Option<&str>,
    org_users: &[TaskSuggestionOrgUser],
    account_assignee_emails: Option<&[String]>,
    transcript_speakers: &[String],
    current_user_email: Option<&str>,
    today_iso: &str,
) -> Result<Vec<SessionTaskSuggestion>, Box<dyn Error + Send + Sync>> {
    eprintln!("[DEBUG] generate_session_task_suggestions called");
    eprintln!("[DEBUG] transcript length: {} chars", transcript.len());
    eprintln!("[DEBUG] notes length: {} chars", current_notes.len());

    let (assignment_candidates, verified_speaker_matches) = task_assignment_context(
        org_users,
        account_assignee_emails,
        transcript_speakers,
        current_user_email,
    );

    let system_prompt = r#"You extract concrete follow-up tasks from sales or business conversation transcripts.

Return ONLY valid JSON with this exact shape:
{"tasks":[{"title":"...","details":"...","due_date":null,"assignee_emails":[],"evidence":"...","confidence":0.0}]}

Rules:
- Extract only explicit commitments, next steps, decisions requiring action, or clear follow-ups.
- Do not invent tasks, owners, dates, or account context.
- Use concise imperative titles, ideally under 80 characters.
- Put useful transcript context in details, including customer/account context when relevant.
- due_date must be YYYY-MM-DD only when the transcript states an exact date or an unambiguous relative date that can be resolved from the provided current date; otherwise null.
- assignee_emails may contain ONLY emails from the provided assignment candidates.
- Use a verified transcript-speaker match when that speaker explicitly commits to or owns the task.
- A person speaking is not enough by itself; assign them only when their words establish ownership.
- If the owner is the speaker labeled "You", use the verified current-user match when provided.
- If the owner is external, unknown, or ambiguous, leave assignee_emails empty.
- Keep confidence between 0 and 1.
- Return at most 8 tasks."#;

    let user_prompt = format!(
        "Current date: {}\nAccount linked to session: {}\nCurrent user email: {}\nAssignment candidates:\n{}\n\nVerified transcript speaker matches:\n{}\n\nCurrent notes:\n{}\n\nTranscript:\n{}\n\nExtract task suggestions now.",
        today_iso,
        account_name.unwrap_or("No linked account"),
        current_user_email.unwrap_or("unknown"),
        assignment_candidates,
        verified_speaker_matches,
        current_notes,
        transcript,
    );

    let messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: user_prompt,
        },
    ];

    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    eprintln!(
        "[DEBUG] Using chat model for task suggestions: {} ({})",
        chat_model.display_name(),
        model_id
    );

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.15,
        max_tokens: 1800,
        stream: false,
        response_format: None,
        reasoning_format: None,
    };

    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None)
            .await
            .map_err(|e| {
                eprintln!("[ERROR] Failed to send task suggestions request: {}", e);
                format!("Failed to send request to proxy: {}", e)
            })?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await?;
        eprintln!("[ERROR] Task suggestions API error: {}", error_text);
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;
    let content = api_response
        .choices
        .first()
        .ok_or("No response from Groq")?
        .message
        .content
        .trim()
        .to_string();

    parse_session_task_suggestions_content(&content).map_err(|e| e.into())
}

/// Generate a short, descriptive title for a chat conversation using AI
pub async fn generate_chat_title(
    user_message: &str,
    assistant_response: &str,
) -> Result<String, Box<dyn Error + Send + Sync>> {
    eprintln!("[DEBUG] generate_chat_title called");
    eprintln!("[DEBUG] User message length: {} chars", user_message.len());
    eprintln!(
        "[DEBUG] Assistant response length: {} chars",
        assistant_response.len()
    );

    let system_prompt = r#"You are a title generator. Your task is to create a very short, descriptive title for a conversation based on the user's question and the assistant's response.

Rules:
- The title should be 3-6 words maximum
- It should capture the main topic or intent of the conversation
- Do NOT use quotes around the title
- Do NOT include punctuation at the end
- Be specific rather than generic (e.g., "API Rate Limits" not "Technical Question")
- Output ONLY the title, nothing else"#;

    // Truncate content to avoid huge prompts
    let truncated_user = truncate_with_ellipsis(user_message, 500);

    let truncated_response = truncate_with_ellipsis(assistant_response, 1000);

    let user_prompt = format!(
        "Generate a short title for this conversation:\n\nUser: {}\n\nAssistant: {}",
        truncated_user, truncated_response
    );

    let messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: user_prompt,
        },
    ];

    // Use the speed model for quick title generation
    let model_id = ChatModel::Speed.model_id();
    eprintln!(
        "[DEBUG] Using chat model for title generation: {}",
        model_id
    );

    let request = OpenAIRequest {
        model: model_id.to_string(),
        messages,
        temperature: 0.3,
        max_tokens: 30,
        stream: false,
        response_format: None,
        reasoning_format: None,
    };

    eprintln!("[DEBUG] Sending request to Groq Chat API for title generation via proxy");
    let response =
        crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None)
            .await
            .map_err(|e| {
                eprintln!("[ERROR] Failed to send request to proxy: {}", e);
                format!("Failed to send request to proxy: {}", e)
            })?;

    let status = response.status();
    eprintln!("[DEBUG] Received response with status: {}", status);

    if !status.is_success() {
        let error_text = response.text().await?;
        eprintln!("[ERROR] Groq API error: {}", error_text);
        return Err(format!("Groq API error {}: {}", status, error_text).into());
    }

    let api_response: OpenAIResponse = response.json().await?;

    let title = api_response
        .choices
        .first()
        .ok_or("No response from Groq")?
        .message
        .content
        .trim()
        .to_string();

    eprintln!("[DEBUG] Generated title: {}", title);
    Ok(title)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_model_choices_use_current_groq_production_models() {
        assert_eq!(ChatModel::Speed.model_id(), "openai/gpt-oss-20b");
        assert_eq!(ChatModel::Quality.model_id(), "openai/gpt-oss-120b");
        assert_eq!(
            serde_json::from_str::<ChatModel>(r#""GptOss20B""#).unwrap(),
            ChatModel::Speed
        );
        assert_eq!(
            serde_json::from_str::<ChatModel>(r#""GptOss120B""#).unwrap(),
            ChatModel::Quality
        );
    }

    #[test]
    fn prospect_industries_are_canonicalized_and_unknown_values_are_rejected() {
        assert_eq!(
            canonical_prospect_industry("Media"),
            Some("Media & Publishing")
        );
        assert_eq!(
            canonical_prospect_industry("Media and News"),
            Some("Media & Publishing")
        );
        assert_eq!(canonical_prospect_industry("SaaS"), Some("Software"));
        assert_eq!(canonical_prospect_industry("made up vertical"), None);
    }

    #[test]
    fn prospect_enhancements_accept_typed_model_values_without_rejecting_the_batch() {
        let prospects = vec![ProspectEnhancementInput {
            id: "42".to_string(),
            name: "Example Company".to_string(),
            domain: None,
            industry: None,
            attributes: vec![
                ProspectEnhancementAttributeInput {
                    key: "Founded year".to_string(),
                    attribute_type: "number".to_string(),
                    value: None,
                },
                ProspectEnhancementAttributeInput {
                    key: "Is public".to_string(),
                    attribute_type: "boolean".to_string(),
                    value: None,
                },
                ProspectEnhancementAttributeInput {
                    key: "Markets".to_string(),
                    attribute_type: "list".to_string(),
                    value: None,
                },
            ],
        }];
        let content = r#"{
            "prospects": [{
                "id": 42,
                "industry": "SaaS",
                "industry_confidence": "92%",
                "domain": "https://www.example.com/about",
                "domain_confidence": "0.96",
                "attributes": [
                    {"key": "Founded year", "value": 1998, "confidence": "0.91"},
                    {"key": "Is public", "value": false, "confidence": 0.8},
                    {"key": "Markets", "value": ["US", "Canada"], "confidence": 2},
                    {"key": "Unknown", "value": null, "confidence": null}
                ]
            }]
        }"#;

        let suggestions = parse_prospect_enhancement_content(content, &prospects)
            .expect("typed values should be normalized");

        assert_eq!(suggestions.len(), 1);
        let suggestion = &suggestions[0];
        assert_eq!(suggestion.id, "42");
        assert_eq!(suggestion.industry.as_deref(), Some("Software"));
        assert_eq!(suggestion.industry_confidence, Some(0.92));
        assert_eq!(suggestion.domain.as_deref(), Some("example.com"));
        assert_eq!(suggestion.domain_confidence, Some(0.96));
        assert_eq!(suggestion.attributes.len(), 3);
        assert_eq!(suggestion.attributes[0].value, "1998");
        assert_eq!(suggestion.attributes[1].value, "false");
        assert_eq!(suggestion.attributes[2].value, "US, Canada");
        assert_eq!(suggestion.attributes[2].confidence, 1.0);
    }

    #[test]
    fn discovered_domains_are_normalized_and_validated() {
        assert_eq!(
            normalize_discovered_domain("https://www.Example.com/about?ref=1"),
            "example.com"
        );
        assert!(is_valid_discovered_domain("example.com"));
        assert!(is_valid_discovered_domain("research.example.co.uk"));
        assert!(!is_valid_discovered_domain("not a domain"));
        assert!(!is_valid_discovered_domain("-example.com"));
        assert!(!is_valid_discovered_domain("example.c"));
    }

    #[test]
    fn extracts_balanced_json_object_from_fenced_response() {
        let content = r#"```json
{"tasks":[{"title":"Send recap","details":"Follow up with customer","due_date":null,"assignee_emails":[],"evidence":"We should send a recap","confidence":0.82}]}
```"#;

        let payload = extract_json_payloads(content)
            .into_iter()
            .next()
            .expect("should extract JSON payload");
        assert!(payload.starts_with('{'));
        assert!(payload.ends_with('}'));
        assert!(payload.contains("\"tasks\""));
    }

    #[test]
    fn parses_task_suggestions_envelope() {
        let content = r#"{"tasks":[{"title":"Send recap","details":"Follow up with customer","due_date":null,"assignee_emails":["a@example.com"],"evidence":"I'll send a recap","confidence":0.82}]}"#;

        let tasks =
            parse_session_task_suggestions_content(content).expect("should parse task suggestions");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].title, "Send recap");
        assert_eq!(tasks[0].assignee_emails, vec!["a@example.com"]);
    }

    #[test]
    fn parses_bare_task_suggestions_array() {
        let content = r#"[{"title":"Book follow-up","details":"Schedule next call","due_date":"2026-07-01","assignee_emails":[],"evidence":"Let's meet July 1","confidence":0.9}]"#;

        let tasks =
            parse_session_task_suggestions_content(content).expect("should parse bare array");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].title, "Book follow-up");
        assert_eq!(tasks[0].due_date.as_deref(), Some("2026-07-01"));
    }

    #[test]
    fn no_json_task_suggestion_response_is_empty() {
        let tasks = parse_session_task_suggestions_content("No clear follow-up tasks were found.")
            .expect("plain no-task response should be non-fatal");
        assert!(tasks.is_empty());
    }

    #[test]
    fn task_assignment_context_matches_gong_speaker_to_account_assignee() {
        let users = vec![
            TaskSuggestionOrgUser {
                email: "alex@example.com".to_string(),
                name: Some("Alex Smith".to_string()),
            },
            TaskSuggestionOrgUser {
                email: "other@example.com".to_string(),
                name: Some("Other User".to_string()),
            },
        ];
        let account_assignees = vec!["alex@example.com".to_string()];
        let speakers = vec!["Alex Smith".to_string(), "Customer Person".to_string()];

        let (candidates, matches) = task_assignment_context(
            &users,
            Some(&account_assignees),
            &speakers,
            Some("alex@example.com"),
        );

        assert!(candidates.contains("Alex Smith <alex@example.com>"));
        assert!(!candidates.contains("other@example.com"));
        assert!(matches.contains("Alex Smith -> alex@example.com"));
        assert!(!matches.contains("Customer Person ->"));
    }

    #[test]
    fn task_assignment_context_does_not_guess_ambiguous_speaker_names() {
        let users = vec![
            TaskSuggestionOrgUser {
                email: "alex.one@example.com".to_string(),
                name: Some("Alex Smith".to_string()),
            },
            TaskSuggestionOrgUser {
                email: "alex.two@example.com".to_string(),
                name: Some("Alex Smith".to_string()),
            },
        ];
        let account_assignees = vec![
            "alex.one@example.com".to_string(),
            "alex.two@example.com".to_string(),
        ];

        let (_, matches) = task_assignment_context(
            &users,
            Some(&account_assignees),
            &["Alex Smith".to_string()],
            None,
        );

        assert_eq!(
            matches,
            "No unambiguous transcript-speaker matches were found."
        );
    }
}
