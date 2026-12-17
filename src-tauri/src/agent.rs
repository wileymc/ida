use regex::Regex;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::time::{timeout, Duration};

use crate::chat::{get_chat_model, ChatMessage};
use crate::sessions::SessionDB;

/// Sanitize LLM-generated JSON arguments:
/// - Convert string "null" values to actual JSON null
/// - Remove keys whose values are the string "null"
/// This handles cases where the model outputs `"note_id": "null"` instead of omitting the field.
fn sanitize_tool_arguments(raw: &str) -> String {
    if let Ok(serde_json::Value::Object(mut map)) = serde_json::from_str::<serde_json::Value>(raw) {
        let keys_to_fix: Vec<String> = map
            .iter()
            .filter_map(|(k, v)| {
                if let serde_json::Value::String(s) = v {
                    if s.eq_ignore_ascii_case("null") {
                        return Some(k.clone());
                    }
                }
                None
            })
            .collect();
        for key in keys_to_fix {
            map.remove(&key);
        }
        serde_json::to_string(&map).unwrap_or_else(|_| raw.to_string())
    } else {
        raw.to_string()
    }
}

// ============================================================================
// Tool Definitions (OpenAI function-calling format)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolFunction {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tool {
    #[serde(rename = "type")]
    pub tool_type: String,
    pub function: ToolFunction,
}

/// Build the list of tools available to the agent
pub fn get_agent_tools() -> Vec<Tool> {
    let mut tools = vec![
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "search_docs".to_string(),
                description: "Search indexed documentation and knowledge bases using semantic search. Returns titles, headings, snippets, and source URLs when available. Use this only when the user asks about docs, documentation, knowledge-base content, source URLs, citations from indexed docs, product features, or processes. Do not use this for account notes, session notes, transcripts, account data, or when the word \"source\" means an input/source node in a diagram.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "The search query to find relevant documentation"
                        }
                    },
                    "required": ["query"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "create_talk_track".to_string(),
                description: "Create a NEW talk track document with a title and markdown content. NEVER call this if the Current View Context shows the user is already editing a talk track — use update_talk_track instead. Before calling this, ALWAYS call list_talk_tracks first to check if a talk track on the same topic already exists. If one exists, use update_talk_track instead. Only use create_talk_track when there is no active talk track AND no existing talk track covers the topic.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "title": {
                            "type": "string",
                            "description": "The title for the talk track"
                        },
                        "content": {
                            "type": "string",
                            "description": "The full markdown content. Use ## and ### headings to organize sections, bullet points (- ) for lists, numbered lists (1. ) for steps, **bold** for emphasis, and [text](url) for links. Write comprehensive, well-structured content."
                        }
                    },
                    "required": ["title", "content"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "list_talk_tracks".to_string(),
                description: "List all existing talk tracks with their IDs and titles. ALWAYS call this first when the user mentions a talk track by name or topic, or asks to update/modify/add to a talk track. You need the ID from this list to read or update a talk track.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {},
                    "required": []
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "get_talk_track".to_string(),
                description: "Get the full content of an existing talk track by its ID. Returns the title and current content. Use this before updating a talk track to understand what's already there.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "talk_track_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the talk track to retrieve"
                        }
                    },
                    "required": ["talk_track_id"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "update_talk_track".to_string(),
                description: "Update an existing talk track's content and/or title. Replaces the entire content with the new markdown provided. IMPORTANT: Always read the existing talk track first with get_talk_track, then include all existing content you want to keep plus your additions. The content you provide will REPLACE the entire document.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "talk_track_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the talk track to update"
                        },
                        "title": {
                            "type": "string",
                            "description": "New title for the talk track. Omit to keep the existing title."
                        },
                        "content": {
                            "type": "string",
                            "description": "The full updated markdown content. This REPLACES all existing content, so include everything. Use ## and ### headings, bullet points (- ), numbered lists (1. ), **bold**, and [text](url) links. Preserve the document's existing structure and formatting quality."
                        }
                    },
                    "required": ["talk_track_id", "content"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "search_account_transcripts".to_string(),
                description: "Read or search transcripts across ALL meetings linked to an account, including older calls absent from the current view. Use the account_id from context; no session IDs are needed. Omit query for broad summaries/comparisons of calls. For targeted searches, query is a case-insensitive phrase (max 200 characters), not a natural-language question. Returns attributed passages, coverage counts and next_offset. Follow next_offset with the same query to read remaining passages; state partial coverage if not all pages are read.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "account_id": {"oneOf": [{"type": "integer"}, {"type": "string"}]},
                        "query": {"type": "string", "description": "Optional phrase to find across complete transcripts. Omit to read all calls."},
                        "offset": {"type": "integer", "minimum": 0, "description": "Passage offset from next_offset; defaults to 0."}
                    },
                    "required": ["account_id"]
                }),
            },
        },
        // ── Session & Note tools ──
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "get_session_data".to_string(),
                description: "Get full data for a session including its transcriptions, chat messages, and AI recommendations. Use this when the user asks about what was discussed in a meeting, wants a transcript summary, or references a specific session.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "session_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the session to retrieve data for"
                        }
                    },
                    "required": ["session_id"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "get_session_note".to_string(),
                description: "Get the note for a specific session. Session notes contain user-written or AI-generated meeting notes. Returns the note content as text.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "session_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the session whose note to retrieve"
                        }
                    },
                    "required": ["session_id"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "update_session_note".to_string(),
                description: "Update or create the note for a session. The content is markdown that will be converted and saved. IMPORTANT: Read the existing note first with get_session_note if you want to preserve existing content — the content you provide REPLACES the entire note.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "session_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the session to save the note for"
                        },
                        "title": {
                            "type": "string",
                            "description": "Optional title for the note"
                        },
                        "content": {
                            "type": "string",
                            "description": "The full markdown content for the note. Replaces existing content entirely."
                        },
                        "note_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of an existing note to update. Omit to create a new note."
                        }
                    },
                    "required": ["session_id", "content"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "get_account_notes".to_string(),
                description: "Get all notes for a specific account. Account notes are standalone notes attached to an account (separate from session notes). Use this before answering requests that ask to use, summarize, diagram, chart, or reference account notes. Returns note IDs, titles, and content.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "account_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the account whose notes to retrieve"
                        }
                    },
                    "required": ["account_id"]
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "update_account_note".to_string(),
                description: "Update or create a note for an account. IMPORTANT: Read existing notes first with get_account_notes to preserve content — the content you provide REPLACES the entire note.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "account_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of the account"
                        },
                        "title": {
                            "type": "string",
                            "description": "Optional title for the note"
                        },
                        "content": {
                            "type": "string",
                            "description": "The full markdown content for the note. Replaces existing content entirely."
                        },
                        "note_id": {
                            "oneOf": [
                                { "type": "integer" },
                                { "type": "string" }
                            ],
                            "description": "The ID of an existing note to update. Omit to create a new note for the account."
                        }
                    },
                    "required": ["account_id", "content"]
                }),
            },
        },
        // ── Account tools ──
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "search_accounts".to_string(),
                description: "Search and list accounts. Returns account names, stages, industries, session counts, and deal sizes. Use this when the user asks about their accounts, pipeline, or wants to find a specific account.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "Optional search term to filter accounts by name, industry, or stage. Leave empty to list all accounts."
                        }
                    },
                    "required": []
                }),
            },
        },
        Tool {
            tool_type: "function".to_string(),
            function: ToolFunction {
                name: "get_account_details".to_string(),
                description: "Get detailed information about a specific account including its sessions, notes, and meeting history. Use this when the user asks about a specific account's details.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "account_name": {
                            "type": "string",
                            "description": "The name of the account to look up"
                        }
                    },
                    "required": ["account_name"]
                }),
            },
        },
    ];
    let research: Vec<ToolFunction> =
        serde_json::from_str(include_str!("../../shared/agent_research_tools.json"))
            .expect("valid bundled agent research tools");
    tools.extend(research.into_iter().map(|function| Tool {
        tool_type: "function".into(),
        function,
    }));
    tools
}

// ============================================================================
// OpenAI-compatible request/response with tool support
// ============================================================================

#[derive(Debug, Serialize, Deserialize)]
pub struct AgentRequest {
    pub model: String,
    pub messages: Vec<AgentMessage>,
    pub temperature: f32,
    pub max_tokens: u32,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<Tool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentMessage {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub call_type: String,
    pub function: ToolCallFunction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallFunction {
    pub name: String,
    pub arguments: String, // JSON string
}

#[derive(Debug, Deserialize)]
pub struct AgentResponse {
    pub choices: Vec<AgentChoice>,
}

#[derive(Debug, Deserialize)]
pub struct AgentChoice {
    pub message: AgentResponseMessage,
    #[allow(dead_code)]
    pub finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AgentResponseMessage {
    #[allow(dead_code)]
    pub role: String,
    pub content: Option<String>,
    pub tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Debug, Clone)]
struct AgentDocSource {
    url: String,
    title: String,
    heading: String,
    score: f32,
}

#[derive(Debug, Clone)]
struct ToolExecutionResult {
    output: String,
    doc_sources: Vec<AgentDocSource>,
}

impl ToolExecutionResult {
    fn text(output: String) -> Self {
        Self {
            output,
            doc_sources: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct McpToolBinding {
    server_name: String,
    server_url: String,
    mcp_tool_name: String,
    bearer_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct McpToolDefinition {
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, rename = "inputSchema")]
    input_schema: Option<serde_json::Value>,
}

fn sanitize_mcp_name(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "mcp".to_string()
    } else {
        trimmed.to_string()
    }
}

fn semantic_tokens(value: &str) -> Vec<String> {
    let mut expanded = String::with_capacity(value.len() * 2);
    let mut prev_was_lower_or_digit = false;

    for ch in value.chars() {
        if !ch.is_ascii_alphanumeric() {
            expanded.push(' ');
            prev_was_lower_or_digit = false;
            continue;
        }

        if ch.is_ascii_uppercase() && prev_was_lower_or_digit {
            expanded.push(' ');
        }

        expanded.push(ch.to_ascii_lowercase());
        prev_was_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }

    expanded
        .split_whitespace()
        .filter(|token| token.len() >= 4)
        .map(|token| token.to_string())
        .collect()
}

fn should_route_mcp_first(
    user_message: &str,
    configured_mcp_servers: &HashMap<String, crate::vaults::McpServerConfig>,
    mcp_bindings: &HashMap<String, McpToolBinding>,
) -> bool {
    if configured_mcp_servers.is_empty() {
        return false;
    }

    let message = user_message.to_ascii_lowercase();
    let mut score: i32 = 0;

    if message.contains(" mcp") || message.starts_with("mcp") {
        // If the user explicitly asks for MCP and we have MCP servers configured,
        // force MCP-first routing even if discovery failed in this run.
        return true;
    }
    if message.contains("server") && message.contains("use") {
        score += 2;
    }

    for (server_name, server_config) in configured_mcp_servers {
        let normalized = server_name.to_ascii_lowercase();
        if normalized.len() >= 3 && message.contains(&normalized) {
            score += 5;
        } else {
            let mut matched_fragment = false;
            for fragment in semantic_tokens(server_name) {
                if message.contains(&fragment) {
                    score += 3;
                    matched_fragment = true;
                    break;
                }
            }

            if !matched_fragment {
                for fragment in semantic_tokens(&server_config.url) {
                    if message.contains(&fragment) {
                        score += 3;
                        break;
                    }
                }
            }
        }
    }

    for binding in mcp_bindings.values() {
        let tool_name = binding.mcp_tool_name.to_ascii_lowercase();
        if tool_name.len() >= 4 && message.contains(&tool_name) {
            // Explicit MCP tool mention should force MCP-first routing.
            return true;
        }
    }

    score >= 3
}

fn routing_message_from_user_message(user_message: &str) -> String {
    let trimmed = user_message.trim();
    let lower = trimmed.to_ascii_lowercase();
    let has_embedded_context =
        lower.starts_with("context from ") || lower.starts_with("account context:");

    if has_embedded_context {
        if let Some(question_idx) = lower.rfind("question:") {
            let question_start = question_idx + "question:".len();
            let question = trimmed[question_start..].trim();
            if !question.is_empty() {
                return question.to_string();
            }
        }
    }

    trimmed.to_string()
}

fn extract_account_id_from_context(view_context: Option<&str>) -> Option<String> {
    let context = view_context?.trim();
    if context.is_empty() {
        return None;
    }

    let patterns = [
        r"(?i)\baccount\s+id\s*:\s*([^\)\n,.;]+)",
        r"(?i)\baccount\s*\(\s*id\s*:\s*([^\)\n,.;]+)",
    ];

    for pattern in patterns {
        let re = match Regex::new(pattern) {
            Ok(re) => re,
            Err(_) => continue,
        };
        if let Some(captures) = re.captures(context) {
            if let Some(raw_id) = captures.get(1) {
                let id = raw_id
                    .as_str()
                    .trim()
                    .trim_matches(|ch| ch == '"' || ch == '\'' || ch == '`')
                    .to_string();
                if !id.is_empty() {
                    return Some(id);
                }
            }
        }
    }

    None
}

fn should_route_account_transcripts_first(
    user_message: &str,
    context: Option<&str>,
) -> Option<String> {
    if explicitly_requests_documentation(&user_message.to_lowercase()) {
        return None;
    }
    // Email conversations have their own lookup. Let the model choose the
    // appropriate evidence when multiple channels are mentioned together.
    if Regex::new(r"(?i)\b(e-?mails?|gmail|inbox|mailbox)\b")
        .unwrap()
        .is_match(user_message)
    {
        return None;
    }
    let mentions_meetings =
        Regex::new(r"(?i)\b(calls?|meetings?|transcripts?|discussed|conversations?)\b")
            .unwrap()
            .is_match(user_message);
    if !mentions_meetings {
        return None;
    }
    extract_account_id_from_context(context)
}

fn explicitly_requests_documentation(lower_message: &str) -> bool {
    lower_message.contains("documentation")
        || lower_message.contains("docs")
        || lower_message.contains("knowledge base")
        || lower_message.contains("indexed doc")
        || lower_message.contains("source url")
        || lower_message.contains("source urls")
        || lower_message.contains("citation")
        || lower_message.contains("citations")
        || lower_message.contains("cite ")
        || lower_message.contains("cite:")
}

fn mentions_account_notes(lower_message: &str) -> bool {
    lower_message.contains("account note")
        || lower_message.contains("account notes")
        || lower_message.contains("notes for this account")
        || lower_message.contains("notes for account")
        || (lower_message.contains("notes")
            && (lower_message.contains("this account")
                || lower_message.contains("current account")
                || lower_message.contains("the account")))
}

fn should_route_account_notes_first(
    user_message: &str,
    view_context: Option<&str>,
) -> Option<String> {
    let account_id = extract_account_id_from_context(view_context)?;
    let lower_message = user_message.to_ascii_lowercase();

    if explicitly_requests_documentation(&lower_message) {
        return None;
    }

    let lower_context = view_context.unwrap_or_default().to_ascii_lowercase();
    let on_account_notes_view = lower_context.contains("viewing notes for account");
    let diagram_from_current_notes = on_account_notes_view
        && (lower_message.contains("mermaid")
            || lower_message.contains("chart")
            || lower_message.contains("diagram")
            || lower_message.contains("source")
            || lower_message.contains("destination")
            || lower_message.contains("reference"));

    if mentions_account_notes(&lower_message) || diagram_from_current_notes {
        Some(account_id)
    } else {
        None
    }
}

fn is_read_only_account_notes_request(user_message: &str) -> bool {
    let lower_message = user_message.to_ascii_lowercase();

    let write_or_artifact_intents = [
        "update account note",
        "update account notes",
        "save account note",
        "save account notes",
        "edit account note",
        "edit account notes",
        "modify account note",
        "modify account notes",
        "append to account note",
        "append to account notes",
        "add to account note",
        "add to account notes",
        "delete account note",
        "delete account notes",
        "new account note",
        "new note",
        "talk track",
    ];

    !write_or_artifact_intents
        .iter()
        .any(|intent| lower_message.contains(intent))
}

async fn mcp_json_rpc(
    client: &reqwest::Client,
    server_url: &str,
    bearer_token: Option<&str>,
    id: i64,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    fn parse_mcp_json_response(body_text: &str) -> Result<serde_json::Value, String> {
        let trimmed = body_text.trim();
        if trimmed.is_empty() {
            return Err("empty response body".to_string());
        }

        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return Ok(parsed);
        }

        // Some MCP gateways stream JSON-RPC payloads as SSE frames.
        for line in trimmed.lines().rev() {
            let candidate = line.trim();
            if !candidate.starts_with("data:") {
                continue;
            }

            let payload = candidate.trim_start_matches("data:").trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }

            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(payload) {
                return Ok(parsed);
            }
        }

        Err("response was not valid JSON-RPC".to_string())
    }

    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });

    let mut request_builder = client
        .post(server_url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");

    if let Some(token) = bearer_token {
        if !token.trim().is_empty() {
            let normalized = token.trim();
            let normalized = normalized
                .strip_prefix("Bearer ")
                .or_else(|| normalized.strip_prefix("bearer "))
                .unwrap_or(normalized)
                .trim();
            if !normalized.is_empty() {
                request_builder = request_builder.bearer_auth(normalized);
            }
        }
    }

    let response = request_builder
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("{} request failed: {}", method, e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("{} returned {}: {}", method, status, text));
    }

    let body_text = response
        .text()
        .await
        .map_err(|e| format!("{} response read failed: {}", method, e))?;

    let value = parse_mcp_json_response(&body_text).map_err(|e| {
        format!(
            "{} invalid JSON response: {}. body={}...",
            method,
            e,
            body_text.chars().take(200).collect::<String>()
        )
    })?;

    if let Some(error) = value.get("error") {
        return Err(format!("{} RPC error: {}", method, error));
    }

    value
        .get("result")
        .cloned()
        .ok_or_else(|| format!("{} missing result field", method))
}

fn normalize_bearer_token(token: Option<&str>) -> Option<String> {
    let raw = token?.trim();
    if raw.is_empty() {
        return None;
    }

    let normalized = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .unwrap_or(raw)
        .trim();

    if normalized.is_empty() {
        None
    } else {
        Some(normalized.to_string())
    }
}

async fn fetch_mcp_token_from_token_server(
    client: &reqwest::Client,
    token_server_url: &str,
    api_token: Option<&str>,
    user_oauth_token: Option<&str>,
) -> Result<String, String> {
    let token_server_url = token_server_url.trim();
    if token_server_url.is_empty() {
        return Err("token server URL is empty".to_string());
    }

    let normalized_user_token = normalize_bearer_token(user_oauth_token);
    let normalized_api_token = normalize_bearer_token(api_token);

    let mut request = client
        .post(token_server_url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json");

    if let Some(ref user_token) = normalized_user_token {
        request = request.bearer_auth(user_token);
    }

    if let Some(ref api_token_value) = normalized_api_token {
        request = request
            .header("x-api-token", api_token_value)
            .header("X-API-Token", api_token_value);
    }

    let request_body = serde_json::json!({
        "access_token": normalized_user_token,
        "token": normalized_user_token,
        "api_token": normalized_api_token,
    });

    let response = request
        .json(&request_body)
        .send()
        .await
        .map_err(|e| format!("token-server request failed: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("token-server returned {}: {}", status, body));
    }

    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("token-server invalid JSON response: {}", e))?;

    let token_candidates = [
        payload.get("access_token").and_then(|v| v.as_str()),
        payload.get("token").and_then(|v| v.as_str()),
        payload.get("bearer_token").and_then(|v| v.as_str()),
        payload
            .get("result")
            .and_then(|v| v.get("access_token"))
            .and_then(|v| v.as_str()),
        payload
            .get("result")
            .and_then(|v| v.get("token"))
            .and_then(|v| v.as_str()),
    ];

    for candidate in token_candidates.into_iter().flatten() {
        if let Some(normalized) = normalize_bearer_token(Some(candidate)) {
            return Ok(normalized);
        }
    }

    Err("token-server response missing access token".to_string())
}

async fn discover_mcp_tools(
    mcp_servers: &HashMap<String, crate::vaults::McpServerConfig>,
    fallback_bearer_token: Option<&str>,
) -> (Vec<Tool>, HashMap<String, McpToolBinding>) {
    let mut tools = Vec::new();
    let mut bindings = HashMap::new();

    if mcp_servers.is_empty() {
        return (tools, bindings);
    }

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            eprintln!("[AGENT][MCP] Failed to build HTTP client: {}", error);
            return (tools, bindings);
        }
    };

    let mut server_entries = mcp_servers.iter().collect::<Vec<_>>();
    server_entries.sort_by(|(left, _), (right, _)| left.cmp(right));

    for (server_name, server_config) in server_entries {
        let server_url = server_config.url.trim();
        eprintln!(
            "[AGENT][MCP] persisted_config server={} has_bearer_token={} has_token_server_url={} url={}",
            server_name,
            server_config
                .bearer_token
                .as_deref()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false),
            server_config
                .token_server_url
                .as_deref()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false),
            server_url
        );

        let configured_bearer_token = normalize_bearer_token(server_config.bearer_token.as_deref());
        let app_oauth_token = normalize_bearer_token(fallback_bearer_token);
        let mut auth_source = if configured_bearer_token.is_some() {
            "configured_bearer"
        } else {
            "none"
        };

        let mut resolved_bearer_token = configured_bearer_token.clone();

        if resolved_bearer_token.is_none() {
            if let Some(token_server_url) = server_config.token_server_url.as_deref() {
                match fetch_mcp_token_from_token_server(
                    &client,
                    token_server_url,
                    server_config.api_token.as_deref(),
                    fallback_bearer_token,
                )
                .await
                {
                    Ok(exchange_token) => {
                        resolved_bearer_token = Some(exchange_token);
                        auth_source = "token_server_exchange";
                    }
                    Err(error) => {
                        eprintln!(
                            "[AGENT][MCP] Token exchange failed for {} ({}): {}",
                            server_name, token_server_url, error
                        );
                    }
                }
            }
        }

        if resolved_bearer_token.is_none() {
            if let Some(user_token) = app_oauth_token {
                resolved_bearer_token = Some(user_token);
                auth_source = "app_oauth_session";
            }
        }

        let bearer_token = resolved_bearer_token.as_deref();
        if server_url.is_empty() {
            continue;
        }

        eprintln!(
            "[AGENT][MCP] Discovering tools for {} using auth_source={} has_token={} url={}",
            server_name,
            auth_source,
            bearer_token.is_some(),
            server_url
        );

        let _ = mcp_json_rpc(
            &client,
            server_url,
            bearer_token,
            1,
            "initialize",
            serde_json::json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {
                    "name": "ida",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        )
        .await;

        let tools_result = mcp_json_rpc(
            &client,
            server_url,
            bearer_token,
            2,
            "tools/list",
            serde_json::json!({}),
        )
        .await;
        let result = match tools_result {
            Ok(value) => value,
            Err(error) => {
                eprintln!(
                    "[AGENT][MCP] Failed listing tools for {} ({}): {}",
                    server_name, server_url, error
                );
                continue;
            }
        };

        let raw_tools = result
            .get("tools")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();

        for raw_tool in raw_tools.into_iter().take(24) {
            let parsed_tool: McpToolDefinition = match serde_json::from_value(raw_tool) {
                Ok(tool) => tool,
                Err(_) => continue,
            };

            if parsed_tool.name.trim().is_empty() {
                continue;
            }

            let base_name = format!(
                "mcp_{}_{}",
                sanitize_mcp_name(server_name),
                sanitize_mcp_name(&parsed_tool.name)
            );

            let mut function_name = base_name.clone();
            let mut suffix = 2;
            while bindings.contains_key(&function_name)
                || KNOWN_TOOLS.contains(&function_name.as_str())
            {
                function_name = format!("{}_{}", base_name, suffix);
                suffix += 1;
            }

            let mut description = parsed_tool.description.unwrap_or_else(|| {
                format!(
                    "Call MCP tool '{}' from server '{}'.",
                    parsed_tool.name, server_name
                )
            });
            description.push_str(&format!(
                " [MCP server: {}; MCP tool: {}]",
                server_name, parsed_tool.name
            ));

            let parameters = parsed_tool
                .input_schema
                .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));

            tools.push(Tool {
                tool_type: "function".to_string(),
                function: ToolFunction {
                    name: function_name.clone(),
                    description,
                    parameters,
                },
            });

            bindings.insert(
                function_name,
                McpToolBinding {
                    server_name: server_name.clone(),
                    server_url: server_url.to_string(),
                    mcp_tool_name: parsed_tool.name,
                    bearer_token: resolved_bearer_token.clone(),
                },
            );
        }
    }

    (tools, bindings)
}

fn mcp_call_result_to_text(value: serde_json::Value) -> String {
    if let Some(content_items) = value.get("content").and_then(|content| content.as_array()) {
        let mut lines = Vec::new();
        for item in content_items {
            if let Some(text) = item.get("text").and_then(|text| text.as_str()) {
                if !text.trim().is_empty() {
                    lines.push(text.trim().to_string());
                    continue;
                }
            }

            if let Some(item_type) = item.get("type").and_then(|ty| ty.as_str()) {
                if item_type != "text" {
                    lines.push(format!("[{}] {}", item_type, item));
                    continue;
                }
            }

            lines.push(item.to_string());
        }

        if !lines.is_empty() {
            return lines.join("\n\n");
        }
    }

    if let Some(text) = value.get("text").and_then(|text| text.as_str()) {
        return text.to_string();
    }

    serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string())
}

async fn execute_mcp_tool_call(
    tool_call: &ToolCall,
    binding: &McpToolBinding,
) -> ToolExecutionResult {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(parsed) => parsed,
        Err(error) => {
            return ToolExecutionResult::text(format!(
                "Failed to parse MCP tool arguments for {}: {}",
                tool_call.function.name, error
            ));
        }
    };

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(45))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return ToolExecutionResult::text(format!(
                "Failed to create MCP client for {}: {}",
                binding.server_name, error
            ));
        }
    };

    let _ = mcp_json_rpc(
        &client,
        &binding.server_url,
        binding.bearer_token.as_deref(),
        11,
        "initialize",
        serde_json::json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {
                "name": "ida",
                "version": env!("CARGO_PKG_VERSION")
            }
        }),
    )
    .await;

    match mcp_json_rpc(
        &client,
        &binding.server_url,
        binding.bearer_token.as_deref(),
        12,
        "tools/call",
        serde_json::json!({
            "name": binding.mcp_tool_name,
            "arguments": args,
        }),
    )
    .await
    {
        Ok(value) => ToolExecutionResult::text(mcp_call_result_to_text(value)),
        Err(error) => ToolExecutionResult::text(format!(
            "MCP tool call failed (server: {}, tool: {}): {}",
            binding.server_name, binding.mcp_tool_name, error
        )),
    }
}

// ============================================================================
// Tool Execution
// ============================================================================

/// Account and workspace identity are captured once for the turn. The server
/// independently checks the caller's access on every read.
struct ResearchScope<'a> {
    vault_id: Option<String>,
    account_id: Option<&'a str>,
    token: Option<&'a str>,
    on_references: &'a (dyn Fn(&serde_json::Value) + Sync),
}

async fn execute_research_tool(call: &ToolCall, scope: &ResearchScope<'_>) -> ToolExecutionResult {
    let fail = |message: String| {
        ToolExecutionResult::text(format!("Failed to run {}: {message}", call.function.name))
    };
    let mut args: serde_json::Value = match serde_json::from_str(&call.function.arguments) {
        Ok(serde_json::Value::Object(map)) => map.into(),
        _ => return fail("Invalid tool arguments".into()),
    };
    if call.function.name != "search_web" {
        if scope.vault_id.is_none() {
            return fail("No workspace selected".into());
        }
        if args["account_id"].as_str().unwrap_or("").is_empty() {
            args["account_id"] = serde_json::json!(scope.account_id);
        }
    }
    let body = serde_json::json!({"vault_id": scope.vault_id.as_deref().unwrap_or(""), "name": call.function.name, "arguments": args});
    let response = match crate::proxy::proxy_post_json("/agent/tool", &body, scope.token).await {
        Ok(response) => response,
        Err(e) => return fail(e.to_string()),
    };
    if !response.status().is_success() {
        let status = response.status();
        return fail(format!(
            "{} {}",
            status,
            response
                .text()
                .await
                .unwrap_or_default()
                .chars()
                .take(400)
                .collect::<String>()
        ));
    }
    match response.json::<serde_json::Value>().await {
        Ok(envelope) => {
            (scope.on_references)(&envelope["references"]);
            let result = &envelope["result"];
            let doc_sources = result["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|source| {
                    Some(AgentDocSource {
                        url: source["url"].as_str()?.to_owned(),
                        title: source["title"].as_str()?.to_owned(),
                        heading: String::new(),
                        score: 1.0,
                    })
                })
                .collect();
            ToolExecutionResult {
                output: result.to_string(),
                doc_sources,
            }
        }
        Err(e) => fail(e.to_string()),
    }
}

/// Execute a tool call and return the result as a string
async fn execute_tool(
    tool_call: &ToolCall,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
    mcp_bindings: &HashMap<String, McpToolBinding>,
    research_scope: &ResearchScope<'_>,
) -> ToolExecutionResult {
    eprintln!("[AGENT] Executing tool: {}", tool_call.function.name);

    match tool_call.function.name.as_str() {
        "read_account_records" | "search_account_emails" | "search_web" => {
            execute_research_tool(tool_call, research_scope).await
        }
        "search_docs" => execute_search_docs(tool_call, vault_manager).await,
        "create_talk_track" => ToolExecutionResult::text(
            execute_create_talk_track(tool_call, vault_manager, session_db).await,
        ),
        "list_talk_tracks" => {
            ToolExecutionResult::text(execute_list_talk_tracks(vault_manager, session_db).await)
        }
        "get_talk_track" => ToolExecutionResult::text(
            execute_get_talk_track(tool_call, vault_manager, session_db).await,
        ),
        "update_talk_track" => ToolExecutionResult::text(
            execute_update_talk_track(tool_call, vault_manager, session_db).await,
        ),
        "get_session_data" => {
            ToolExecutionResult::text(execute_get_session_data(tool_call, session_db).await)
        }
        "get_session_note" => {
            ToolExecutionResult::text(execute_get_session_note(tool_call, session_db).await)
        }
        "update_session_note" => {
            ToolExecutionResult::text(execute_update_session_note(tool_call, session_db).await)
        }
        "get_account_notes" => {
            ToolExecutionResult::text(execute_get_account_notes(tool_call, session_db).await)
        }
        "update_account_note" => {
            ToolExecutionResult::text(execute_update_account_note(tool_call, session_db).await)
        }
        "search_accounts" => ToolExecutionResult::text(
            execute_search_accounts(tool_call, research_scope.vault_id.as_deref(), session_db)
                .await,
        ),
        "search_account_transcripts" => {
            ToolExecutionResult::text(execute_search_account_transcripts(tool_call, session_db))
        }
        "get_account_details" => ToolExecutionResult::text(
            execute_get_account_details(tool_call, research_scope.vault_id.as_deref(), session_db)
                .await,
        ),
        _ => match mcp_bindings.get(&tool_call.function.name) {
            Some(binding) => execute_mcp_tool_call(tool_call, binding).await,
            None => ToolExecutionResult::text(format!("Unknown tool: {}", tool_call.function.name)),
        },
    }
}

fn resolve_result_source_url(result: &crate::vectordb::SearchResult) -> Option<String> {
    result.url.clone().or_else(|| {
        if !result.file_path.trim().is_empty() {
            Some(format!("local://{}", result.file_path))
        } else {
            None
        }
    })
}

async fn search_docs_results(
    query: &str,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
) -> Result<Vec<crate::vectordb::SearchResult>, String> {
    let vault_id = vault_manager
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|vm| vm.get_active_vault_id_for_chat().ok().flatten())
        })
        .unwrap_or_default();

    if vault_id.is_empty() {
        return Err(
            "No documentation sources are indexed. The user needs to add documentation sources first.".to_string(),
        );
    }

    let query_embedding = crate::vectordb::generate_embedding(query)
        .await
        .map_err(|e| format!("Failed to generate search embedding: {}", e))?;

    let results = match vault_manager.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(vm) => vm
                .search_single_vault_hybrid(query, query_embedding, &vault_id, 5)
                .map_err(|e| format!("Search failed: {}", e))?,
            None => return Err("Documentation system not initialized.".to_string()),
        },
        Err(_) => return Err("Failed to access documentation system.".to_string()),
    };

    Ok(results)
}

async fn execute_search_docs(
    tool_call: &ToolCall,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
) -> ToolExecutionResult {
    #[derive(Deserialize)]
    struct Args {
        query: String,
    }

    let args: Args = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return ToolExecutionResult::text(format!("Failed to parse arguments: {}", e)),
    };

    let results = match search_docs_results(&args.query, vault_manager).await {
        Ok(results) => results,
        Err(error_message) => return ToolExecutionResult::text(error_message),
    };

    if results.is_empty() {
        return ToolExecutionResult::text(format!(
            "No documentation found matching '{}'.",
            args.query
        ));
    }

    let mut output = format!(
        "Found {} relevant documents for '{}':\n\n",
        results.len(),
        args.query
    );
    let mut doc_sources = Vec::new();

    for (i, result) in results.iter().enumerate() {
        let source_url = resolve_result_source_url(result);
        output.push_str(&format!(
            "{}. **{}** — {}\n{}\n",
            i + 1,
            result.title,
            result.heading,
            result.content.chars().take(600).collect::<String>()
        ));
        if let Some(url) = source_url {
            output.push_str(&format!("Source: {}\n\n", url));
            doc_sources.push(AgentDocSource {
                url,
                title: result.title.clone(),
                heading: result.heading.clone(),
                score: result.score,
            });
        } else {
            output.push_str("Source: (no URL available)\n\n");
        }
    }

    ToolExecutionResult {
        output,
        doc_sources,
    }
}

fn merge_doc_sources(
    source_map: &mut HashMap<String, AgentDocSource>,
    new_sources: Vec<AgentDocSource>,
) {
    for source in new_sources {
        match source_map.get(&source.url) {
            Some(existing) if existing.score >= source.score => {}
            _ => {
                source_map.insert(source.url.clone(), source);
            }
        }
    }
}

fn is_sources_header_line(line: &str) -> bool {
    let trimmed = line.trim();
    let without_stars = trimmed.trim_matches('*').trim();
    let without_hashes = without_stars.trim_start_matches('#').trim();
    let lower = without_hashes.to_ascii_lowercase();
    lower == "sources" || lower == "sources:"
}

fn strip_sources_section(content: &str) -> String {
    let lines: Vec<&str> = content.lines().collect();
    let header_index = lines.iter().rposition(|line| is_sources_header_line(line));
    match header_index {
        Some(idx) => lines[..idx].join("\n").trim_end().to_string(),
        None => content.trim_end().to_string(),
    }
}

fn append_sources_section(content: &str, source_map: &HashMap<String, AgentDocSource>) -> String {
    let mut normalized = strip_sources_section(content);
    if source_map.is_empty() {
        return normalized;
    }

    let mut sources: Vec<AgentDocSource> = source_map.values().cloned().collect();
    sources.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(Ordering::Equal));
    sources.truncate(5);

    let source_lines = sources
        .iter()
        .map(|source| {
            let display_name = if source.heading.trim().is_empty() {
                source.title.clone()
            } else {
                format!("{} › {}", source.title, source.heading)
            };
            format!("- [{}]({})", display_name, source.url)
        })
        .collect::<Vec<_>>()
        .join("\n");

    if normalized.is_empty() {
        normalized = "Response generated from documentation.".to_string();
    }

    format!("{}\n\n**Sources:**\n{}", normalized, source_lines)
}

fn is_tool_result_success(output: &str) -> bool {
    !output.starts_with("Failed")
        && !output.starts_with("Database not")
        && !output.starts_with("MCP tool call failed")
}

fn reconcile_write_claims(content: &str, successful_tools: &HashSet<String>) -> String {
    let mut normalized = content.to_string();
    let has_session_note_write = successful_tools.contains("update_session_note");

    if !has_session_note_write {
        let session_claim_re = Regex::new(
            r"(?i)(i\s*['’]?ve\s+updated\s+the\s+session\s+notes?|updated\s+the\s+session\s+notes?)",
        )
        .ok();
        if session_claim_re
            .as_ref()
            .is_some_and(|re| re.is_match(&normalized))
        {
            normalized.push_str(
                "\n\nI could not verify a successful session-note write in this run because update_session_note did not complete successfully.",
            );
        }
    }

    normalized
}

async fn execute_create_talk_track(
    tool_call: &ToolCall,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    #[derive(Deserialize)]
    struct Args {
        title: String,
        content: String,
    }

    let args: Args = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let active_vault_id = match get_active_workspace_vault_id(vault_manager) {
        Ok(vault_id) => vault_id,
        Err(e) => return e,
    };

    // Create the talk track
    let track_id = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => {
                match db.create_talk_track_for_vault(args.title.clone(), Some(&active_vault_id)) {
                    Ok(id) => id,
                    Err(e) => return format!("Failed to create talk track: {}", e),
                }
            }
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    // Convert markdown to Lexical JSON and save content
    let lexical_json = markdown_to_lexical_json(&args.content);

    if let Ok(guard) = session_db.lock() {
        if let Some(db) = guard.as_ref() {
            if let Err(e) = db.update_talk_track_content_for_vault(
                &track_id,
                lexical_json,
                Some(&active_vault_id),
            ) {
                eprintln!("[AGENT] Failed to save talk track content: {}", e);
                return format!(
                    "Created talk track '{}' (ID: {}) but failed to save content: {}",
                    args.title, track_id, e
                );
            }
        }
    }

    format!("Successfully created talk track '{}' (ID: {}). The user can find it in the Talk Tracks section.", args.title, track_id)
}

fn get_active_workspace_vault_id(
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
) -> Result<String, String> {
    vault_manager
        .lock()
        .ok()
        .and_then(|guard| {
            guard.as_ref().and_then(|vm| {
                vm.get_workspace_config().ok().and_then(|config| {
                    config
                        .active_vaults
                        .first()
                        .map(|vault| vault.vault_id.clone())
                })
            })
        })
        .filter(|vault_id| !vault_id.trim().is_empty())
        .ok_or_else(|| "No active workspace vault is selected.".to_string())
}

async fn execute_list_talk_tracks(
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let active_vault_id = match get_active_workspace_vault_id(vault_manager) {
        Ok(vault_id) => vault_id,
        Err(e) => return e,
    };

    let tracks = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => match db.list_talk_tracks_for_vault(Some(&active_vault_id)) {
                Ok(tracks) => tracks,
                Err(e) => return format!("Failed to list talk tracks: {}", e),
            },
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    if tracks.is_empty() {
        return "No talk tracks exist yet.".to_string();
    }

    let mut output = format!("Found {} talk track(s):\n\n", tracks.len());
    for t in &tracks {
        let preview = extract_text_from_lexical(&t.content)
            .chars()
            .take(100)
            .collect::<String>();
        output.push_str(&format!(
            "- **ID {}**: {} {}\n",
            t.id,
            t.title,
            if preview.is_empty() {
                "(empty)".to_string()
            } else {
                format!("— {}...", preview)
            }
        ));
    }
    output
}

fn parse_string_field(args: &serde_json::Value, key: &str) -> Result<String, String> {
    match args.get(key) {
        Some(value) => {
            if let Some(text) = value.as_str() {
                Ok(text.to_string())
            } else if let Some(id) = value.as_i64() {
                Ok(id.to_string())
            } else {
                Err(format!("Invalid {}: expected string", key))
            }
        }
        None => Err(format!("Missing {}", key)),
    }
}

async fn execute_get_talk_track(
    tool_call: &ToolCall,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let talk_track_id = match parse_string_field(&args, "talk_track_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let active_vault_id = match get_active_workspace_vault_id(vault_manager) {
        Ok(vault_id) => vault_id,
        Err(e) => return e,
    };

    let track = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => match db.get_talk_track_for_vault(&talk_track_id, Some(&active_vault_id)) {
                Ok(t) => t,
                Err(e) => return format!("Failed to get talk track {}: {}", talk_track_id, e),
            },
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    let markdown_content = lexical_to_markdown(&track.content);
    format!(
        "Talk Track (ID: {})\nTitle: {}\n\nContent (markdown):\n{}",
        track.id,
        track.title,
        if markdown_content.is_empty() {
            "(empty)".to_string()
        } else {
            markdown_content
        }
    )
}

async fn execute_update_talk_track(
    tool_call: &ToolCall,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let talk_track_id = match parse_string_field(&args, "talk_track_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let title = args
        .get("title")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());

    let content = match args.get("content").and_then(|value| value.as_str()) {
        Some(value) => value.to_string(),
        None => return "Failed to parse arguments: Missing content".to_string(),
    };

    let active_vault_id = match get_active_workspace_vault_id(vault_manager) {
        Ok(vault_id) => vault_id,
        Err(e) => return e,
    };

    // Update title if provided
    if let Some(ref new_title) = title {
        if let Ok(guard) = session_db.lock() {
            if let Some(db) = guard.as_ref() {
                if let Err(e) = db.update_talk_track_title_for_vault(
                    &talk_track_id,
                    new_title.clone(),
                    Some(&active_vault_id),
                ) {
                    eprintln!("[AGENT] Failed to update talk track title: {}", e);
                }
            }
        }
    }

    // Convert markdown to Lexical JSON and save
    let lexical_json = markdown_to_lexical_json(&content);

    match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => match db.update_talk_track_content_for_vault(
                &talk_track_id,
                lexical_json,
                Some(&active_vault_id),
            ) {
                Ok(_) => {
                    let title_note = if title.is_some() {
                        " (title also updated)"
                    } else {
                        ""
                    };
                    format!(
                        "Successfully updated talk track ID {}{}",
                        talk_track_id, title_note
                    )
                }
                Err(e) => format!("Failed to update talk track content: {}", e),
            },
            None => "Database not initialized.".to_string(),
        },
        Err(_) => "Failed to access database.".to_string(),
    }
}

// ============================================================================
// Session & Note Tool Implementations
// ============================================================================

async fn execute_get_session_data(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let session_id = match parse_string_field(&args, "session_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let (session, transcriptions, chat_messages, recommendations) = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => {
                let session = db.get_session(&session_id);
                let transcriptions = db.get_session_transcriptions(&session_id);
                let chat_messages = db.get_session_chat_messages(&session_id);
                let recommendations = db.get_session_recommendations(&session_id);
                (session, transcriptions, chat_messages, recommendations)
            }
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    let mut output = String::new();

    // Session info
    match session {
        Ok(s) => {
            let title = s
                .calendar_event_summary
                .as_deref()
                .or(s.title.as_deref())
                .unwrap_or("Untitled Session");
            output.push_str(&format!("## Session: {}\n", title));
            let date = chrono::DateTime::from_timestamp(s.created_at, 0)
                .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default();
            output.push_str(&format!("- Date: {}\n", date));
            if let Some(duration) = s.total_duration {
                output.push_str(&format!("- Duration: {}m\n", duration / 60));
            }
            if let Some(ref acct) = s.account_name {
                output.push_str(&format!("- Account: {}\n", acct));
            }
            output.push('\n');
        }
        Err(e) => return format!("Failed to get session {}: {}", session_id, e),
    }

    // Transcriptions
    match transcriptions {
        Ok(txns) => {
            if txns.is_empty() {
                output.push_str("### Transcript\nNo transcriptions recorded.\n\n");
            } else {
                output.push_str(&format!("### Transcript ({} segments)\n", txns.len()));
                // Limit to prevent context overflow while preserving the meeting
                // ending, where commitments and next steps are commonly stated.
                let mut transcript_text = String::new();
                for t in &txns {
                    transcript_text.push_str(&format!("{}: {}\n", t.speaker, t.content));
                }
                output.push_str(&transcript_excerpt_for_context(&transcript_text));
                output.push('\n');
            }
        }
        Err(_) => output.push_str("### Transcript\nFailed to retrieve transcriptions.\n\n"),
    }

    // Chat messages
    match chat_messages {
        Ok(msgs) => {
            if !msgs.is_empty() {
                output.push_str(&format!("### Chat Messages ({})\n", msgs.len()));
                for m in msgs.iter().take(20) {
                    output.push_str(&format!(
                        "**{}**: {}\n",
                        m.role,
                        m.content.chars().take(300).collect::<String>()
                    ));
                }
                output.push('\n');
            }
        }
        Err(_) => {}
    }

    // Recommendations
    match recommendations {
        Ok(recs) => {
            if !recs.is_empty() {
                output.push_str(&format!("### AI Recommendations ({})\n", recs.len()));
                for r in recs.iter().take(10) {
                    output.push_str(&format!(
                        "- {}\n",
                        r.content.chars().take(300).collect::<String>()
                    ));
                }
                output.push('\n');
            }
        }
        Err(_) => {}
    }

    output
}

const TRANSCRIPT_CONTEXT_CHAR_LIMIT: usize = 24_000;

pub(crate) fn transcript_excerpt_for_context(transcript: &str) -> String {
    let char_count = transcript.chars().count();
    if char_count <= TRANSCRIPT_CONTEXT_CHAR_LIMIT {
        return transcript.to_string();
    }

    let head_chars = TRANSCRIPT_CONTEXT_CHAR_LIMIT / 4;
    let tail_chars = TRANSCRIPT_CONTEXT_CHAR_LIMIT / 2;
    let moment_budget = TRANSCRIPT_CONTEXT_CHAR_LIMIT - head_chars - tail_chars;
    let head = transcript.chars().take(head_chars).collect::<String>();
    let tail = transcript
        .chars()
        .rev()
        .take(tail_chars)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    let commitment_cues = [
        "i'll",
        "i will",
        "we'll",
        "we will",
        "follow up",
        "follow-up",
        "next step",
        "action item",
        "send you",
        "share with",
        "get you",
        "circle back",
        "introduce you",
        "connect you",
        "schedule",
        "by friday",
        "by monday",
        "promise",
    ];
    let mut notable_moments = Vec::new();
    let mut notable_moment_chars = 0usize;
    for line in transcript
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let lowercase = line.to_lowercase();
        if !commitment_cues.iter().any(|cue| lowercase.contains(cue)) {
            continue;
        }
        let snippet = line.chars().take(800).collect::<String>();
        let snippet_chars = snippet.chars().count() + 1;
        if notable_moment_chars + snippet_chars > moment_budget {
            break;
        }
        notable_moments.push(snippet);
        notable_moment_chars += snippet_chars;
    }

    let middle = if notable_moments.is_empty() {
        "\n... (middle of transcript omitted; meeting ending preserved) ...\n".to_string()
    } else {
        format!(
            "\n... (middle abbreviated) ...\n\nPotential commitments and next steps from across the meeting:\n{}\n\n... (meeting ending follows) ...\n",
            notable_moments.join("\n")
        )
    };

    format!("{}{}{}", head, middle, tail)
}

async fn execute_get_session_note(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let session_id = match parse_string_field(&args, "session_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    match session_db.lock() {
        Ok(guard) => {
            match guard.as_ref() {
                Some(db) => match db.get_session_note(&session_id) {
                    Ok(Some(note)) => {
                        let markdown = lexical_to_markdown(&note.content);
                        let title_str = note.title.as_deref().unwrap_or("Untitled");
                        format!(
                                "Session Note (ID: {}, Session: {})\nTitle: {}\n\nContent (markdown):\n{}",
                                note.id, session_id, title_str,
                                if markdown.is_empty() { "(empty)".to_string() } else { markdown }
                            )
                    }
                    Ok(None) => format!("No note exists for session {}.", session_id),
                    Err(e) => format!("Failed to get session note: {}", e),
                },
                None => "Database not initialized.".to_string(),
            }
        }
        Err(_) => "Failed to access database.".to_string(),
    }
}

async fn execute_update_session_note(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let sanitized = sanitize_tool_arguments(&tool_call.function.arguments);
    let args: serde_json::Value = match serde_json::from_str(&sanitized) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let session_id = match parse_string_field(&args, "session_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };
    let title = args
        .get("title")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let content = match args.get("content").and_then(|value| value.as_str()) {
        Some(value) => value.to_string(),
        None => return "Failed to parse arguments: Missing content".to_string(),
    };
    let note_id = args.get("note_id").and_then(|value| {
        value
            .as_str()
            .map(|v| v.to_string())
            .or_else(|| value.as_i64().map(|v| v.to_string()))
    });

    // Auto-merge: if a note already exists for this session, read the existing content
    // and append the new content rather than overwriting.
    let (existing_note_id, existing_markdown) = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => match db.get_session_note(&session_id) {
                Ok(Some(note)) => {
                    let md = lexical_to_markdown(&note.content);
                    (
                        Some(note.id),
                        if md.trim().is_empty() { None } else { Some(md) },
                    )
                }
                _ => (None, None),
            },
            _ => (None, None),
        },
        _ => (None, None),
    };

    // Use the existing note_id if the caller didn't provide one
    let note_id = note_id.or(existing_note_id);

    // If there's existing content, merge: keep existing + append new
    let final_content = if let Some(existing) = &existing_markdown {
        // Check if the new content already contains most of the existing content
        // (i.e., the LLM already merged it). If so, use the new content as-is.
        let existing_trimmed = existing.trim();
        let new_trimmed = content.trim();
        if new_trimmed.contains(existing_trimmed) || existing_trimmed.len() < 20 {
            content.clone()
        } else {
            format!("{}\n\n{}", existing_trimmed, new_trimmed)
        }
    } else {
        content.clone()
    };

    let lexical_json = markdown_to_lexical_json(&final_content);

    match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => {
                match db.save_note_with_cloud_id(
                    Some(session_id.clone()),
                    title.clone(),
                    lexical_json,
                    note_id,
                ) {
                    Ok((saved_id, _cloud_id)) => {
                        let action = if existing_markdown.is_some() {
                            "Updated"
                        } else {
                            "Created"
                        };
                        match db.get_session_note(&session_id) {
                            Ok(Some(note)) if note.id == saved_id => format!(
                                "{} session note (Note ID: {}) for session {}. Verification passed.",
                                action, saved_id, session_id
                            ),
                            Ok(Some(note)) => format!(
                                "Failed to verify saved session note: expected note ID {}, found note ID {} for session {}.",
                                saved_id, note.id, session_id
                            ),
                            Ok(None) => format!(
                                "Failed to verify saved session note: no note found for session {} after save.",
                                session_id
                            ),
                            Err(e) => {
                                format!("Failed to verify saved session note: {}", e)
                            }
                        }
                    }
                    Err(e) => format!("Failed to save session note: {}", e),
                }
            }
            None => "Database not initialized.".to_string(),
        },
        Err(_) => "Failed to access database.".to_string(),
    }
}

async fn execute_get_account_notes(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let account_id = match parse_string_field(&args, "account_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    match session_db.lock() {
        Ok(guard) => {
            match guard.as_ref() {
                Some(db) => match db.get_account_notes(&account_id) {
                    Ok(notes) => {
                        if notes.is_empty() {
                            return format!("No notes found for account ID {}.", account_id);
                        }
                        let mut output = format!(
                            "Found {} note(s) for account ID {}:\n\n",
                            notes.len(),
                            account_id
                        );
                        let mut remaining_chars = 8000usize;
                        for n in &notes {
                            let title = n.title.as_deref().unwrap_or("Untitled");
                            let markdown = lexical_to_markdown(&n.content);
                            let text = if markdown.trim().is_empty() {
                                extract_text_from_lexical(&n.content)
                            } else {
                                markdown
                            };

                            let char_count = text.chars().count();
                            let take_chars = remaining_chars.min(3000);
                            let excerpt: String = text.chars().take(take_chars).collect();
                            output.push_str(&format!(
                                "### Note ID {}\nTitle: {}\n\n{}{}\n\n",
                                n.id,
                                title,
                                if excerpt.trim().is_empty() {
                                    "(empty)"
                                } else {
                                    excerpt.trim()
                                },
                                if char_count > take_chars {
                                    "\n...[truncated]"
                                } else {
                                    ""
                                }
                            ));
                            remaining_chars =
                                remaining_chars.saturating_sub(char_count.min(take_chars));
                            if remaining_chars == 0 {
                                output.push_str("Additional account notes omitted to stay within context limits.\n");
                                break;
                            }
                        }
                        output
                    }
                    Err(e) => format!("Failed to get account notes: {}", e),
                },
                None => "Database not initialized.".to_string(),
            }
        }
        Err(_) => "Failed to access database.".to_string(),
    }
}

async fn execute_update_account_note(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let sanitized = sanitize_tool_arguments(&tool_call.function.arguments);
    let args: serde_json::Value = match serde_json::from_str(&sanitized) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    let account_id = match parse_string_field(&args, "account_id") {
        Ok(id) => id,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };
    let title = args
        .get("title")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    let content = match args.get("content").and_then(|value| value.as_str()) {
        Some(value) => value.to_string(),
        None => return "Failed to parse arguments: Missing content".to_string(),
    };
    let note_id = args.get("note_id").and_then(|value| {
        value
            .as_str()
            .map(|v| v.to_string())
            .or_else(|| value.as_i64().map(|v| v.to_string()))
    });

    let lexical_json = markdown_to_lexical_json(&content);

    match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => {
                let is_update = note_id.is_some();
                match db.save_account_note(&account_id, title.clone(), lexical_json, note_id) {
                    Ok(note_id) => {
                        let action = if is_update { "Updated" } else { "Created" };
                        format!(
                            "{} account note (Note ID: {}) for account {}.",
                            action, note_id, account_id
                        )
                    }
                    Err(e) => format!("Failed to save account note: {}", e),
                }
            }
            None => "Database not initialized.".to_string(),
        },
        Err(_) => "Failed to access database.".to_string(),
    }
}

async fn execute_search_accounts(
    tool_call: &ToolCall,
    vault_id: Option<&str>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    #[derive(Deserialize)]
    struct Args {
        query: Option<String>,
    }

    let args: Args =
        serde_json::from_str(&tool_call.function.arguments).unwrap_or(Args { query: None });

    let mut accounts = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => match db.get_all_accounts_with_stats() {
                Ok(accounts) => accounts,
                Err(e) => return format!("Failed to fetch accounts: {}", e),
            },
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    accounts.retain(|entry| vault_id.is_some() && entry.account.vault_id.as_deref() == vault_id);

    // Filter if query provided
    let query_lower = args.query.as_deref().unwrap_or("").to_lowercase();
    let filtered: Vec<_> = if query_lower.is_empty() {
        accounts.iter().collect()
    } else {
        accounts
            .iter()
            .filter(|a| {
                a.account.name.to_lowercase().contains(&query_lower)
                    || a.account
                        .industry
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&query_lower)
                    || a.account
                        .stage
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&query_lower)
                    || a.account
                        .domain
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&query_lower)
            })
            .collect()
    };

    if filtered.is_empty() {
        return if query_lower.is_empty() {
            "No accounts found.".to_string()
        } else {
            format!("No accounts found matching '{}'.", query_lower)
        };
    }

    let mut output = format!("Found {} account(s):\n\n", filtered.len());
    for a in &filtered {
        output.push_str(&format!(
            "- **{}** (Account ID: {}) | Stage: {} | Industry: {} | Sessions: {} | Deal size: {}\n",
            a.account.name,
            a.account.id,
            a.account.stage.as_deref().unwrap_or("—"),
            a.account.industry.as_deref().unwrap_or("—"),
            a.session_count,
            a.account
                .estimated_deal_size
                .map(|v| format!("${}", v))
                .unwrap_or_else(|| "—".to_string()),
        ));
    }
    output
}

fn execute_search_account_transcripts(
    tool_call: &ToolCall,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    let args: serde_json::Value = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(args) => args,
        Err(e) => return format!("Failed to parse arguments: {e}"),
    };
    let account_id = match parse_string_field(&args, "account_id") {
        Ok(id) => id,
        Err(e) => return e,
    };
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let offset = match args.get("offset") {
        None | Some(serde_json::Value::Null) => 0,
        Some(value) => match value.as_u64().and_then(|v| usize::try_from(v).ok()) {
            Some(value) => value,
            None => return "Failed to parse offset: expected a nonnegative integer.".into(),
        },
    };
    let guard = match session_db.lock() {
        Ok(guard) => guard,
        Err(_) => return "Failed to access database.".into(),
    };
    let Some(db) = guard.as_ref() else {
        return "Database not initialized.".into();
    };
    match crate::account_transcripts::search(db, &account_id, query, offset) {
        Ok(result) => result.to_string(),
        Err(error) => error,
    }
}

async fn execute_get_account_details(
    tool_call: &ToolCall,
    vault_id: Option<&str>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
) -> String {
    #[derive(Deserialize)]
    struct Args {
        account_name: String,
    }

    let args: Args = match serde_json::from_str(&tool_call.function.arguments) {
        Ok(a) => a,
        Err(e) => return format!("Failed to parse arguments: {}", e),
    };

    // Find account by name (fuzzy match)
    let mut accounts = match session_db.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(db) => db.get_all_accounts_with_stats().unwrap_or_default(),
            None => return "Database not initialized.".to_string(),
        },
        Err(_) => return "Failed to access database.".to_string(),
    };

    accounts.retain(|entry| vault_id.is_some() && entry.account.vault_id.as_deref() == vault_id);
    let name_lower = args.account_name.to_lowercase();
    let account_summary = accounts.iter().find(|a| {
        a.account.name.to_lowercase() == name_lower
            || a.account.name.to_lowercase().contains(&name_lower)
    });

    let account_summary = match account_summary {
        Some(a) => a,
        None => {
            return format!(
                "No account found matching '{}'. Available accounts: {}",
                args.account_name,
                accounts
                    .iter()
                    .map(|a| a.account.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    };

    let acct = &account_summary.account;
    let mut output = format!("## {} (Account ID: {})\n\n", acct.name, acct.id);
    if let Some(ref domain) = acct.domain {
        output.push_str(&format!("- Domain: {}\n", domain));
    }
    if let Some(ref industry) = acct.industry {
        output.push_str(&format!("- Industry: {}\n", industry));
    }
    if let Some(ref stage) = acct.stage {
        output.push_str(&format!("- Stage: {}\n", stage));
    }
    if let Some(deal) = acct.estimated_deal_size {
        output.push_str(&format!("- Estimated deal size: ${}\n", deal));
    }
    output.push_str(&format!("- Sessions: {}\n", account_summary.session_count));
    if let Some(ts) = account_summary.last_session_at {
        let dt = chrono::DateTime::from_timestamp(ts, 0)
            .map(|d| d.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| "unknown".to_string());
        output.push_str(&format!("- Last session: {}\n", dt));
    }
    if let Some(ts) = account_summary.next_session_at {
        let dt = chrono::DateTime::from_timestamp(ts, 0)
            .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_else(|| "unknown".to_string());
        output.push_str(&format!("- Next session: {}\n", dt));
    }

    // Get sessions
    let sessions = session_db
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|db| db.get_account_sessions(&acct.id, None, false).ok())
        })
        .unwrap_or_default();

    if !sessions.is_empty() {
        output.push_str(&format!("\n### Sessions ({})\n", sessions.len()));
        for s in sessions.iter().take(10) {
            let date = chrono::DateTime::from_timestamp(s.created_at, 0)
                .map(|d| d.format("%Y-%m-%d").to_string())
                .unwrap_or_else(|| "unknown".to_string());
            let title = s
                .calendar_event_summary
                .as_deref()
                .or(s.title.as_deref())
                .unwrap_or("Untitled");
            let duration = s
                .total_duration
                .map(|d| format!(" ({}m)", d / 60))
                .unwrap_or_default();
            output.push_str(&format!(
                "- {}: {}{} (Session ID: {})\n",
                date, title, duration, s.id
            ));
        }
    }

    // Get session notes
    let notes = session_db
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|db| db.get_account_session_notes(&acct.id).ok())
        })
        .unwrap_or_default();

    if !notes.is_empty() {
        output.push_str(&format!("\n### Session Notes ({})\n", notes.len()));
        for n in notes.iter().take(5) {
            let title = n
                .calendar_event_summary
                .as_deref()
                .or(n.session_title.as_deref())
                .unwrap_or("Untitled");
            // Try to extract text from Lexical JSON
            let preview = extract_text_from_lexical(&n.note_content)
                .chars()
                .take(200)
                .collect::<String>();
            if !preview.is_empty() {
                output.push_str(&format!("- **{}**: {}...\n", title, preview));
            }
        }
    }

    output
}

// ============================================================================
// Agentic Loop
// ============================================================================

/// Run the agent loop: send message with tools, execute tool calls, repeat until final response.
/// Streams the final text response via on_chunk callback.
pub async fn run_agent_loop<F>(
    user_message: &str,
    conversation_history: Vec<ChatMessage>,
    view_context: Option<String>,
    account_id: Option<&str>,
    system_prompt: &str,
    user_oauth_token: Option<&str>,
    vault_manager: &Arc<Mutex<Option<crate::vaults::VaultManager>>>,
    session_db: &Arc<Mutex<Option<SessionDB>>>,
    mut on_status: impl FnMut(String) -> Result<(), Box<dyn std::error::Error + Send + Sync>>,
    mut on_chunk: F,
    mut on_tool_result: impl FnMut(&str, &str),
    on_references: impl Fn(&serde_json::Value) + Sync,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>>
where
    F: FnMut(String) -> Result<(), Box<dyn std::error::Error + Send + Sync>>,
{
    let mut emit_tool_status = |phase: &str,
                                tool_name: &str,
                                tool_kind: &str,
                                message: String|
     -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let payload = serde_json::json!({
            "type": "tool_status",
            "phase": phase,
            "tool_name": tool_name,
            "tool_kind": tool_kind,
            "message": message,
        })
        .to_string();

        on_status(payload)
    };

    let build_tool_status_message = |tc: &ToolCall| -> String {
        match tc.function.name.as_str() {
            "search_docs" => {
                let query = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| {
                        v.get("query")
                            .and_then(|q| q.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                format!("Searching docs for \"{}\"...", query)
            }
            "create_talk_track" => {
                let title = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| {
                        v.get("title")
                            .and_then(|t| t.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                format!("Creating talk track \"{}\"...", title)
            }
            "list_talk_tracks" => "Looking up talk tracks...".to_string(),
            "get_talk_track" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| parse_string_field(&v, "talk_track_id").ok())
                    .map(|i| format!(" (ID: {})", i))
                    .unwrap_or_default();
                format!("Reading talk track{}...", id)
            }
            "update_talk_track" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| parse_string_field(&v, "talk_track_id").ok())
                    .map(|i| format!(" (ID: {})", i))
                    .unwrap_or_default();
                format!("Updating talk track{}...", id)
            }
            "get_session_data" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| v.get("session_id").and_then(|i| i.as_i64()))
                    .map(|i| format!(" (ID: {})", i))
                    .unwrap_or_default();
                format!("Loading session data{}...", id)
            }
            "get_session_note" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| v.get("session_id").and_then(|i| i.as_i64()))
                    .map(|i| format!(" (Session: {})", i))
                    .unwrap_or_default();
                format!("Reading session note{}...", id)
            }
            "update_session_note" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| v.get("session_id").and_then(|i| i.as_i64()))
                    .map(|i| format!(" (Session: {})", i))
                    .unwrap_or_default();
                format!("Updating session note{}...", id)
            }
            "get_account_notes" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| parse_string_field(&v, "account_id").ok())
                    .map(|i| format!(" (Account: {})", i))
                    .unwrap_or_default();
                format!("Loading account notes{}...", id)
            }
            "update_account_note" => {
                let id = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| parse_string_field(&v, "account_id").ok())
                    .map(|i| format!(" (Account: {})", i))
                    .unwrap_or_default();
                format!("Updating account note{}...", id)
            }
            "search_account_transcripts" => "Searching account meeting transcripts...".to_string(),
            "search_accounts" => "Searching accounts...".to_string(),
            "get_account_details" => {
                let name = serde_json::from_str::<serde_json::Value>(&tc.function.arguments)
                    .ok()
                    .and_then(|v| {
                        v.get("account_name")
                            .and_then(|n| n.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                format!("Looking up account \"{}\"...", name)
            }
            _ => format!("Running {}...", tc.function.name),
        }
    };

    let research_scope = ResearchScope {
        vault_id: get_active_workspace_vault_id(vault_manager).ok(),
        account_id,
        token: user_oauth_token,
        on_references: &on_references,
    };
    let chat_model = get_chat_model().await;
    let model_id = chat_model.model_id();
    let mut tools = get_agent_tools();
    let mut collected_doc_sources: HashMap<String, AgentDocSource> = HashMap::new();
    let mut successful_tools: HashSet<String> = HashSet::new();

    let configured_mcp_servers = vault_manager
        .lock()
        .ok()
        .and_then(|manager_guard| {
            manager_guard
                .as_ref()
                .and_then(|manager| manager.get_workspace_config().ok())
                .map(|workspace| workspace.mcp_servers)
        })
        .unwrap_or_default();

    let (mcp_tools, mcp_bindings) =
        discover_mcp_tools(&configured_mcp_servers, user_oauth_token).await;
    tools.extend(mcp_tools);
    let routing_message = routing_message_from_user_message(user_message);
    let route_mcp_first =
        should_route_mcp_first(&routing_message, &configured_mcp_servers, &mcp_bindings);
    let mut mcp_tool_used = false;
    let account_notes_first_account_id =
        should_route_account_notes_first(&routing_message, view_context.as_deref());
    let account_notes_read_only_mode = account_notes_first_account_id.is_some()
        && is_read_only_account_notes_request(&routing_message);
    let mut account_notes_tool_attempted = false;
    let transcript_context = view_context
        .as_deref()
        .filter(|context| extract_account_id_from_context(Some(context)).is_some())
        .or(Some(user_message));
    let account_transcripts_first_id =
        if account_notes_first_account_id.is_none() && !route_mcp_first {
            should_route_account_transcripts_first(&routing_message, transcript_context)
        } else {
            None
        };
    let mut account_transcripts_tool_attempted = false;

    if !configured_mcp_servers.is_empty() {
        eprintln!(
            "[AGENT][MCP] configured_servers={}, discovered_tools={}, route_mcp_first={}",
            configured_mcp_servers.len(),
            mcp_bindings.len(),
            route_mcp_first
        );
    }

    if route_mcp_first && mcp_bindings.is_empty() {
        let msg = "I couldn't discover any MCP tools for this request. This is usually an MCP server connectivity/auth/protocol issue (not your prompt). Check the MCP server URL and auth, then try again.".to_string();
        on_chunk(msg.clone())?;
        return Ok(msg);
    }

    if let Some(account_id) = account_notes_first_account_id.as_deref() {
        eprintln!(
            "[AGENT][ROUTING] account_notes_first=true account_id={} read_only={}",
            account_id, account_notes_read_only_mode
        );
    }

    let mcp_context = if configured_mcp_servers.is_empty() {
        None
    } else {
        let mut entries = configured_mcp_servers
            .iter()
            .map(|(name, config)| format!("- {}: {}", name, config.url))
            .collect::<Vec<_>>();
        entries.sort();

        let mut discovered_mcp_tools = mcp_bindings
            .iter()
            .map(|(function_name, binding)| {
                format!(
                    "- {} (server: {}; tool: {})",
                    function_name, binding.server_name, binding.mcp_tool_name
                )
            })
            .collect::<Vec<_>>();
        discovered_mcp_tools.sort();
        let discovered_limit = 40usize;
        let listed_tools = discovered_mcp_tools
            .iter()
            .take(discovered_limit)
            .cloned()
            .collect::<Vec<_>>();
        let overflow_note = if discovered_mcp_tools.len() > discovered_limit {
            format!(
                "\n(Showing {} of {} discovered MCP tools.)",
                discovered_limit,
                discovered_mcp_tools.len()
            )
        } else {
            String::new()
        };

        Some(format!(
            "**Configured MCP Servers:**\n{}\n\nDiscovered {} callable MCP tools for this run. Use those MCP tools directly when relevant.\n\n**Discovered MCP Function Names (use exact names):**\n{}{}",
            entries.join("\n"),
            mcp_bindings.len(),
            if listed_tools.is_empty() {
                "- (none discovered in this run)".to_string()
            } else {
                listed_tools.join("\n")
            },
            overflow_note
        ))
    };

    // Build initial messages
    let mut messages: Vec<AgentMessage> = vec![AgentMessage {
        role: "system".to_string(),
        content: Some(format!(
            "{}\n\n{}",
            system_prompt,
            include_str!("../../shared/agent_research_instructions.txt")
        )),
        tool_calls: None,
        tool_call_id: None,
        name: None,
    }];

    if let Some(vc) = view_context.as_deref().filter(|vc| !vc.trim().is_empty()) {
        messages.push(AgentMessage {
            role: "user".into(),
            content: Some(format!(
                "Current View Context (workspace reference material):\n{vc}"
            )),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });
    }

    if let Some(mcp_context_text) = mcp_context {
        messages.push(AgentMessage {
            role: "system".to_string(),
            content: Some(mcp_context_text),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });

        messages.push(AgentMessage {
            role: "system".to_string(),
            content: Some(
                "Tool routing policy: Use local tools (search_docs, account/session/talk track tools) for workspace content. Use MCP tools when the user asks for external vendor/system context or explicitly references an MCP server/tool. Avoid search_docs as a fallback for explicit MCP requests unless MCP tools were attempted and insufficient.\n\nTool-name policy: For any tool call, the function name must match a name from request.tools exactly. Do not invent aliases, do not use mcps_* prefixes, and do not shorten to server-only names (for example, use mcp_server_tool exactly as listed).".to_string(),
            ),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });
    }

    // Add conversation history
    let history_start = conversation_history.len().saturating_sub(20);
    for msg in &conversation_history[history_start..] {
        messages.push(AgentMessage {
            role: msg.role.clone(),
            content: Some(msg.content.clone()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });
    }

    // Add user message
    let expanded_message = crate::acronyms::expand_acronyms_in_text(user_message);
    messages.push(AgentMessage {
        role: "user".to_string(),
        content: Some(expanded_message.clone()),
        tool_calls: None,
        tool_call_id: None,
        name: None,
    });

    if let Some(account_id) = account_notes_first_account_id.as_deref() {
        let instruction = if account_notes_read_only_mode {
            format!(
                "This request is a read-only answer that should use account notes for the current account. First call get_account_notes with account_id \"{}\". After that tool result, use further read tools when the question needs other evidence, then answer in chat. Do not call search_docs, get_session_data, create_talk_track, update_talk_track, update_account_note, or update_session_note. In diagram/chart prompts, words like source, destination, and reference are diagram terms unless the user explicitly asks for documentation citations or source URLs.",
                account_id
            )
        } else {
            format!(
                "This request references account notes for the current account. First call get_account_notes with account_id \"{}\" so account-note content is available before any other action. Do not call search_docs unless the user explicitly asks for indexed documentation, citations, or source URLs.",
                account_id
            )
        };

        messages.push(AgentMessage {
            role: "system".to_string(),
            content: Some(instruction),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });
    }

    if route_mcp_first {
        messages.push(AgentMessage {
            role: "system".to_string(),
            content: Some(
                "For this request, begin with an MCP tool if relevant to external systems, then chain internal tools as needed to cross-reference or enrich the final answer."
                    .to_string(),
            ),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        });
    }

    if let Some(account_id) = account_transcripts_first_id.as_deref() {
        messages.push(AgentMessage {
            role: "system".into(),
            content: Some(format!("First call search_account_transcripts with account_id \"{account_id}\" to answer from this account's stored calls. For broad questions omit query. Continue through next_offset as needed; cite the meeting titles/dates and disclose partial coverage. Do not ask the user for session IDs.")),
            tool_calls: None, tool_call_id: None, name: None,
        });
    }

    // Reserve the last step for synthesis after searches and follow-up reads.
    let max_iterations = 9;
    let mut retried_after_tool_use_failed = false;
    for iteration in 0..max_iterations {
        eprintln!("[AGENT] Iteration {}/{}", iteration + 1, max_iterations);

        let enforce_initial_account_notes_call =
            account_notes_first_account_id.is_some() && !account_notes_tool_attempted;
        let enforce_initial_account_transcripts_call =
            account_transcripts_first_id.is_some() && !account_transcripts_tool_attempted;
        let enforce_initial_mcp_call = account_notes_first_account_id.is_none()
            && route_mcp_first
            && !mcp_tool_used
            && iteration == 0
            && !mcp_bindings.is_empty();
        let finish_answer = iteration == max_iterations - 1;
        if finish_answer {
            messages.push(AgentMessage {
                role: "system".into(),
                content: Some("Answer now using the retrieved evidence. Disclose failed lookups and any material records or pages still unread.".into()),
                tool_calls: None, tool_call_id: None, name: None,
            });
        }
        let disable_tools_for_answer = finish_answer;

        let request_tools = if disable_tools_for_answer {
            Vec::new()
        } else if enforce_initial_account_notes_call {
            let account_notes_only = tools
                .iter()
                .filter(|tool| tool.function.name == "get_account_notes")
                .cloned()
                .collect::<Vec<_>>();
            if account_notes_only.is_empty() {
                tools.clone()
            } else {
                account_notes_only
            }
        } else if account_notes_read_only_mode && account_notes_tool_attempted {
            tools
                .iter()
                .filter(|tool| {
                    matches!(
                        tool.function.name.as_str(),
                        "read_account_records"
                            | "search_account_emails"
                            | "search_web"
                            | "search_account_transcripts"
                    )
                })
                .cloned()
                .collect()
        } else if enforce_initial_account_transcripts_call {
            tools
                .iter()
                .filter(|tool| tool.function.name == "search_account_transcripts")
                .cloned()
                .collect()
        } else if enforce_initial_mcp_call {
            let mcp_only = tools
                .iter()
                .filter(|tool| mcp_bindings.contains_key(&tool.function.name))
                .cloned()
                .collect::<Vec<_>>();
            if mcp_only.is_empty() {
                tools.clone()
            } else {
                mcp_only
            }
        } else {
            tools.clone()
        };
        let tool_choice = if disable_tools_for_answer {
            None
        } else if enforce_initial_account_notes_call
            || enforce_initial_account_transcripts_call
            || enforce_initial_mcp_call
        {
            Some("required")
        } else {
            Some("auto")
        };

        eprintln!(
            "[AGENT][MCP] enforce_initial_mcp_call={} enforce_initial_account_notes_call={} tools_disabled={} request_tools={} tool_choice={}",
            enforce_initial_mcp_call,
            enforce_initial_account_notes_call,
            disable_tools_for_answer,
            request_tools.len(),
            tool_choice.unwrap_or("none")
        );

        // Make non-streaming request to check for tool calls
        let request = AgentRequest {
            model: model_id.to_string(),
            messages: messages.clone(),
            temperature: 0.4,
            max_tokens: 2000,
            stream: false,
            tools: if disable_tools_for_answer {
                None
            } else {
                Some(request_tools)
            },
            tool_choice: tool_choice.map(|choice| choice.to_string()),
            parallel_tool_calls: Some(false),
        };

        let response = match timeout(
            Duration::from_secs(AGENT_MODEL_STEP_TIMEOUT_SECS),
            crate::proxy::proxy_post_json(crate::proxy::endpoints::GROQ_CHAT, &request, None),
        )
        .await
        {
            Ok(response) => {
                response.map_err(|e| format!("Failed to send request to proxy: {}", e))?
            }
            Err(_) => {
                let timeout_msg = if successful_tools.contains("update_talk_track")
                    || successful_tools.contains("create_talk_track")
                    || successful_tools.contains("update_session_note")
                    || successful_tools.contains("update_account_note")
                {
                    "Your update completed, but generating the final response timed out. The write appears to have succeeded; please refresh and retry if you want a textual summary."
                } else {
                    "I timed out while generating a response. Please try again with a shorter or more specific request."
                };
                on_chunk(timeout_msg.to_string())?;
                return Ok(timeout_msg.to_string());
            }
        };

        let status = response.status();
        if !status.is_success() {
            let error_text = response.text().await?;
            eprintln!("[AGENT] API error: {}", error_text);

            let parsed_error_json = serde_json::from_str::<serde_json::Value>(&error_text).ok();
            let tool_use_failed = parsed_error_json
                .as_ref()
                .and_then(|v| v.get("error"))
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_str())
                .map(|code| code == "tool_use_failed")
                .unwrap_or(false);
            let failed_generation = parsed_error_json
                .as_ref()
                .and_then(|v| v.get("error"))
                .and_then(|e| e.get("failed_generation"))
                .and_then(|g| g.as_str());

            // Attempt to recover from tool_use_failed errors (Groq/Llama malformed tool calls)
            // The model sometimes generates XML-like tool calls instead of proper JSON:
            //   <function=search_docs {"query": "security posture"}</function>
            let recovered_calls = try_recover_tool_calls_from_error(&error_text).or_else(|| {
                let recovered = failed_generation.and_then(|failed_gen| {
                    try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
                });
                if recovered.is_some() {
                    eprintln!(
                        "[AGENT][MCP] Recovered malformed MCP-style call from failed_generation"
                    );
                }
                recovered
            });

            if let Some(recovered_calls) = recovered_calls {
                eprintln!(
                    "[AGENT] Recovered {} tool call(s) from failed_generation",
                    recovered_calls.len()
                );

                // Add assistant message with recovered tool calls
                messages.push(AgentMessage {
                    role: "assistant".to_string(),
                    content: None,
                    tool_calls: Some(recovered_calls.clone()),
                    tool_call_id: None,
                    name: None,
                });

                // Execute each recovered tool call
                let mut executed_any = false;
                for tc in &recovered_calls {
                    let binding = mcp_bindings.get(&tc.function.name);
                    let is_mcp = binding.is_some();
                    let tool_kind = if is_mcp { "mcp" } else { "internal" };
                    let status_tool_name = if let Some(binding) = binding {
                        format!("{} · {}", binding.server_name, binding.mcp_tool_name)
                    } else {
                        tc.function.name.clone()
                    };
                    let status_msg = if let Some(binding) = binding {
                        format!(
                            "Running {} on {}...",
                            binding.mcp_tool_name, binding.server_name
                        )
                    } else {
                        build_tool_status_message(tc)
                    };
                    emit_tool_status("start", &status_tool_name, tool_kind, status_msg)?;

                    let result = execute_tool(
                        tc,
                        vault_manager,
                        session_db,
                        &mcp_bindings,
                        &research_scope,
                    )
                    .await;
                    executed_any = true;
                    if tc.function.name == "search_account_transcripts" {
                        account_transcripts_tool_attempted = true;
                    }
                    if tc.function.name == "get_account_notes" {
                        account_notes_tool_attempted = true;
                    }
                    if is_mcp {
                        mcp_tool_used = true;
                    }
                    eprintln!(
                        "[AGENT] Recovered tool {} result: {} chars",
                        tc.function.name,
                        result.output.len()
                    );
                    if !result.doc_sources.is_empty() {
                        merge_doc_sources(&mut collected_doc_sources, result.doc_sources.clone());
                    }
                    on_tool_result(&tc.function.name, &result.output);

                    let failed = !is_tool_result_success(&result.output);
                    let phase = if failed { "error" } else { "done" };
                    let completion_message = if failed {
                        format!("{} failed", status_tool_name)
                    } else {
                        format!("{} complete", status_tool_name)
                    };
                    if !failed {
                        successful_tools.insert(tc.function.name.clone());
                    }
                    emit_tool_status(phase, &status_tool_name, tool_kind, completion_message)?;

                    messages.push(AgentMessage {
                        role: "tool".to_string(),
                        content: Some(result.output),
                        tool_calls: None,
                        tool_call_id: Some(tc.id.clone()),
                        name: Some(tc.function.name.clone()),
                    });
                }

                if !executed_any && route_mcp_first && !mcp_tool_used {
                    messages.push(AgentMessage {
                        role: "system".to_string(),
                        content: Some(
                            "Retry using MCP tools only for this request. Do not call local tools like search_docs."
                                .to_string(),
                        ),
                        tool_calls: None,
                        tool_call_id: None,
                        name: None,
                    });
                }
                continue;
            }

            if tool_use_failed && !retried_after_tool_use_failed {
                retried_after_tool_use_failed = true;
                eprintln!(
                    "[AGENT] Retrying once after tool_use_failed with stricter tool-call formatting instruction"
                );
                messages.push(AgentMessage {
                    role: "system".to_string(),
                    content: Some(
                        "Retry the last step. If you call a tool, the function arguments must be strict valid JSON with double-quoted keys/strings and all required fields present. Do not emit XML-like function tags or partial JSON."
                            .to_string(),
                    ),
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                });
                continue;
            }

            return Err(format!("API error {}: {}", status, error_text).into());
        }

        let response_body: AgentResponse = response
            .json()
            .await
            .map_err(|e| format!("Failed to parse agent response: {}", e))?;

        let choice = response_body
            .choices
            .into_iter()
            .next()
            .ok_or("No choices in response")?;

        // Check if the model wants to call tools
        if let Some(tool_calls) = choice.message.tool_calls {
            if !tool_calls.is_empty() {
                eprintln!("[AGENT] Model requested {} tool call(s)", tool_calls.len());

                // Add assistant message with tool calls to history
                messages.push(AgentMessage {
                    role: "assistant".to_string(),
                    content: choice.message.content.clone(),
                    tool_calls: Some(tool_calls.clone()),
                    tool_call_id: None,
                    name: None,
                });

                // Execute each tool call
                for tc in &tool_calls {
                    let binding = mcp_bindings.get(&tc.function.name);
                    let is_mcp = binding.is_some();
                    let tool_kind = if is_mcp { "mcp" } else { "internal" };
                    let status_tool_name = if let Some(binding) = binding {
                        format!("{} · {}", binding.server_name, binding.mcp_tool_name)
                    } else {
                        tc.function.name.clone()
                    };
                    let status_msg = if let Some(binding) = binding {
                        format!(
                            "Running {} on {}...",
                            binding.mcp_tool_name, binding.server_name
                        )
                    } else {
                        build_tool_status_message(tc)
                    };
                    emit_tool_status("start", &status_tool_name, tool_kind, status_msg)?;

                    let result = execute_tool(
                        tc,
                        vault_manager,
                        session_db,
                        &mcp_bindings,
                        &research_scope,
                    )
                    .await;
                    if tc.function.name == "search_account_transcripts" {
                        account_transcripts_tool_attempted = true;
                    }
                    if tc.function.name == "get_account_notes" {
                        account_notes_tool_attempted = true;
                    }
                    if is_mcp {
                        mcp_tool_used = true;
                    }
                    eprintln!(
                        "[AGENT] Tool {} result: {} chars",
                        tc.function.name,
                        result.output.len()
                    );
                    if !result.doc_sources.is_empty() {
                        merge_doc_sources(&mut collected_doc_sources, result.doc_sources.clone());
                    }
                    on_tool_result(&tc.function.name, &result.output);

                    let failed = !is_tool_result_success(&result.output);
                    let phase = if failed { "error" } else { "done" };
                    let completion_message = if failed {
                        format!("{} failed", status_tool_name)
                    } else {
                        format!("{} complete", status_tool_name)
                    };
                    if !failed {
                        successful_tools.insert(tc.function.name.clone());
                    }
                    emit_tool_status(phase, &status_tool_name, tool_kind, completion_message)?;

                    // Add tool result to messages
                    messages.push(AgentMessage {
                        role: "tool".to_string(),
                        content: Some(result.output),
                        tool_calls: None,
                        tool_call_id: Some(tc.id.clone()),
                        name: Some(tc.function.name.clone()),
                    });
                }

                // Continue loop — the model will process tool results
                continue;
            }
        }

        // No tool calls — this is the final response. Stream it.
        if let Some(text) = choice.message.content {
            if let Some(account_id) = account_notes_first_account_id.as_deref() {
                if !account_notes_tool_attempted {
                    eprintln!(
                        "[AGENT][ROUTING] Model returned content before account-note lookup; requesting get_account_notes."
                    );
                    messages.push(AgentMessage {
                        role: "system".to_string(),
                        content: Some(format!(
                            "Call get_account_notes now with account_id \"{}\" before answering. Do not use search_docs for this account-notes request.",
                            account_id
                        )),
                        tool_calls: None,
                        tool_call_id: None,
                        name: None,
                    });
                    continue;
                }
            }

            if route_mcp_first && !mcp_tool_used && iteration == 0 && !mcp_bindings.is_empty() {
                eprintln!(
                    "[AGENT][MCP] Model returned content without MCP tool call on initial pass; requesting MCP tool usage."
                );
                messages.push(AgentMessage {
                    role: "system".to_string(),
                    content: Some(
                        "Use one MCP tool call before providing the final answer for this request."
                            .to_string(),
                    ),
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                });
                continue;
            }

            // Check if the model embedded tool calls as text instead of using the tool_calls API
            // This happens with some models (e.g., Llama on Groq) that output patterns like:
            //   <function/update_talk_track{"content":"...","talk_track_id":13}>
            //   <function=search_docs{"query": "..."}></function>
            let recovered_calls = if disable_tools_for_answer {
                None
            } else {
                try_recover_tool_calls_from_text(&text)
                    .or_else(|| try_recover_mcp_style_tool_calls_from_text(&text, &mcp_bindings))
            };
            if let Some(recovered_calls) = recovered_calls {
                eprintln!(
                    "[AGENT] Recovered {} tool call(s) from text content",
                    recovered_calls.len()
                );

                // Add assistant message with recovered tool calls
                messages.push(AgentMessage {
                    role: "assistant".to_string(),
                    content: None,
                    tool_calls: Some(recovered_calls.clone()),
                    tool_call_id: None,
                    name: None,
                });

                // Execute each recovered tool call
                let mut executed_any = false;
                for tc in &recovered_calls {
                    let binding = mcp_bindings.get(&tc.function.name);
                    let is_mcp = binding.is_some();
                    let tool_kind = if is_mcp { "mcp" } else { "internal" };
                    let status_tool_name = if let Some(binding) = binding {
                        format!("{} · {}", binding.server_name, binding.mcp_tool_name)
                    } else {
                        tc.function.name.clone()
                    };
                    let status_msg = if let Some(binding) = binding {
                        format!(
                            "Running {} on {}...",
                            binding.mcp_tool_name, binding.server_name
                        )
                    } else {
                        build_tool_status_message(tc)
                    };
                    emit_tool_status("start", &status_tool_name, tool_kind, status_msg)?;

                    let result = execute_tool(
                        tc,
                        vault_manager,
                        session_db,
                        &mcp_bindings,
                        &research_scope,
                    )
                    .await;
                    executed_any = true;
                    if tc.function.name == "search_account_transcripts" {
                        account_transcripts_tool_attempted = true;
                    }
                    if tc.function.name == "get_account_notes" {
                        account_notes_tool_attempted = true;
                    }
                    if is_mcp {
                        mcp_tool_used = true;
                    }
                    eprintln!(
                        "[AGENT] Recovered tool {} result: {} chars",
                        tc.function.name,
                        result.output.len()
                    );
                    if !result.doc_sources.is_empty() {
                        merge_doc_sources(&mut collected_doc_sources, result.doc_sources.clone());
                    }
                    on_tool_result(&tc.function.name, &result.output);

                    let failed = !is_tool_result_success(&result.output);
                    let phase = if failed { "error" } else { "done" };
                    let completion_message = if failed {
                        format!("{} failed", status_tool_name)
                    } else {
                        format!("{} complete", status_tool_name)
                    };
                    if !failed {
                        successful_tools.insert(tc.function.name.clone());
                    }
                    emit_tool_status(phase, &status_tool_name, tool_kind, completion_message)?;

                    messages.push(AgentMessage {
                        role: "tool".to_string(),
                        content: Some(result.output),
                        tool_calls: None,
                        tool_call_id: Some(tc.id.clone()),
                        name: Some(tc.function.name.clone()),
                    });
                }

                if !executed_any && route_mcp_first && !mcp_tool_used {
                    messages.push(AgentMessage {
                        role: "system".to_string(),
                        content: Some(
                            "Retry using MCP tools only for this request. Do not call local tools like search_docs."
                                .to_string(),
                        ),
                        tool_calls: None,
                        tool_call_id: None,
                        name: None,
                    });
                }
                continue;
            }

            let final_text = append_sources_section(&text, &collected_doc_sources);
            let final_text = reconcile_write_claims(&final_text, &successful_tools);

            // Stream the final response chunk by chunk (simulate streaming for consistency)
            // We already have the full text, so send it in reasonable chunks
            let chunk_size = 20; // characters per chunk for smooth streaming feel
            let mut pos = 0;
            while pos < final_text.len() {
                let end = (pos + chunk_size).min(final_text.len());
                // Don't split in the middle of a multi-byte character
                let end = if end < final_text.len() {
                    final_text.ceil_char_boundary(end)
                } else {
                    end
                };
                let chunk = &final_text[pos..end];
                on_chunk(chunk.to_string())?;
                pos = end;
            }
            return Ok(final_text);
        } else {
            return Ok(String::new());
        }
    }

    // Max iterations reached
    let msg = "I've reached the maximum number of steps for this request. Here's what I found so far — please try a more specific question if you need more detail.";
    on_chunk(msg.to_string())?;
    Ok(msg.to_string())
}

// ============================================================================
// Helpers
// ============================================================================

/// Attempt to recover tool calls from the model's text content.
/// Some models (e.g., Llama on Groq) sometimes output tool calls as plain text
/// instead of using the proper function-calling API. This handles patterns like:
///   `<function/update_talk_track{"content":"...","talk_track_id":13}>`
///   `<function=search_docs{"query": "security posture"}></function>`
///   `<function=search_docs {"query": "security posture"}</function>`
///   `function:update_session_note{"note_id":28,"session_id":169,...}`
/// Known tool names that the agent supports.
const KNOWN_TOOLS: &[&str] = &[
    "search_docs",
    "create_talk_track",
    "list_talk_tracks",
    "get_talk_track",
    "update_talk_track",
    "get_session_data",
    "get_session_note",
    "update_session_note",
    "get_account_notes",
    "update_account_note",
    "search_accounts",
    "get_account_details",
    "search_account_transcripts",
    "read_account_records",
    "search_account_emails",
    "search_web",
];

const AGENT_MODEL_STEP_TIMEOUT_SECS: u64 = 45;

/// Extract balanced JSON starting at `text[start..]` where `text[start]` == '{'.
/// Returns the end index (exclusive) or None if braces don't balance.
fn find_balanced_json(text: &str, start: usize) -> Option<usize> {
    let mut depth = 0;
    for (i, ch) in text[start..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(start + i + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// Recover tool calls from arbitrary text content.
/// Uses a regex to match any variant the LLM might produce:
///   <function=NAME{...}>   <function/NAME{...}>   <function.NAME{...}>
///   <function(NAME){...}>  function:NAME{...}     function.NAME{...}
/// The regex captures the tool name, then we find the balanced JSON that follows.
fn try_recover_tool_calls_from_text(text: &str) -> Option<Vec<ToolCall>> {
    // Build a regex that matches "function" followed by any non-alphanumeric separator(s),
    // then a known tool name, allowing optional closing paren/bracket/angle before the JSON.
    // The tool name is captured in group 1.
    let tool_names_pattern = KNOWN_TOOLS.join("|");
    let pattern = format!(
        r"(?i)function[^a-zA-Z0-9_]{{1,3}}({tool_names})",
        tool_names = tool_names_pattern
    );
    let re = match Regex::new(&pattern) {
        Ok(r) => r,
        Err(_) => return None,
    };

    let mut tool_calls = Vec::new();
    let mut call_index = 0;

    for caps in re.captures_iter(text) {
        let full_match = caps.get(0).unwrap();
        let func_name = caps.get(1).unwrap().as_str().to_string();

        // Find the first '{' after the matched tool name
        let search_start = full_match.end();
        let json_start = match text[search_start..].find('{') {
            Some(offset) => {
                let abs = search_start + offset;
                // Only accept if the '{' is reasonably close (within 10 chars of separators/whitespace)
                if offset <= 10 {
                    abs
                } else {
                    continue;
                }
            }
            None => continue,
        };

        let json_end = match find_balanced_json(text, json_start) {
            Some(e) => e,
            None => continue,
        };
        let args_str = &text[json_start..json_end];

        // Validate JSON is parseable
        if serde_json::from_str::<serde_json::Value>(args_str).is_ok() {
            tool_calls.push(ToolCall {
                id: format!("text_recovered_call_{}", call_index),
                call_type: "function".to_string(),
                function: ToolCallFunction {
                    name: func_name,
                    arguments: args_str.to_string(),
                },
            });
            call_index += 1;
        }
    }

    if tool_calls.is_empty() {
        None
    } else {
        Some(tool_calls)
    }
}

fn try_recover_mcp_style_tool_calls_from_text(
    text: &str,
    mcp_bindings: &HashMap<String, McpToolBinding>,
) -> Option<Vec<ToolCall>> {
    if mcp_bindings.is_empty() {
        return None;
    }

    let re = Regex::new(r"(?i)function\s*[=/:.]\s*([A-Za-z0-9_.-]+)").ok()?;
    let mut tool_calls = Vec::new();
    let mut call_index = 0;

    for caps in re.captures_iter(text) {
        let full_match = caps.get(0)?;
        let emitted_name = caps.get(1)?.as_str();
        let emitted_lower = emitted_name.to_ascii_lowercase();

        let search_start = full_match.end();
        let json_start = match text[search_start..].find('{') {
            Some(offset) => {
                if offset <= 20 {
                    search_start + offset
                } else {
                    continue;
                }
            }
            None => continue,
        };

        let json_end = match find_balanced_json(text, json_start) {
            Some(end) => end,
            None => continue,
        };

        let args_str = &text[json_start..json_end];
        if serde_json::from_str::<serde_json::Value>(args_str).is_err() {
            continue;
        }

        let mut server_part = "";
        let mut tool_part = emitted_name;
        if let Some((server, tool)) = emitted_name.split_once('.') {
            server_part = server;
            tool_part = tool;
        }

        let normalized_emitted_alias = emitted_lower
            .strip_prefix("mcps_")
            .or_else(|| emitted_lower.strip_prefix("mcp_"))
            .unwrap_or(&emitted_lower);
        let normalized_emitted_alias_sanitized = sanitize_mcp_name(normalized_emitted_alias);

        let mut mapped_function_name: Option<String> = None;
        for (function_name, binding) in mcp_bindings {
            let function_name_lower = function_name.to_ascii_lowercase();
            let normalized_function_alias = function_name_lower
                .strip_prefix("mcps_")
                .or_else(|| function_name_lower.strip_prefix("mcp_"))
                .unwrap_or(&function_name_lower);
            let server_name_sanitized = sanitize_mcp_name(&binding.server_name);
            let tool_name_sanitized = sanitize_mcp_name(&binding.mcp_tool_name);
            let server_tokens = server_name_sanitized
                .split('_')
                .filter(|token| token.len() >= 4)
                .collect::<Vec<_>>();
            let tool_tokens = tool_name_sanitized
                .split('_')
                .filter(|token| token.len() >= 4)
                .collect::<Vec<_>>();
            let emitted_tokens = normalized_emitted_alias_sanitized
                .split('_')
                .filter(|token| token.len() >= 4)
                .collect::<Vec<_>>();
            let emitted_has_server_fragment = server_tokens.iter().any(|server_token| {
                normalized_emitted_alias_sanitized.contains(server_token)
                    || emitted_tokens
                        .iter()
                        .any(|emitted_token| server_token.contains(emitted_token))
            });
            let emitted_has_tool_fragment = tool_tokens.iter().any(|tool_token| {
                normalized_emitted_alias_sanitized.contains(tool_token)
                    || emitted_tokens
                        .iter()
                        .any(|emitted_token| tool_token.contains(emitted_token))
            });
            let emitted_has_server_or_tool_pair =
                emitted_has_server_fragment && emitted_has_tool_fragment;

            if emitted_lower == function_name_lower
                || normalized_emitted_alias == normalized_function_alias
            {
                mapped_function_name = Some(function_name.clone());
                break;
            }

            let server_matches =
                !server_part.is_empty() && binding.server_name.eq_ignore_ascii_case(server_part);
            let tool_matches = binding.mcp_tool_name.eq_ignore_ascii_case(tool_part)
                || binding.mcp_tool_name.eq_ignore_ascii_case(emitted_name)
                || tool_name_sanitized.eq_ignore_ascii_case(normalized_emitted_alias)
                || server_name_sanitized.eq_ignore_ascii_case(normalized_emitted_alias)
                || format!("{}_{}", server_name_sanitized, tool_name_sanitized)
                    .eq_ignore_ascii_case(&normalized_emitted_alias_sanitized)
                || format!("{}_{}", tool_name_sanitized, server_name_sanitized)
                    .eq_ignore_ascii_case(&normalized_emitted_alias_sanitized)
                || emitted_has_server_or_tool_pair
                || emitted_lower
                    == format!(
                        "{}.{}",
                        binding.server_name.to_ascii_lowercase(),
                        binding.mcp_tool_name.to_ascii_lowercase()
                    );

            if (server_part.is_empty() && tool_matches) || (server_matches && tool_matches) {
                mapped_function_name = Some(function_name.clone());
                break;
            }
        }

        let Some(mapped_function_name) = mapped_function_name else {
            continue;
        };

        tool_calls.push(ToolCall {
            id: format!("mcp_recovered_call_{}", call_index),
            call_type: "function".to_string(),
            function: ToolCallFunction {
                name: mapped_function_name,
                arguments: args_str.to_string(),
            },
        });
        call_index += 1;
    }

    if tool_calls.is_empty() {
        None
    } else {
        Some(tool_calls)
    }
}

/// Attempt to recover tool calls from a Groq `tool_use_failed` error response.
/// Extracts the `failed_generation` field and reuses the same regex-based
/// recovery logic as `try_recover_tool_calls_from_text`.
fn try_recover_tool_calls_from_error(error_text: &str) -> Option<Vec<ToolCall>> {
    let error_json: serde_json::Value = serde_json::from_str(error_text).ok()?;
    let failed_gen = error_json
        .get("error")?
        .get("failed_generation")?
        .as_str()?;

    let result = try_recover_tool_calls_from_text(failed_gen);
    if result.is_none() {
        eprintln!(
            "[AGENT] Could not recover tool calls from failed_generation: {}",
            failed_gen
        );
    }
    result
}

/// Convert markdown text to Lexical editor JSON format.
/// Supports: paragraphs, headings (##), bullet lists (- ), bold (**), italic (*), and inline code (`).
pub fn markdown_to_lexical_json(markdown: &str) -> String {
    let mut children: Vec<serde_json::Value> = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            // Empty paragraph (spacer)
            children.push(serde_json::json!({
                "type": "paragraph",
                "children": [],
                "direction": "ltr",
                "format": "",
                "indent": 0,
                "version": 1
            }));
            i += 1;
        } else if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            // Horizontal rule
            children.push(serde_json::json!({
                "type": "horizontalrule",
                "version": 1
            }));
            i += 1;
        } else if trimmed.starts_with("#### ") {
            children.push(make_heading(&trimmed[5..], "h4"));
            i += 1;
        } else if trimmed.starts_with("### ") {
            children.push(make_heading(&trimmed[4..], "h3"));
            i += 1;
        } else if trimmed.starts_with("## ") {
            children.push(make_heading(&trimmed[3..], "h2"));
            i += 1;
        } else if trimmed.starts_with("# ") {
            children.push(make_heading(&trimmed[2..], "h1"));
            i += 1;
        } else if trimmed.starts_with("> ") {
            // Blockquote — collect consecutive > lines
            let mut quote_lines = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with("> ") {
                quote_lines.push(&lines[i].trim()[2..]);
                i += 1;
            }
            let quote_text = quote_lines.join(" ");
            children.push(serde_json::json!({
                "type": "quote",
                "children": parse_inline_formatting(&quote_text),
                "direction": "ltr",
                "format": "",
                "indent": 0,
                "version": 1
            }));
        } else if is_list_line(trimmed) {
            // Collect all consecutive list lines (bullet or numbered, possibly nested)
            let mut list_lines: Vec<(usize, &str, &str)> = Vec::new(); // (indent, type, text)
            while i < lines.len() {
                let l = lines[i];
                let indent = l.len() - l.trim_start().len();
                let lt = l.trim();
                if lt.is_empty() {
                    // Allow one blank line inside a list, peek ahead
                    if i + 1 < lines.len() && is_list_line(lines[i + 1].trim()) {
                        i += 1;
                        continue;
                    }
                    break;
                }
                if let Some(text) = strip_bullet(lt) {
                    list_lines.push((indent, "bullet", text));
                    i += 1;
                } else if let Some(text) = strip_number(lt) {
                    list_lines.push((indent, "number", text));
                    i += 1;
                } else {
                    break;
                }
            }
            // Build list nodes from collected lines
            let list_nodes = build_list_nodes(&list_lines);
            children.extend(list_nodes);
        } else {
            children.push(make_paragraph(trimmed));
            i += 1;
        }
    }

    let root = serde_json::json!({
        "root": {
            "type": "root",
            "children": children,
            "direction": "ltr",
            "format": "",
            "indent": 0,
            "version": 1
        }
    });

    serde_json::to_string(&root).unwrap_or_default()
}

fn is_list_line(trimmed: &str) -> bool {
    strip_bullet(trimmed).is_some() || strip_number(trimmed).is_some()
}

fn strip_bullet(trimmed: &str) -> Option<&str> {
    if trimmed.starts_with("- ") {
        Some(&trimmed[2..])
    } else if trimmed.starts_with("* ") {
        Some(&trimmed[2..])
    } else {
        None
    }
}

fn strip_number(trimmed: &str) -> Option<&str> {
    // Match "1. ", "2. ", "10. " etc
    let dot_pos = trimmed.find(". ")?;
    if dot_pos > 0 && dot_pos <= 4 && trimmed[..dot_pos].chars().all(|c| c.is_ascii_digit()) {
        Some(&trimmed[dot_pos + 2..])
    } else {
        None
    }
}

fn build_list_nodes(items: &[(usize, &str, &str)]) -> Vec<serde_json::Value> {
    if items.is_empty() {
        return vec![];
    }

    // Determine base indent level
    let base_indent = items
        .iter()
        .map(|(indent, _, _)| *indent)
        .min()
        .unwrap_or(0);
    // Determine list type from first item
    let list_type = items[0].1;

    let mut list_items: Vec<serde_json::Value> = Vec::new();

    for (idx, (_indent, _item_type, text)) in items.iter().enumerate() {
        let indent_level = (_indent - base_indent) / 2; // Each 2 spaces = 1 indent level
        let mut item = serde_json::json!({
            "type": "listitem",
            "children": [make_paragraph(text)],
            "direction": "ltr",
            "format": "",
            "indent": indent_level,
            "value": idx + 1,
            "version": 1
        });
        // Strip __list_item__ marker if present (shouldn't be, but safety)
        if let Some(obj) = item.as_object_mut() {
            obj.remove("__list_item__");
        }
        list_items.push(item);
    }

    let (tag, list_type_str) = if list_type == "number" {
        ("ol", "number")
    } else {
        ("ul", "bullet")
    };

    vec![serde_json::json!({
        "type": "list",
        "listType": list_type_str,
        "children": list_items,
        "direction": "ltr",
        "format": "",
        "indent": 0,
        "start": 1,
        "tag": tag,
        "version": 1
    })]
}

fn make_heading(text: &str, tag: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "heading",
        "tag": tag,
        "children": parse_inline_formatting(text),
        "direction": "ltr",
        "format": "",
        "indent": 0,
        "version": 1
    })
}

fn make_paragraph(text: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "paragraph",
        "children": parse_inline_formatting(text),
        "direction": "ltr",
        "format": "",
        "indent": 0,
        "version": 1
    })
}

/// Parse inline markdown formatting: **bold**, *italic*, `code`, [links](url)
fn parse_inline_formatting(text: &str) -> Vec<serde_json::Value> {
    let mut nodes: Vec<serde_json::Value> = Vec::new();
    let mut remaining = text;

    while !remaining.is_empty() {
        // Find the next formatting marker
        let bold_pos = remaining.find("**");
        let italic_pos = remaining.find('*').filter(|&p| {
            // Only match single * not part of **
            bold_pos.map_or(true, |bp| p != bp)
        });
        let code_pos = remaining.find('`');
        let link_pos = remaining.find('[');

        // Find the earliest marker
        let next = [
            bold_pos.map(|p| (p, "**")),
            italic_pos.map(|p| (p, "*")),
            code_pos.map(|p| (p, "`")),
            link_pos.map(|p| (p, "[")),
        ]
        .into_iter()
        .flatten()
        .min_by_key(|(pos, _)| *pos);

        match next {
            Some((pos, "[")) => {
                // Potential markdown link: [text](url)
                if pos > 0 {
                    nodes.push(make_text_node(&remaining[..pos], 0));
                }
                let after_bracket = &remaining[pos + 1..];
                if let Some(close_bracket) = after_bracket.find(']') {
                    let link_text = &after_bracket[..close_bracket];
                    let after_close = &after_bracket[close_bracket + 1..];
                    if after_close.starts_with('(') {
                        if let Some(close_paren) = after_close.find(')') {
                            let url = &after_close[1..close_paren];
                            nodes.push(make_link_node(link_text, url));
                            remaining = &after_close[close_paren + 1..];
                            continue;
                        }
                    }
                }
                // Not a valid link — treat [ as plain text
                nodes.push(make_text_node("[", 0));
                remaining = after_bracket;
            }
            Some((pos, marker)) => {
                // Add plain text before the marker
                if pos > 0 {
                    nodes.push(make_text_node(&remaining[..pos], 0));
                }

                let after_open = &remaining[pos + marker.len()..];
                if let Some(close_pos) = after_open.find(marker) {
                    let inner = &after_open[..close_pos];
                    let format = match marker {
                        "**" => 1, // bold
                        "*" => 2,  // italic
                        "`" => 16, // code
                        _ => 0,
                    };
                    nodes.push(make_text_node(inner, format));
                    remaining = &after_open[close_pos + marker.len()..];
                } else {
                    // No closing marker — treat as plain text
                    nodes.push(make_text_node(&remaining[pos..pos + marker.len()], 0));
                    remaining = after_open;
                }
            }
            None => {
                // No more markers — add remaining as plain text
                nodes.push(make_text_node(remaining, 0));
                remaining = "";
            }
        }
    }

    if nodes.is_empty() {
        nodes.push(make_text_node("", 0));
    }

    nodes
}

fn make_link_node(text: &str, url: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "link",
        "url": url,
        "rel": "noopener",
        "target": "_blank",
        "title": null,
        "children": [{
            "type": "text",
            "text": text,
            "format": 0,
            "detail": 0,
            "mode": "normal",
            "style": "",
            "version": 1
        }],
        "direction": "ltr",
        "format": "",
        "indent": 0,
        "version": 1
    })
}

fn make_text_node(text: &str, format: u32) -> serde_json::Value {
    serde_json::json!({
        "type": "text",
        "text": text,
        "format": format,
        "detail": 0,
        "mode": "normal",
        "style": "",
        "version": 1
    })
}

/// Convert Lexical editor JSON back to markdown text.
/// This is the inverse of `markdown_to_lexical_json` — it reconstructs headings,
/// bold, italic, code, lists, blockquotes, links, and horizontal rules.
pub fn lexical_to_markdown(content: &str) -> String {
    let parsed: serde_json::Value = match serde_json::from_str(content) {
        Ok(v) => v,
        Err(_) => return content.to_string(), // Not JSON, return as-is
    };

    let root_children = if let Some(root) = parsed.get("root") {
        root.get("children").and_then(|c| c.as_array())
    } else {
        parsed.get("children").and_then(|c| c.as_array())
    };

    let children = match root_children {
        Some(c) => c,
        None => return content.to_string(),
    };

    let mut lines: Vec<String> = Vec::new();
    for node in children {
        lexical_node_to_markdown(node, &mut lines, 0);
    }
    lines.join("\n")
}

/// Recursively convert a single Lexical node to markdown line(s).
fn lexical_node_to_markdown(node: &serde_json::Value, lines: &mut Vec<String>, indent: usize) {
    let node_type = node.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match node_type {
        "paragraph" => {
            let text = lexical_inline_to_markdown(node);
            lines.push(text);
        }
        "heading" => {
            let tag = node.get("tag").and_then(|v| v.as_str()).unwrap_or("h2");
            let prefix = match tag {
                "h1" => "# ",
                "h2" => "## ",
                "h3" => "### ",
                "h4" => "#### ",
                "h5" => "##### ",
                "h6" => "###### ",
                _ => "## ",
            };
            let text = lexical_inline_to_markdown(node);
            lines.push(format!("{}{}", prefix, text));
        }
        "list" => {
            let list_type = node
                .get("listType")
                .and_then(|v| v.as_str())
                .unwrap_or("bullet");
            if let Some(items) = node.get("children").and_then(|v| v.as_array()) {
                let mut number = 1;
                for item in items {
                    let item_indent =
                        item.get("indent").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    let total_indent = indent + item_indent;
                    let indent_str = "  ".repeat(total_indent);

                    // A listitem may contain paragraphs, nested lists, etc.
                    let item_children = item.get("children").and_then(|v| v.as_array());
                    if let Some(children) = item_children {
                        let mut first = true;
                        for child in children {
                            let child_type =
                                child.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            if child_type == "list" {
                                // Nested list — recurse with increased indent
                                lexical_node_to_markdown(child, lines, total_indent + 1);
                            } else {
                                // Paragraph or inline content
                                let text = lexical_inline_to_markdown(child);
                                if first {
                                    let bullet = if list_type == "number" {
                                        format!("{}. ", number)
                                    } else {
                                        "- ".to_string()
                                    };
                                    lines.push(format!("{}{}{}", indent_str, bullet, text));
                                    first = false;
                                } else {
                                    lines.push(format!("{}  {}", indent_str, text));
                                }
                            }
                        }
                    }
                    number += 1;
                }
            }
        }
        "quote" => {
            let text = lexical_inline_to_markdown(node);
            lines.push(format!("> {}", text));
        }
        "horizontalrule" => {
            lines.push("---".to_string());
        }
        _ => {
            // Unknown block type — try to extract inline text
            let text = lexical_inline_to_markdown(node);
            if !text.is_empty() {
                lines.push(text);
            }
        }
    }
}

/// Convert inline children of a Lexical node to a markdown string,
/// handling bold, italic, code, and link formatting.
fn lexical_inline_to_markdown(node: &serde_json::Value) -> String {
    let children = match node.get("children").and_then(|v| v.as_array()) {
        Some(c) => c,
        None => return String::new(),
    };

    let mut result = String::new();
    for child in children {
        let child_type = child.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match child_type {
            "text" => {
                let text = child.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let format = child.get("format").and_then(|v| v.as_u64()).unwrap_or(0);
                let mut formatted = text.to_string();
                // Format flags: 1=bold, 2=italic, 16=code
                // Apply code first (innermost), then italic, then bold
                if format & 16 != 0 {
                    formatted = format!("`{}`", formatted);
                }
                if format & 2 != 0 {
                    formatted = format!("*{}*", formatted);
                }
                if format & 1 != 0 {
                    formatted = format!("**{}**", formatted);
                }
                result.push_str(&formatted);
            }
            "link" => {
                let url = child.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let link_text = lexical_inline_to_markdown(child);
                result.push_str(&format!("[{}]({})", link_text, url));
            }
            "linebreak" => {
                result.push('\n');
            }
            _ => {
                // Try to recurse for unknown inline types
                let inner = lexical_inline_to_markdown(child);
                if !inner.is_empty() {
                    result.push_str(&inner);
                } else if let Some(t) = child.get("text").and_then(|v| v.as_str()) {
                    result.push_str(t);
                }
            }
        }
    }
    result
}

/// Extract plain text from Lexical JSON content (for summaries/previews)
fn extract_text_from_lexical(content: &str) -> String {
    fn extract_from_node(node: &serde_json::Value) -> String {
        let mut text = String::new();
        if let Some(t) = node.get("text").and_then(|v| v.as_str()) {
            text.push_str(t);
        }
        if let Some(children) = node.get("children").and_then(|v| v.as_array()) {
            for child in children {
                text.push_str(&extract_from_node(child));
            }
        }
        text
    }

    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(parsed) => {
            if let Some(root) = parsed.get("root") {
                extract_from_node(root)
            } else {
                extract_from_node(&parsed)
            }
        }
        Err(_) => content.chars().take(200).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn research_tools_are_discoverable_and_recoverable_without_filesystem_tools() {
        let tools = get_agent_tools();
        for name in [
            "read_account_records",
            "search_account_emails",
            "search_web",
        ] {
            assert!(tools.iter().any(|tool| tool.function.name == name));
            assert!(KNOWN_TOOLS.contains(&name));
        }
        assert!(!tools.iter().any(|tool| matches!(
            tool.function.name.as_str(),
            "shell" | "read_file" | "write_file"
        )));
        assert!(should_route_account_transcripts_first(
            "Summarize our email conversations",
            Some("Account ID: acme")
        )
        .is_none());
    }

    #[test]
    fn transcript_excerpt_preserves_meeting_wrap_up() {
        let opening = "opening ".repeat(2_000);
        let commitment = "Alex: I promise to send the pricing deck Friday.";
        let ending = "discussion ".repeat(3_000);
        let transcript = format!("{}\n{}\n{}", opening, commitment, ending);

        let excerpt = transcript_excerpt_for_context(&transcript);

        assert!(excerpt.starts_with("opening opening"));
        assert!(excerpt.contains("Potential commitments and next steps"));
        assert!(excerpt.contains(commitment));
        assert!(excerpt.ends_with("discussion "));
    }

    #[test]
    fn routes_account_calls_to_transcripts_without_session_ids() {
        let context =
            r#"The user is viewing the detail page for account "Acme" (Account ID: acc_123)."#;
        for question in [
            "What objections came up across all calls?",
            "Summarize the meetings",
            "What have we discussed?",
            "Compare the discovery call and the most recent call",
        ] {
            assert_eq!(
                should_route_account_transcripts_first(question, Some(context)).as_deref(),
                Some("acc_123")
            );
        }
        assert!(should_route_account_transcripts_first(
            "Search the documentation for API calls",
            Some(context)
        )
        .is_none());
        assert!(should_route_account_transcripts_first(
            "Summarize the call",
            Some("The user is viewing a session (ID: session-1).")
        )
        .is_none());
        assert!(
            should_route_account_transcripts_first("Change the account stage", Some(context))
                .is_none()
        );
    }

    #[test]
    fn recovers_account_transcript_calls_from_model_text() {
        let calls = try_recover_tool_calls_from_text(
            r#"<function=search_account_transcripts {"account_id":"acc_123","offset":6}>"#,
        )
        .expect("recover transcript search");
        assert_eq!(calls[0].function.name, "search_account_transcripts");
    }

    #[test]
    fn account_transcript_tool_requires_only_account_id() {
        let tool = get_agent_tools()
            .into_iter()
            .find(|tool| tool.function.name == "search_account_transcripts")
            .unwrap();
        assert_eq!(
            tool.function.parameters["required"],
            serde_json::json!(["account_id"])
        );
        assert!(tool.function.parameters["properties"]
            .get("session_id")
            .is_none());
    }

    #[test]
    fn extracts_account_id_from_view_context() {
        let context = r#"The user is viewing notes for account "Acme" (Account ID: acc_123)."#;
        assert_eq!(
            extract_account_id_from_context(Some(context)).as_deref(),
            Some("acc_123")
        );
    }

    #[test]
    fn routes_mermaid_account_notes_prompt_to_account_notes_first() {
        let context = r#"The user is viewing notes for account "Acme" (Account ID: acc_123)."#;
        let prompt =
            "simply output a mermaid chart using the account notes as source to destinatino reference";

        assert_eq!(
            should_route_account_notes_first(prompt, Some(context)).as_deref(),
            Some("acc_123")
        );
        assert!(is_read_only_account_notes_request(prompt));
    }

    #[test]
    fn does_not_route_explicit_docs_request_to_account_notes_first() {
        let context = r#"The user is viewing notes for account "Acme" (Account ID: acc_123)."#;
        let prompt = "search the documentation sources for account notes integrations";

        assert!(should_route_account_notes_first(prompt, Some(context)).is_none());
    }

    #[test]
    fn extracts_question_from_context_enriched_agent_message() {
        let prompt = r#"Context from Acme:
"""
The current account context mentions Gong, but this is just local task text.
"""

Question: What should I know about this task?"#;

        assert_eq!(
            routing_message_from_user_message(prompt),
            "What should I know about this task?"
        );
    }

    #[test]
    fn mcp_routing_ignores_server_names_in_embedded_context() {
        let mut configured_mcp_servers = HashMap::new();
        configured_mcp_servers.insert(
            "Gong".to_string(),
            crate::vaults::McpServerConfig {
                url: "https://example.com/mcp".to_string(),
                bearer_token: None,
                token_server_url: None,
                api_token: None,
            },
        );
        let mcp_bindings = HashMap::new();
        let prompt = r#"Context from Current task:
"""
Task details mention Gong follow-up and account context.
"""

Question: Based on the account context, what should I do next?"#;

        assert!(should_route_mcp_first(
            prompt,
            &configured_mcp_servers,
            &mcp_bindings
        ));

        let routing_message = routing_message_from_user_message(prompt);
        assert!(!should_route_mcp_first(
            &routing_message,
            &configured_mcp_servers,
            &mcp_bindings
        ));
    }

    #[test]
    fn mcp_routing_still_honors_explicit_mcp_question() {
        let mut configured_mcp_servers = HashMap::new();
        configured_mcp_servers.insert(
            "Gong".to_string(),
            crate::vaults::McpServerConfig {
                url: "https://example.com/mcp".to_string(),
                bearer_token: None,
                token_server_url: None,
                api_token: None,
            },
        );
        let mcp_bindings = HashMap::new();
        let prompt = r#"Context from Current task:
"""
Local task context only.
"""

Question: Use MCP to check Gong for this account."#;

        let routing_message = routing_message_from_user_message(prompt);
        assert!(should_route_mcp_first(
            &routing_message,
            &configured_mcp_servers,
            &mcp_bindings
        ));
    }

    // ── try_recover_tool_calls_from_text ──────────────────────────────

    #[test]
    fn recover_dot_separator() {
        let input = r#"<function.update_account_note{"account_id":"123","content":"hello"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "update_account_note");
        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["account_id"], "123");
        assert_eq!(args["content"], "hello");
    }

    #[test]
    fn recover_equals_separator() {
        let input = r#"<function=search_docs{"query":"rust async"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "search_docs");
    }

    #[test]
    fn recover_slash_separator() {
        let input = r#"<function/get_account_details{"account_id":"42"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "get_account_details");
    }

    #[test]
    fn recover_colon_separator() {
        let input = r#"function:update_session_note{"session_id":"s1","content":"notes"}"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "update_session_note");
    }

    #[test]
    fn recover_parens_separator() {
        // e.g. <function(update_account_note){"account_id":"5","content":"text"}>
        let input = r#"<function(update_account_note){"account_id":"5","content":"text"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "update_account_note");
        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["account_id"], "5");
    }

    #[test]
    fn recover_multiple_calls_in_text() {
        let input = r#"I'll search first <function.search_docs{"query":"test"}> and then update <function=update_account_note{"account_id":"1","content":"done"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].function.name, "search_docs");
        assert_eq!(calls[1].function.name, "update_account_note");
    }

    #[test]
    fn recover_none_for_plain_text() {
        let input = "This is just a normal response with no tool calls.";
        assert!(try_recover_tool_calls_from_text(input).is_none());
    }

    #[test]
    fn recover_none_for_unknown_tool() {
        let input = r#"<function.nonexistent_tool{"arg":"val"}>"#;
        assert!(try_recover_tool_calls_from_text(input).is_none());
    }

    #[test]
    fn recover_none_for_invalid_json() {
        let input = r#"<function.search_docs{not valid json}>"#;
        assert!(try_recover_tool_calls_from_text(input).is_none());
    }

    #[test]
    fn recover_nested_json_braces() {
        let input =
            r#"<function.update_account_note{"account_id":"1","content":"{\"key\":\"val\"}"}>"#;
        let calls = try_recover_tool_calls_from_text(input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "update_account_note");
    }

    // ── try_recover_tool_calls_from_error ─────────────────────────────

    #[test]
    fn recover_from_groq_error_response() {
        let error_json = serde_json::json!({
            "error": {
                "message": "tool_use_failed",
                "type": "invalid_request_error",
                "failed_generation": "<function.update_account_note{\"account_id\":\"99\",\"content\":\"from error\"}>"
            }
        });
        let input = serde_json::to_string(&error_json).unwrap();
        let calls = try_recover_tool_calls_from_error(&input).expect("should recover from error");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "update_account_note");
        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["account_id"], "99");
    }

    #[test]
    fn recover_from_error_with_paren_format() {
        let error_json = serde_json::json!({
            "error": {
                "message": "tool_use_failed",
                "type": "invalid_request_error",
                "failed_generation": "<function(search_docs){\"query\":\"help\"}>"
            }
        });
        let input = serde_json::to_string(&error_json).unwrap();
        let calls = try_recover_tool_calls_from_error(&input).expect("should recover");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "search_docs");
    }

    #[test]
    fn recover_from_error_returns_none_for_bad_json() {
        let input = "this is not json at all";
        assert!(try_recover_tool_calls_from_error(input).is_none());
    }

    #[test]
    fn recover_mcp_alias_from_error_with_pluralized_prefix() {
        let mut mcp_bindings = HashMap::new();
        mcp_bindings.insert(
            "mcp_gongio_find_call_summary_by_company_name_and_time".to_string(),
            McpToolBinding {
                server_name: "gongio".to_string(),
                server_url: "https://example.com/mcp".to_string(),
                mcp_tool_name: "find_call_summary_by_company_name_and_time".to_string(),
                bearer_token: None,
            },
        );

        let input = r#"{"error":{"message":"Failed to call a function.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=mcps_gongio_find_call_summary_by_company_name_and_time({\"company_name\": \"Sample Trading, LLC\", \"time\": \"this morning\"})</function>"}}"#;
        let error_json: serde_json::Value = serde_json::from_str(input).unwrap();
        let failed_gen = error_json["error"]["failed_generation"].as_str().unwrap();

        let calls = try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
            .expect("should recover malformed MCP alias");
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].function.name,
            "mcp_gongio_find_call_summary_by_company_name_and_time"
        );

        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["company_name"], "Sample Trading, LLC");
        assert_eq!(args["time"], "this morning");
    }

    #[test]
    fn recover_mcp_alias_from_error_with_server_and_tool_slug() {
        let mut mcp_bindings = HashMap::new();
        mcp_bindings.insert(
            "mcp_gong_gongio".to_string(),
            McpToolBinding {
                server_name: "gong".to_string(),
                server_url: "https://example.com/mcp".to_string(),
                mcp_tool_name: "gongio".to_string(),
                bearer_token: None,
            },
        );

        let input = r#"{"error":{"message":"Failed to call a function.","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"<function=mcps_gong_gongio{\"query\": \"summary of this mornings call with Sample Trading, LLC\", \"n\": 1}</function>"}}"#;
        let error_json: serde_json::Value = serde_json::from_str(input).unwrap();
        let failed_gen = error_json["error"]["failed_generation"].as_str().unwrap();

        let calls = try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
            .expect("should recover malformed MCP alias");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "mcp_gong_gongio");

        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(
            args["query"],
            "summary of this mornings call with Sample Trading, LLC"
        );
        assert_eq!(args["n"], 1);
    }

    #[test]
    fn recover_mcp_exact_user_error_mcps_gong_get_call_summary() {
        // Exact error from user report on 2026-03-19
        let mut mcp_bindings = HashMap::new();
        mcp_bindings.insert(
            "mcp_gong_get_call_summary_by_name_and_time".to_string(),
            McpToolBinding {
                server_name: "gong".to_string(),
                server_url: "https://example.com/mcp".to_string(),
                mcp_tool_name: "get_call_summary_by_name_and_time".to_string(),
                bearer_token: None,
            },
        );

        let failed_gen = r#"<function=mcps_gong_get_call_summary_by_name_and_time({"company_name": "Sample Trading, LLC", "time": "this morning"})></function>"#;

        let calls = try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
            .expect("should recover mcps_gong_get_call_summary_by_name_and_time");
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].function.name,
            "mcp_gong_get_call_summary_by_name_and_time"
        );

        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["company_name"], "Sample Trading, LLC");
        assert_eq!(args["time"], "this morning");
    }

    #[test]
    fn recover_mcp_exact_user_error_mcps_gongio_query_style() {
        // Exact error variant from user report on 2026-03-19
        let mut mcp_bindings = HashMap::new();
        mcp_bindings.insert(
            "mcp_gong_gongio".to_string(),
            McpToolBinding {
                server_name: "gong".to_string(),
                server_url: "https://example.com/mcp".to_string(),
                mcp_tool_name: "gongio".to_string(),
                bearer_token: None,
            },
        );

        let failed_gen = r#"<function=mcps_gongio{"query": "Sample Trading, LLC call summary this morning", "n": 1}</function>"#;

        let calls = try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
            .expect("should recover mcps_gongio alias to mcp_gong_gongio");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "mcp_gong_gongio");

        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["query"], "Sample Trading, LLC call summary this morning");
        assert_eq!(args["n"], 1);
    }

    #[test]
    fn recover_mcp_exact_user_error_mcps_gongio_example_query_style() {
        // Exact error variant from user report on 2026-03-19
        let mut mcp_bindings = HashMap::new();
        mcp_bindings.insert(
            "mcp_exampleknowledge_gongio".to_string(),
            McpToolBinding {
                server_name: "exampleknowledge".to_string(),
                server_url: "https://example.com/mcp".to_string(),
                mcp_tool_name: "gongio".to_string(),
                bearer_token: None,
            },
        );

        let failed_gen = r#"<function=mcps_gongio_example{"query": "Sample Trading, LLC call summary this morning", "n": 1}</function>"#;

        let calls = try_recover_mcp_style_tool_calls_from_text(failed_gen, &mcp_bindings)
            .expect("should recover mcps_gongio_example alias to mcp_exampleknowledge_gongio");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "mcp_exampleknowledge_gongio");

        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["query"], "Sample Trading, LLC call summary this morning");
        assert_eq!(args["n"], 1);
    }

    // ── find_balanced_json ────────────────────────────────────────────

    #[test]
    fn balanced_json_simple() {
        let text = r#"{"a":"b"}"#;
        assert_eq!(find_balanced_json(text, 0), Some(9));
    }

    #[test]
    fn balanced_json_nested() {
        let text = r#"{"a":{"b":"c"}}"#;
        assert_eq!(find_balanced_json(text, 0), Some(15));
    }

    #[test]
    fn balanced_json_unbalanced() {
        let text = r#"{"a":"b""#;
        assert_eq!(find_balanced_json(text, 0), None);
    }

    #[test]
    fn balanced_json_with_offset() {
        let text = r#"prefix{"key":"val"}"#;
        assert_eq!(find_balanced_json(text, 6), Some(19));
    }
}
