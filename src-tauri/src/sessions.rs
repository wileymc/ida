use anyhow::{Context, Result};
use chrono::TimeZone;
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tracing::{debug, info, trace, warn};
use uuid::Uuid;

use crate::note_crdt;
use crate::telemetry::TelemetryTracker;

pub(crate) mod transcript_speakers;

const NEXT_MEETING_DUE_DATE_SUFFIX: &str = "|next_meeting";

fn is_effectively_empty_note_content(content: &str) -> bool {
    if content.len() > 250 {
        return false;
    }

    let Ok(json) = serde_json::from_str::<Value>(content) else {
        return false;
    };

    fn has_text(value: &Value) -> bool {
        match value {
            Value::Object(object) => {
                if object
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| !text.is_empty())
                {
                    return true;
                }
                object.values().any(has_text)
            }
            Value::Array(values) => values.iter().any(has_text),
            _ => false,
        }
    }

    !has_text(&json)
}

fn has_session_note_content(content: &str) -> bool {
    if content.trim().is_empty() {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(content) else {
        return true;
    };
    let Some(root) = parsed.get("root") else {
        return true;
    };
    fn has_content(node: &Value) -> bool {
        if let Some(nodes) = node.as_array() {
            return nodes.iter().any(has_content);
        }
        if node
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
        {
            return true;
        }
        if matches!(
            node.get("type").and_then(Value::as_str),
            Some("image" | "mermaid" | "attachment" | "file" | "horizontalrule")
        ) {
            return true;
        }
        node.get("children").is_some_and(has_content)
    }
    has_content(root)
}

/// Capitalize first letter of each word
fn title_case(s: &str) -> String {
    s.split(' ')
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => {
                    let rest: String = chars.collect();
                    format!("{}{}", first.to_uppercase(), rest)
                }
            }
        })
        .collect::<Vec<String>>()
        .join(" ")
}

/// Generate a fun random session name like "Whimsical Rampage" using petname
fn generate_fun_session_name() -> String {
    // Use the convenience function that handles RNG internally
    // petname(words, separator) returns Option<String>
    petname::petname(2, " ")
        .map(|name| title_case(&name))
        .unwrap_or_else(|| "New Session".to_string())
}

fn split_account_domains(raw: &str) -> Vec<String> {
    let mut domains: Vec<String> = Vec::new();
    for part in raw.split(|c| c == ',' || c == ';' || c == '\n') {
        let candidate = part.trim();
        if candidate.is_empty() {
            continue;
        }
        if !domains
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(candidate))
        {
            domains.push(candidate.to_string());
        }
    }
    domains
}

/// Generate a URL-safe slug from an account name.
/// Lowercases, replaces non-alphanumeric runs with a single `-`, trims dashes, caps at 48 chars.
fn slugify_account_name(name: &str) -> Option<String> {
    let slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.len() > 48 { &slug[..48] } else { &slug };
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        None
    } else {
        Some(slug.to_string())
    }
}

fn normalize_account_domain_field(domain: Option<String>) -> Option<String> {
    let Some(raw) = domain else {
        return None;
    };

    let normalized = split_account_domains(&raw).join(", ");
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn normalize_domain_for_match(stored_domain: &str) -> String {
    stored_domain
        .to_lowercase()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_end_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .to_string()
}

/// Represents an account/company that sessions can be grouped under
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub domain: Option<String>,
    pub industry: Option<String>,
    pub stage: Option<String>,
    pub stage_entered_at: Option<i64>,
    pub disqualified_reason: Option<String>,
    pub estimated_deal_size: Option<i64>,
    pub priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub people_overrides: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_properties: Option<String>,
    pub vault_id: Option<String>,
    pub assignees: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountStageTransition {
    pub id: String,
    pub account_id: String,
    pub from_stage: Option<String>,
    pub to_stage: Option<String>,
    pub transitioned_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountNote {
    pub id: String,
    pub account_id: String,
    pub title: Option<String>,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTask {
    pub id: String,
    pub vault_id: Option<String>,
    pub account_id: Option<String>,
    pub title: String,
    pub details: Option<String>,
    pub due_date: Option<String>,
    pub status: String,
    pub completed: bool,
    pub assignees: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTaskWithAccount {
    pub id: String,
    pub vault_id: Option<String>,
    pub account_id: Option<String>,
    pub account_name: String,
    pub title: String,
    pub details: Option<String>,
    pub due_date: Option<String>,
    pub status: String,
    pub completed: bool,
    pub assignees: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountComment {
    pub id: String,
    pub account_id: String,
    pub parent_id: Option<String>,
    pub author_email: Option<String>,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub title: Option<String>,
    pub slug: Option<String>,
    pub created_at: i64,
    pub ended_at: Option<i64>,
    pub total_duration: Option<i64>,
    pub metadata: Option<String>,
    pub calendar_event_id: Option<String>,
    pub calendar_event_status: Option<String>,
    pub calendar_event_summary: Option<String>,
    pub calendar_event_start: Option<String>,
    pub calendar_event_end: Option<String>,
    pub meeting_class: Option<String>,
    pub account_id: Option<String>,
    pub account_name: Option<String>,
    pub vault_id: Option<String>,
    pub owner_email: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPageResult {
    pub sessions: Vec<Session>,
    pub session_ids_with_notes: Vec<String>,
    pub total_count: i64,
    pub unfiltered_count: i64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskPageResult {
    pub tasks: Vec<AccountTaskWithAccount>,
    pub total_count: i64,
    pub has_more: bool,
}

fn normalize_meeting_class(value: Option<&str>) -> Option<&str> {
    match value.map(str::trim) {
        Some("internal") => Some("internal"),
        Some("partner") => Some("partner"),
        Some("external") => Some("external"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Transcription {
    pub id: String,
    pub session_id: String,
    pub speaker: String,
    pub content: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSummary {
    pub account: Account,
    pub session_count: i64,
    pub total_duration: i64,
    pub last_session_at: Option<i64>,
    pub next_session_at: Option<i64>,
    pub next_session_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProspectPageResult {
    pub prospects: Vec<AccountSummary>,
    pub total_count: i64,
    pub unfiltered_count: i64,
    pub has_more: bool,
}

#[derive(Debug)]
struct IndexedProspect {
    summary: AccountSummary,
    properties: BTreeMap<String, String>,
}

impl IndexedProspect {
    fn property(&self, key: &str) -> &str {
        self.properties
            .get(&key.trim().to_lowercase())
            .map(String::as_str)
            .unwrap_or("")
    }

    fn status(&self) -> &str {
        match self.property("Prospect status") {
            "New" => "New",
            "Researching" => "Researching",
            "Ready" => "Ready",
            "Contacted" => "Contacted",
            "Disqualified" => "Disqualified",
            _ => "New",
        }
    }

    fn source(&self) -> &str {
        self.property("Lead source")
    }

    fn enrichment(&self) -> &str {
        let value = self.property("Enrichment status");
        if value.is_empty() {
            "Not started"
        } else {
            value
        }
    }

    fn score(&self) -> f64 {
        self.property("ICP score")
            .parse::<f64>()
            .unwrap_or(0.0)
            .clamp(0.0, 100.0)
    }

    fn completeness(&self) -> i32 {
        let account = &self.summary.account;
        let completed = [
            Some(account.name.as_str()),
            account.domain.as_deref(),
            account.industry.as_deref(),
            Some(self.source()),
            Some(self.property("ICP score")),
        ]
        .iter()
        .filter(|value| value.map(str::trim).is_some_and(|value| !value.is_empty()))
        .count();
        ((completed as f64 / 5.0) * 100.0).round() as i32
    }

    fn searchable(&self) -> String {
        let account = &self.summary.account;
        let mut values = vec![
            account.name.as_str(),
            account.domain.as_deref().unwrap_or(""),
            account.industry.as_deref().unwrap_or(""),
            self.status(),
        ];
        values.extend(self.properties.values().map(String::as_str));
        values.join(" ").to_lowercase()
    }
}

fn prospect_json_value_as_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.trim().to_string(),
        _ => value.to_string(),
    }
}

fn parse_prospect_properties(raw: Option<&str>) -> BTreeMap<String, String> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return BTreeMap::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return BTreeMap::new();
    };
    let mut properties = BTreeMap::new();

    match value {
        Value::Array(entries) => {
            for entry in entries {
                let Some(record) = entry.as_object() else {
                    continue;
                };
                let key = record
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_lowercase();
                if key.is_empty() || properties.contains_key(&key) {
                    continue;
                }
                let value = record
                    .get("value")
                    .map(prospect_json_value_as_string)
                    .unwrap_or_default();
                properties.insert(key, value);
            }
        }
        Value::Object(entries) => {
            for (key, value) in entries {
                properties.insert(
                    key.trim().to_lowercase(),
                    prospect_json_value_as_string(&value),
                );
            }
        }
        _ => {}
    }

    properties
}

fn compare_prospect_text(left: &str, right: &str) -> Ordering {
    left.to_lowercase()
        .cmp(&right.to_lowercase())
        .then_with(|| left.cmp(right))
}

fn parse_prospect_numeric_value(value: &str) -> Option<f64> {
    let mut normalized = value.trim().to_lowercase();
    for suffix in ["usd", "eur", "gbp", "jpy"] {
        if let Some(value_without_suffix) = normalized.strip_suffix(suffix) {
            normalized = value_without_suffix.trim_end().to_string();
            break;
        }
    }
    let normalized = normalized
        .chars()
        .filter(|character| !matches!(character, '$' | '€' | '£' | '¥' | ',' | '%'))
        .collect::<String>();
    let normalized = normalized.trim();
    if normalized.is_empty() {
        return None;
    }
    normalized
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
}

fn parse_prospect_date_value(value: &str) -> Option<i64> {
    let value = value.trim();
    if let Ok(date_time) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(date_time.timestamp_millis());
    }
    for format in ["%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y", "%m-%d-%Y"] {
        if let Ok(date) = chrono::NaiveDate::parse_from_str(value, format) {
            return date
                .and_hms_opt(0, 0, 0)
                .map(|date_time| date_time.and_utc().timestamp_millis());
        }
    }
    for format in ["%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"] {
        if let Ok(date_time) = chrono::NaiveDateTime::parse_from_str(value, format) {
            return Some(date_time.and_utc().timestamp_millis());
        }
    }
    None
}

fn parse_prospect_boolean_value(value: &str) -> Option<bool> {
    match value.trim().to_lowercase().as_str() {
        "true" | "yes" | "y" | "1" => Some(true),
        "false" | "no" | "n" | "0" => Some(false),
        _ => None,
    }
}

fn compare_prospect_custom_values(
    left: &str,
    right: &str,
    display_type: &str,
    ascending: bool,
) -> Ordering {
    let left = left.trim();
    let right = right.trim();
    match (left.is_empty(), right.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }

    let ordering = match display_type {
        "number" | "currency" | "percentage" => {
            match (
                parse_prospect_numeric_value(left),
                parse_prospect_numeric_value(right),
            ) {
                (Some(left), Some(right)) => left.partial_cmp(&right).unwrap_or(Ordering::Equal),
                (Some(_), None) => return Ordering::Less,
                (None, Some(_)) => return Ordering::Greater,
                (None, None) => compare_prospect_text(left, right),
            }
        }
        "date" => match (
            parse_prospect_date_value(left),
            parse_prospect_date_value(right),
        ) {
            (Some(left), Some(right)) => left.cmp(&right),
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            (None, None) => compare_prospect_text(left, right),
        },
        "boolean" => match (
            parse_prospect_boolean_value(left),
            parse_prospect_boolean_value(right),
        ) {
            (Some(left), Some(right)) => left.cmp(&right),
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            (None, None) => compare_prospect_text(left, right),
        },
        _ => compare_prospect_text(left, right),
    };

    if ascending {
        ordering
    } else {
        ordering.reverse()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub sources: Option<String>,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Recommendation {
    pub id: String,
    pub session_id: String,
    pub content: String,
    pub sources: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgUserNameMutation {
    pub org_id: String,
    pub email: String,
    pub desired_name: String,
    pub status: String,
    pub retry_count: i64,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub session_id: Option<String>,
    pub title: Option<String>,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A saved doc chat thread
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocChatThread {
    pub id: i64,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A message within a doc chat thread
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocChatMessage {
    pub id: i64,
    pub thread_id: i64,
    pub role: String, // "user" or "assistant"
    pub content: String,
    pub timestamp: i64,
}

/// Session note with session information for account overview
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionNoteWithSession {
    pub note_id: String,
    pub session_id: String,
    pub session_title: Option<String>,
    pub session_created_at: i64,
    pub calendar_event_summary: Option<String>,
    pub note_content: String,
    pub note_updated_at: i64,
}

/// Account note extended with CRDT state (for sync payloads)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountNoteForSync {
    pub id: String,
    pub account_id: String,
    pub title: Option<String>,
    pub content: String,
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account task extended with CRDT state (for sync payloads)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTaskForSync {
    pub id: String,
    pub vault_id: Option<String>,
    pub account_id: Option<String>,
    pub title: String,
    pub details: Option<String>,
    pub due_date: Option<String>,
    pub status: String,
    pub completed: bool,
    pub assignees: Vec<String>,
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy)]
pub struct LegacyVaultBackfillReport {
    pub sessions_from_account_vault: usize,
    pub sessions_to_default_vault: usize,
    pub accounts_to_default_vault: usize,
    pub accounts_aligned_to_linked_sessions_vault: usize,
    pub talk_tracks_to_default_vault: usize,
}

/// Session note extended with CRDT state (for sync payloads)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionNoteForSync {
    pub id: String,
    pub session_id: Option<String>,
    pub title: Option<String>,
    pub content: String,
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Pinned resource for syncing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinnedResourceForSync {
    pub id: String,
    pub session_id: Option<String>,
    pub account_id: Option<String>,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    pub url: Option<String>,
    pub timestamp: i64,
}

#[derive(Clone)]
pub struct SessionDB {
    conn: Arc<Mutex<Connection>>,
}

impl SessionDB {
    pub(crate) fn normalize_unix_seconds(value: i64) -> i64 {
        if value > 100_000_000_000 {
            value / 1000
        } else {
            value
        }
    }
    fn sync_actor_id() -> String {
        TelemetryTracker::get_or_create_device_id().unwrap_or_else(|_| "local-device".to_string())
    }

    fn parse_assignees(raw: Option<String>) -> Vec<String> {
        raw.and_then(|value| serde_json::from_str::<Vec<String>>(&value).ok())
            .unwrap_or_default()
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

    /// Initialize a new session database (uses same connection as VectorDB)
    pub fn new(db_path: &Path) -> Result<Self> {
        debug!(path = %db_path.display(), "Initializing session database");

        // Ensure the parent directory exists
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("Failed to create database directory: {}", parent.display())
            })?;
        }

        let conn = Connection::open(db_path).context("Failed to open database connection")?;

        // Configure SQLite for persistence + concurrency.
        // WAL mode makes synchronous=NORMAL safe (data survives app crash;
        // only an OS crash can lose the last transaction).
        // busy_timeout lets concurrent readers/writers retry instead of
        // failing immediately when the WAL lock is held.
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA busy_timeout=5000;
             PRAGMA wal_autocheckpoint=1000;
             PRAGMA cache_size=10000;
             PRAGMA temp_store=memory;",
        )?;

        // UUID schema upgrade gate: detect pre-UUID databases (INTEGER PK on accounts)
        // and wipe all entity tables so the new UUID-native schema can be created cleanly.
        // Data is re-hydrated from the cloud on next sync pull.
        Self::maybe_wipe_legacy_schema(&conn)?;
        Self::migrate_existing_schema_before_initialize(&conn)?;

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };

        db.initialize_schema()?;
        Ok(db)
    }

    /// Apply additive migrations that must run before the shared schema batch.
    ///
    /// SQLite's `CREATE TABLE IF NOT EXISTS` does not add new columns to an
    /// existing table. Any index in the shared schema that references a newly
    /// added column will therefore fail the entire initialization batch unless
    /// the column is installed first.
    fn migrate_existing_schema_before_initialize(conn: &Connection) -> Result<()> {
        Self::migrate_doc_chat_schema(conn)?;
        Self::migrate_doc_chat_workspace_scope(conn)?;

        let account_tasks_exists: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master
                WHERE type = 'table' AND name = 'account_tasks'
            )",
            [],
            |row| row.get(0),
        )?;

        if !account_tasks_exists {
            return Ok(());
        }

        let has_vault_id = {
            let mut stmt = conn.prepare("PRAGMA table_info(account_tasks)")?;
            let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
            let mut found = false;
            for column in columns {
                if column? == "vault_id" {
                    found = true;
                    break;
                }
            }
            found
        };

        if !has_vault_id {
            info!("Migrating account_tasks.vault_id before schema initialization");
            conn.execute("ALTER TABLE account_tasks ADD COLUMN vault_id TEXT", [])?;
        }

        // Existing account-linked tasks can be scoped deterministically. Leave
        // legacy accountless tasks unscoped until the cloud snapshot supplies
        // their authoritative workspace rather than guessing a tenant.
        conn.execute(
            "UPDATE account_tasks
             SET vault_id = (
                 SELECT accounts.vault_id
                 FROM accounts
                 WHERE accounts.id = account_tasks.account_id
             )
             WHERE (vault_id IS NULL OR TRIM(vault_id) = '')
               AND account_id IS NOT NULL
               AND EXISTS (
                   SELECT 1 FROM accounts WHERE accounts.id = account_tasks.account_id
               )",
            [],
        )?;

        Ok(())
    }

    fn migrate_doc_chat_workspace_scope(conn: &Connection) -> Result<()> {
        let threads_exist: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master
                WHERE type = 'table' AND name = 'doc_chat_threads'
            )",
            [],
            |row| row.get(0),
        )?;
        if !threads_exist {
            return Ok(());
        }

        let has_vault_id: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM pragma_table_info('doc_chat_threads')
                WHERE name = 'vault_id'
            )",
            [],
            |row| row.get(0),
        )?;
        if !has_vault_id {
            info!("Adding workspace scope to local doc chat threads");
            conn.execute("ALTER TABLE doc_chat_threads ADD COLUMN vault_id TEXT", [])?;
        }

        Ok(())
    }

    /// Doc chat is local-only and its command API has always used SQLite-generated
    /// integer IDs. The first shared UUID schema accidentally declared these IDs
    /// as required TEXT values, which made every insert that omitted `id` fail.
    fn migrate_doc_chat_schema(conn: &Connection) -> Result<()> {
        let threads_exist: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master
                WHERE type = 'table' AND name = 'doc_chat_threads'
            )",
            [],
            |row| row.get(0),
        )?;
        if !threads_exist {
            return Ok(());
        }

        let id_type: Option<String> = conn
            .query_row(
                "SELECT type FROM pragma_table_info('doc_chat_threads') WHERE name = 'id'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if id_type
            .as_deref()
            .is_some_and(|declared| declared.eq_ignore_ascii_case("INTEGER"))
        {
            return Ok(());
        }

        info!(
            declared_id_type = id_type.as_deref().unwrap_or("missing"),
            "Migrating doc chat tables to integer IDs"
        );
        conn.execute_batch(
            "BEGIN IMMEDIATE;
             DROP TABLE IF EXISTS doc_chat_messages_integer_migration;
             DROP TABLE IF EXISTS doc_chat_threads_integer_migration;
             CREATE TABLE doc_chat_threads_integer_migration (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 title TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE doc_chat_messages_integer_migration (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 thread_id INTEGER NOT NULL,
                 role TEXT NOT NULL,
                 content TEXT NOT NULL,
                 timestamp INTEGER NOT NULL,
                 FOREIGN KEY (thread_id)
                     REFERENCES doc_chat_threads_integer_migration(id)
                     ON DELETE CASCADE
             );
             INSERT INTO doc_chat_threads_integer_migration
                 (id, title, created_at, updated_at)
             SELECT CAST(id AS INTEGER), title, created_at, updated_at
             FROM doc_chat_threads
             WHERE CAST(id AS INTEGER) > 0
               AND CAST(CAST(id AS INTEGER) AS TEXT) = TRIM(CAST(id AS TEXT));
             INSERT INTO doc_chat_messages_integer_migration
                 (id, thread_id, role, content, timestamp)
             SELECT CAST(message.id AS INTEGER),
                    CAST(message.thread_id AS INTEGER),
                    message.role,
                    message.content,
                    message.timestamp
             FROM doc_chat_messages AS message
             JOIN doc_chat_threads_integer_migration AS thread
               ON thread.id = CAST(message.thread_id AS INTEGER)
             WHERE CAST(message.id AS INTEGER) > 0
               AND CAST(CAST(message.id AS INTEGER) AS TEXT) =
                   TRIM(CAST(message.id AS TEXT));
             DROP TABLE doc_chat_messages;
             DROP TABLE doc_chat_threads;
             ALTER TABLE doc_chat_threads_integer_migration
                 RENAME TO doc_chat_threads;
             ALTER TABLE doc_chat_messages_integer_migration
                 RENAME TO doc_chat_messages;
             CREATE INDEX idx_doc_chat_messages_thread
                 ON doc_chat_messages(thread_id);
             COMMIT;",
        )?;

        Ok(())
    }

    /// Detect legacy (INTEGER autoincrement) schema and drop all entity tables so
    /// `initialize_schema` can recreate them with TEXT UUID primary keys.
    ///
    /// Trigger: `accounts.id` column type is INTEGER (old schema) OR the accounts
    /// table exists without a `schema_version=2` marker in `sync_metadata`.
    ///
    /// Preserves: sync_metadata (cleared of schema_version) and local-only
    /// queue tables (realtime_mutations_queue, org_user_name_mutations).
    fn maybe_wipe_legacy_schema(conn: &Connection) -> Result<()> {
        // If accounts table does not exist yet, this is a fresh DB — nothing to wipe.
        let accounts_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='accounts'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);

        if !accounts_exists {
            // Fresh install — initialize_schema will create v2 tables directly.
            return Ok(());
        }

        // If a v2 marker already exists in sync_meta, we're already upgraded.
        let sync_meta_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='sync_meta'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);

        if sync_meta_exists {
            let has_v2_marker: bool = conn
                .query_row(
                    "SELECT COUNT(*) FROM sync_meta WHERE entity = '__schema_version_v2__'",
                    [],
                    |row| row.get::<_, i64>(0).map(|n| n > 0),
                )
                .unwrap_or(false);
            if has_v2_marker {
                return Ok(());
            }
        }

        // Legacy schema detected — drop all entity tables. Indexes and triggers
        // are dropped automatically with their tables.
        info!("Detected legacy (pre-UUID) schema; wiping local entity tables for rebuild");
        conn.execute_batch(
            "DROP TABLE IF EXISTS account_agencies;
             DROP TABLE IF EXISTS account_vaults;
             DROP TABLE IF EXISTS account_stage_transitions;
             DROP TABLE IF EXISTS account_tasks;
             DROP TABLE IF EXISTS account_comments;
             DROP TABLE IF EXISTS account_notes;
             DROP TABLE IF EXISTS pinned_resources;
             DROP TABLE IF EXISTS recommendations;
             DROP TABLE IF EXISTS chat_messages;
             DROP TABLE IF EXISTS transcriptions;
             DROP TABLE IF EXISTS local_transcript_speakers;
             DROP TABLE IF EXISTS session_notes;
             DROP TABLE IF EXISTS notes;
             DROP TABLE IF EXISTS session_people;
             DROP TABLE IF EXISTS account_people;
             DROP TABLE IF EXISTS people;
             DROP TABLE IF EXISTS sessions;
             DROP TABLE IF EXISTS accounts;
             DROP TABLE IF EXISTS vaults;
             DROP TABLE IF EXISTS doc_chat_messages;
             DROP TABLE IF EXISTS doc_chat_threads;
             DROP TABLE IF EXISTS talk_tracks;
             DROP TABLE IF EXISTS sync_tombstones;
             DROP TABLE IF EXISTS calendar_event_cache;
             DROP TABLE IF EXISTS calendar_sync_state;
             DROP TABLE IF EXISTS realtime_mutations_queue;
             DROP TABLE IF EXISTS mutation_queue;
             DROP TABLE IF EXISTS org_user_name_mutations;
             DROP TABLE IF EXISTS sync_metadata;
             DROP TABLE IF EXISTS sync_meta;",
        )?;

        Ok(())
    }

    /// Create all session-related tables from the shared SQLite schema v2 file.
    ///
    /// The schema itself lives in `shared/sql/sqlite_schema_v2.sql` and is also
    /// consumed by the webapp (`src/lib/sqlitedb.ts`). Keep the two in lockstep.
    fn initialize_schema(&self) -> Result<()> {
        const SCHEMA_V2: &str = include_str!("../../shared/sql/sqlite_schema_v2.sql");

        let conn = self.conn.lock().unwrap();
        conn.execute_batch(SCHEMA_V2)?;
        transcript_speakers::initialize(&conn)?;
        conn.execute_batch(
            "DROP INDEX IF EXISTS ux_sessions_calendar_event_id;
             CREATE INDEX IF NOT EXISTS idx_sessions_calendar_event_id
                ON sessions(calendar_event_id)
                WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';
             CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_owner_calendar_event
                ON sessions(owner_email, calendar_event_id)
                WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';",
        )?;

        // Keep registry-driven workspace deletes consistent: when a row is
        // deleted from registry_vaults, remove all vault-scoped records.
        // registry_vaults is created by VaultManager in the same database.
        let registry_vaults_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='registry_vaults'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);

        if registry_vaults_exists {
            conn.execute_batch(
                "CREATE TRIGGER IF NOT EXISTS registry_vaults_cascade_delete
                    AFTER DELETE ON registry_vaults
                    BEGIN
                        DELETE FROM registry_mcp_server_secrets WHERE vault_id = OLD.id;
                        DELETE FROM account_people WHERE vault_id = OLD.id;
                        DELETE FROM session_people WHERE vault_id = OLD.id;
                        DELETE FROM people WHERE vault_id = OLD.id;
                        DELETE FROM sessions WHERE vault_id = OLD.id;
                        DELETE FROM accounts WHERE vault_id = OLD.id;
                        DELETE FROM talk_tracks WHERE vault_id = OLD.id;
                        DELETE FROM vaults WHERE vault_id = OLD.id;
                    END;",
            )?;
        }

        // Backfill columns that may be missing on databases created before they
        // were added to the shared schema. ALTER TABLE … ADD COLUMN is a no-op
        // when the column already exists (we just swallow the "duplicate column"
        // error).
        let _ = conn.execute("ALTER TABLE accounts ADD COLUMN priority TEXT", []);
        let _ = conn.execute("ALTER TABLE people ADD COLUMN person_identity TEXT", []);
        let _ = conn.execute("ALTER TABLE accounts ADD COLUMN custom_properties TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN meeting_class TEXT", []);
        let _ = conn.execute(
            "ALTER TABLE mutation_queue ADD COLUMN owner_context TEXT",
            [],
        );
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_mutation_queue_owner_created
             ON mutation_queue(owner_context, created_at ASC, id ASC)",
            [],
        )?;
        let _ = conn.execute(
            "UPDATE sessions
             SET meeting_class = CASE
                 WHEN metadata LIKE '%\"meeting_class\":\"internal\"%' OR metadata LIKE '%\"meeting_class\": \"internal\"%' THEN 'internal'
                 WHEN metadata LIKE '%\"meeting_class\":\"partner\"%' OR metadata LIKE '%\"meeting_class\": \"partner\"%' THEN 'partner'
                 WHEN metadata LIKE '%\"meeting_class\":\"external\"%' OR metadata LIKE '%\"meeting_class\": \"external\"%' THEN 'external'
                 WHEN metadata LIKE '%\"internal_meeting\":true%' OR metadata LIKE '%\"internal_meeting\": true%' THEN 'internal'
                 WHEN metadata LIKE '%\"internal_meeting\":false%' OR metadata LIKE '%\"internal_meeting\": false%' THEN 'external'
                 ELSE meeting_class
             END
             WHERE meeting_class IS NULL",
            [],
        );
        let _ = conn.execute("DROP TABLE IF EXISTS calendar_event_cache", []);
        let _ = conn.execute("DROP TABLE IF EXISTS calendar_sync_state", []);

        // Record that this DB is on schema v2 so maybe_wipe_legacy_schema skips it
        // next boot.
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor) VALUES ('__schema_version_v2__', ?1, NULL)",
            params![now],
        )?;

        Self::recover_recent_unacknowledged_realtime_writes(&conn, now)?;

        debug!("Session database schema initialized (UUID v2)");
        Ok(())
    }

    /// Older clients treated a successful WebSocket channel write as if the
    /// server had acknowledged persistence. If the server rejected that write
    /// (for example, when a child note overtook its new parent session), the
    /// row was incorrectly excluded from HTTP recovery forever. Re-dirty a
    /// bounded recent window once so the acknowledged HTTP path can reconcile
    /// any records affected by that behavior without replaying the full cache.
    fn recover_recent_unacknowledged_realtime_writes(conn: &Connection, now: i64) -> Result<()> {
        const MARKER: &str = "__realtime_delivery_recovery_v1__";
        const RECOVERY_WINDOW_SECONDS: i64 = 30 * 24 * 60 * 60;

        let already_recovered: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_meta WHERE entity = ?1)",
            params![MARKER],
            |row| row.get(0),
        )?;
        if already_recovered {
            return Ok(());
        }

        let cutoff = now.saturating_sub(RECOVERY_WINDOW_SECONDS);
        let mut recovered_rows = 0;
        for (table, timestamp_column) in [
            ("accounts", "updated_at"),
            ("account_notes", "updated_at"),
            ("account_comments", "updated_at"),
            ("account_tasks", "updated_at"),
            ("sessions", "updated_at"),
            ("session_notes", "updated_at"),
            ("transcriptions", "timestamp"),
        ] {
            recovered_rows += conn.execute(
                &format!(
                    "UPDATE {table}
                     SET cloud_sync_version = 0
                     WHERE {timestamp_column} >= ?1
                       AND COALESCE(cloud_sync_version, 0) >= {timestamp_column}"
                ),
                params![cutoff],
            )?;
        }

        conn.execute(
            "INSERT INTO sync_meta (entity, last_sync_at, cursor) VALUES (?1, ?2, NULL)",
            params![MARKER, now],
        )?;
        info!(
            recovered_rows,
            cutoff, "Re-enabled HTTP recovery for recent realtime writes"
        );

        Ok(())
    }

    pub fn upsert_org_user_name_mutation(
        &self,
        org_id: &str,
        email: &str,
        desired_name: &str,
        now: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO org_user_name_mutations
                (org_id, email, desired_name, status, retry_count, last_error, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'pending', 0, NULL, ?4, ?4)
             ON CONFLICT(org_id, email) DO UPDATE SET
                desired_name = excluded.desired_name,
                status = 'pending',
                retry_count = 0,
                last_error = NULL,
                updated_at = excluded.updated_at",
            params![org_id, email, desired_name, now],
        )?;

        Ok(())
    }

    pub fn list_org_user_name_mutations_for_org(
        &self,
        org_id: &str,
    ) -> Result<Vec<OrgUserNameMutation>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT org_id, email, desired_name, status, retry_count, last_error, created_at, updated_at
             FROM org_user_name_mutations
             WHERE org_id = ?1
             ORDER BY updated_at DESC",
        )?;

        let rows = stmt.query_map(params![org_id], |row| {
            Ok(OrgUserNameMutation {
                org_id: row.get(0)?,
                email: row.get(1)?,
                desired_name: row.get(2)?,
                status: row.get(3)?,
                retry_count: row.get(4)?,
                last_error: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;

        let mut results = Vec::new();
        for row in rows {
            results.push(row?);
        }

        Ok(results)
    }

    pub fn get_org_user_name_mutation(
        &self,
        org_id: &str,
        email: &str,
    ) -> Result<Option<OrgUserNameMutation>> {
        let conn = self.conn.lock().unwrap();
        let result = conn.query_row(
            "SELECT org_id, email, desired_name, status, retry_count, last_error, created_at, updated_at
             FROM org_user_name_mutations
             WHERE org_id = ?1 AND email = ?2",
            params![org_id, email],
            |row| {
                Ok(OrgUserNameMutation {
                    org_id: row.get(0)?,
                    email: row.get(1)?,
                    desired_name: row.get(2)?,
                    status: row.get(3)?,
                    retry_count: row.get(4)?,
                    last_error: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            },
        );

        match result {
            Ok(mutation) => Ok(Some(mutation)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn list_pending_org_user_name_mutations(
        &self,
        limit: usize,
    ) -> Result<Vec<OrgUserNameMutation>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT org_id, email, desired_name, status, retry_count, last_error, created_at, updated_at
             FROM org_user_name_mutations
             WHERE status = 'pending'
             ORDER BY updated_at ASC
             LIMIT ?1",
        )?;

        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok(OrgUserNameMutation {
                org_id: row.get(0)?,
                email: row.get(1)?,
                desired_name: row.get(2)?,
                status: row.get(3)?,
                retry_count: row.get(4)?,
                last_error: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;

        let mut results = Vec::new();
        for row in rows {
            results.push(row?);
        }

        Ok(results)
    }

    pub fn mark_org_user_name_mutation_pending(
        &self,
        org_id: &str,
        email: &str,
        error: Option<&str>,
        now: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE org_user_name_mutations
             SET status = 'pending',
                 retry_count = retry_count + 1,
                 last_error = ?3,
                 updated_at = ?4
             WHERE org_id = ?1 AND email = ?2",
            params![org_id, email, error, now],
        )?;
        Ok(())
    }

    pub fn mark_org_user_name_mutation_failed(
        &self,
        org_id: &str,
        email: &str,
        error: &str,
        now: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE org_user_name_mutations
             SET status = 'failed',
                 retry_count = retry_count + 1,
                 last_error = ?3,
                 updated_at = ?4
             WHERE org_id = ?1 AND email = ?2",
            params![org_id, email, error, now],
        )?;
        Ok(())
    }

    pub fn delete_org_user_name_mutation(&self, org_id: &str, email: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM org_user_name_mutations WHERE org_id = ?1 AND email = ?2",
            params![org_id, email],
        )?;
        Ok(())
    }

    pub fn enqueue_realtime_mutation(
        &self,
        payload: &str,
        created_at: i64,
        owner_context: &str,
    ) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO mutation_queue (payload, created_at, owner_context)
             VALUES (?1, ?2, ?3)",
            params![payload, created_at, owner_context],
        )?;

        Ok(conn.last_insert_rowid())
    }

    pub fn list_realtime_mutations(&self, owner_context: &str) -> Result<Vec<(i64, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, payload
             FROM mutation_queue
             WHERE owner_context = ?1
             ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([owner_context], |row| Ok((row.get(0)?, row.get(1)?)))?;

        let mut results = Vec::new();
        for row in rows {
            results.push(row?);
        }

        Ok(results)
    }

    pub fn delete_realtime_mutations(&self, ids: &[i64]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM mutation_queue WHERE id = ?1")?;
            for id in ids {
                stmt.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Create a new session and return both local id and cloud_id
    pub fn create_session_with_cloud_id(
        &self,
        title: Option<String>,
        metadata: Option<String>,
        owner_email: Option<&str>,
        vault_id: &str,
    ) -> Result<(String, String)> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let id = uuid::Uuid::new_v4().to_string();

        let vault_id = vault_id.trim();
        if vault_id.is_empty() {
            return Err(anyhow::anyhow!("vault_id is required"));
        }

        let final_title = match title {
            Some(t) if !t.is_empty() => Some(t),
            _ => Some(generate_fun_session_name()),
        };

        conn.execute(
            "INSERT INTO sessions (id, title, created_at, metadata, updated_at, owner_email, vault_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, final_title, now, metadata, now, owner_email, vault_id],
        )?;

        debug!(session_id = %id, title = ?final_title, "Created session");
        Ok((id.clone(), id))
    }

    /// Create or reuse a session keyed to a specific calendar event id.
    pub fn create_or_get_session_for_calendar_event(
        &self,
        event_id: &str,
        title: Option<String>,
        metadata: Option<String>,
        owner_email: Option<&str>,
        vault_id: &str,
        event_summary: Option<&str>,
        event_start: Option<&str>,
        event_end: Option<&str>,
        event_status: Option<&str>,
        meeting_class: Option<&str>,
    ) -> Result<(String, String)> {
        let event_id = event_id.trim();
        if event_id.is_empty() {
            return Err(anyhow::anyhow!("event_id is required"));
        }

        let event_summary = event_summary
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let event_start = event_start.map(str::trim).filter(|value| !value.is_empty());
        let event_end = event_end.map(str::trim).filter(|value| !value.is_empty());
        let vault_id = vault_id.trim();
        if vault_id.is_empty() {
            return Err(anyhow::anyhow!("vault_id is required"));
        }
        let event_status = event_status
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let meeting_class = normalize_meeting_class(meeting_class);
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let owner_email = owner_email.map(str::trim).filter(|value| !value.is_empty());

        let requested_title = title
            .as_ref()
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string());
        let insert_title = requested_title
            .clone()
            .or_else(|| Some(generate_fun_session_name()));
        let id = uuid::Uuid::new_v4().to_string();

        // Atomic upsert keyed by the active calendar owner and event id so
        // one user's calendar reconciliation cannot claim another user's event.
        conn.execute(
            "INSERT INTO sessions (
                id, title, created_at, metadata, updated_at, owner_email,
                calendar_event_id, calendar_event_status, calendar_event_summary,
                vault_id,
                calendar_event_start, calendar_event_end, meeting_class
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, 'confirmed'), ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(owner_email, calendar_event_id)
             WHERE calendar_event_id IS NOT NULL AND calendar_event_id != ''
             DO UPDATE SET
                title = COALESCE(?14, sessions.title),
                metadata = COALESCE(?15, sessions.metadata),
                owner_email = COALESCE(?16, sessions.owner_email),
                calendar_event_summary = COALESCE(?17, sessions.calendar_event_summary),
                calendar_event_start = COALESCE(?18, sessions.calendar_event_start),
                calendar_event_end = COALESCE(?19, sessions.calendar_event_end),
                calendar_event_status = COALESCE(?20, sessions.calendar_event_status, 'confirmed'),
                meeting_class = COALESCE(?21, sessions.meeting_class),
                vault_id = COALESCE(?22, sessions.vault_id),
                updated_at = ?23",
            params![
                id,
                insert_title,
                now,
                metadata,
                now,
                owner_email,
                event_id,
                event_status,
                event_summary,
                vault_id,
                event_start,
                event_end,
                meeting_class,
                requested_title,
                metadata,
                owner_email,
                event_summary,
                event_start,
                event_end,
                event_status,
                meeting_class,
                vault_id,
                now
            ],
        )?;

        let session_id = if let Some(owner_email) = owner_email {
            conn.query_row::<String, _, _>(
                "SELECT id FROM sessions
                 WHERE calendar_event_id = ?1
                     AND LOWER(owner_email) = LOWER(?2)
                     AND (vault_id = ?3 OR vault_id IS NULL OR TRIM(vault_id) = '')
                 ORDER BY
                     CASE
                         WHEN LOWER(owner_email) = LOWER(?2) THEN 2
                         ELSE 0
                     END DESC,
                     CASE
                         WHEN vault_id = ?3 THEN 2
                         WHEN vault_id IS NULL OR TRIM(vault_id) = '' THEN 1
                         ELSE 0
                     END DESC,
                     COALESCE(updated_at, 0) DESC,
                     created_at DESC,
                     id DESC
                 LIMIT 1",
                params![event_id, owner_email, vault_id],
                |row| row.get(0),
            )?
        } else {
            conn.query_row::<String, _, _>(
                "SELECT id FROM sessions
                 WHERE calendar_event_id = ?1
                     AND (vault_id = ?2 OR vault_id IS NULL OR TRIM(vault_id) = '')
                 ORDER BY
                     CASE
                         WHEN vault_id = ?2 THEN 2
                         WHEN vault_id IS NULL OR TRIM(vault_id) = '' THEN 1
                         ELSE 0
                     END DESC,
                     COALESCE(updated_at, 0) DESC,
                     created_at DESC,
                     id DESC
                 LIMIT 1",
                params![event_id, vault_id],
                |row| row.get(0),
            )?
        };

        Ok((session_id.clone(), session_id))
    }

    /// End a session
    pub fn end_session(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        // Calculate duration
        let created_at: i64 = conn.query_row(
            "SELECT created_at FROM sessions WHERE id = ?1",
            params![session_id],
            |row| row.get(0),
        )?;

        let duration = now - created_at;

        conn.execute(
            "UPDATE sessions SET ended_at = ?1, total_duration = ?2, updated_at = ?3 WHERE id = ?4",
            params![now, duration, now, session_id],
        )?;

        debug!(session_id, duration_secs = duration, "Ended session");
        Ok(())
    }

    /// Update session title
    pub fn update_session_title(&self, session_id: &str, title: String) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, session_id],
        )?;
        Ok(())
    }

    /// Link a session to a Google Calendar event
    pub fn link_calendar_event(
        &self,
        session_id: &str,
        event_id: String,
        event_summary: String,
        event_start: Option<String>,
        event_end: Option<String>,
    ) -> Result<()> {
        let event_id = event_id.trim().to_string();
        if event_id.is_empty() {
            return Err(anyhow::anyhow!("event_id is required"));
        }

        let event_summary = event_summary.trim().to_string();
        let event_start = event_start
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let event_end = event_end
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let session_owner: Option<String> = conn
            .query_row(
                "SELECT owner_email FROM sessions WHERE id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();

        // Ensure a calendar event can only be linked to one session for the
        // same calendar owner. Other users may legitimately have their own
        // provider copy of the same meeting.
        if let Some(owner) = session_owner
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            conn.execute(
                "UPDATE sessions
                 SET calendar_event_id = NULL,
                     calendar_event_status = NULL,
                     calendar_event_summary = NULL,
                     calendar_event_start = NULL,
                     calendar_event_end = NULL,
                     updated_at = ?1
                 WHERE calendar_event_id = ?2
                   AND id != ?3
                   AND LOWER(owner_email) = LOWER(?4)",
                params![now, event_id, session_id, owner],
            )?;
        } else {
            conn.execute(
                "UPDATE sessions
                 SET calendar_event_id = NULL,
                     calendar_event_status = NULL,
                     calendar_event_summary = NULL,
                     calendar_event_start = NULL,
                     calendar_event_end = NULL,
                     updated_at = ?1
                 WHERE calendar_event_id = ?2
                   AND id != ?3
                   AND owner_email IS NULL",
                params![now, event_id, session_id],
            )?;
        }

        conn.execute(
            "UPDATE sessions
             SET calendar_event_id = ?1,
                 calendar_event_summary = ?2,
                 calendar_event_start = ?3,
                 calendar_event_end = ?4,
                 calendar_event_status = 'confirmed',
                 updated_at = ?5
             WHERE id = ?6",
            params![
                event_id,
                event_summary,
                event_start,
                event_end,
                now,
                session_id
            ],
        )?;
        debug!(session_id, event_id = %event_id, "Linked session to calendar event");
        Ok(())
    }

    /// Add duration to a session (accumulates recording time)
    pub fn add_session_duration(&self, session_id: &str, duration_secs: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET total_duration = COALESCE(total_duration, 0) + ?1, updated_at = ?2 WHERE id = ?3",
            params![duration_secs, now, session_id],
        )?;
        debug!(session_id, duration_secs, "Added duration to session");
        Ok(())
    }

    /// Unlink a session from a Google Calendar event
    pub fn unlink_calendar_event(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET calendar_event_id = NULL, calendar_event_status = NULL, calendar_event_summary = NULL, calendar_event_start = NULL, calendar_event_end = NULL, meeting_class = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, session_id],
        )?;
        debug!(session_id, "Unlinked session from calendar event");
        Ok(())
    }

    /// Get a session by ID
    pub fn get_session(&self, session_id: &str) -> Result<Session> {
        let conn = self.conn.lock().unwrap();
        let session = conn.query_row(
            "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                    s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
             FROM sessions s
             LEFT JOIN accounts a ON s.account_id = a.id
             WHERE s.id = ?1",
            params![session_id],
            |row| {
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    slug: None,
                    created_at: row.get(2)?,
                    ended_at: row.get(3)?,
                    total_duration: row.get(4)?,
                    metadata: row.get(5)?,
                    calendar_event_id: row.get(6)?,
                    calendar_event_status: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    calendar_event_start: row.get(9)?,
                    calendar_event_end: row.get(10)?,
                    meeting_class: row.get(11)?,
                    account_id: row.get(12)?,
                    account_name: row.get(13)?,
                    vault_id: row.get(14)?,
                    owner_email: row.get(15)?,
                    updated_at: row.get(16)?,
                })
            },
        )?;
        Ok(session)
    }

    /// Returns `Some(Session)` if the session exists, else `None`. Useful for "does this id exist?" checks.
    pub fn try_get_session(&self, session_id: &str) -> Result<Option<Session>> {
        match self.get_session(session_id) {
            Ok(s) => Ok(Some(s)),
            Err(e) => {
                if let Some(rusqlite::Error::QueryReturnedNoRows) =
                    e.downcast_ref::<rusqlite::Error>()
                {
                    Ok(None)
                } else {
                    Err(e)
                }
            }
        }
    }

    /// Get all sessions
    pub fn get_all_sessions(
        &self,
        owner_email: Option<&str>,
        include_shared: bool,
    ) -> Result<Vec<Session>> {
        let conn = self.conn.lock().unwrap();
        let (query, params) = if include_shared || owner_email.is_none() {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 ORDER BY s.created_at DESC",
                params![],
            )
        } else {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 WHERE LOWER(TRIM(COALESCE(s.owner_email, ''))) = LOWER(TRIM(?1))
                    OR (
                        TRIM(COALESCE(s.owner_email, '')) = ''
                        AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')
                    )
                 ORDER BY s.created_at DESC",
                params![owner_email],
            )
        };

        let mut stmt = conn.prepare(query)?;
        let sessions = stmt
            .query_map(params, |row| {
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    slug: None,
                    created_at: row.get(2)?,
                    ended_at: row.get(3)?,
                    total_duration: row.get(4)?,
                    metadata: row.get(5)?,
                    calendar_event_id: row.get(6)?,
                    calendar_event_status: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    calendar_event_start: row.get(9)?,
                    calendar_event_end: row.get(10)?,
                    meeting_class: row.get(11)?,
                    account_id: row.get(12)?,
                    account_name: row.get(13)?,
                    vault_id: row.get(14)?,
                    owner_email: row.get(15)?,
                    updated_at: row.get(16)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(sessions)
    }

    pub fn get_sessions_page(
        &self,
        owner_email: Option<&str>,
        include_shared: bool,
        active_vault_ids: &[String],
        search_query: Option<&str>,
        account_id: Option<&str>,
        filter_option: Option<&str>,
        time_filter: Option<&str>,
        sort_option: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<SessionPageResult> {
        if active_vault_ids.is_empty() {
            return Ok(SessionPageResult {
                sessions: Vec::new(),
                session_ids_with_notes: Vec::new(),
                total_count: 0,
                unfiltered_count: 0,
                has_more: false,
            });
        }

        let conn = self.conn.lock().unwrap();

        let mut where_clauses: Vec<String> = Vec::new();
        let mut where_params: Vec<SqlValue> = Vec::new();

        if !include_shared {
            if let Some(owner) = owner_email {
                where_clauses.push(
                    "(LOWER(TRIM(COALESCE(s.owner_email, ''))) = LOWER(TRIM(?)) OR (TRIM(COALESCE(s.owner_email, '')) = '' AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')))".to_string(),
                );
                where_params.push(SqlValue::from(owner.to_string()));
            }
        }

        let mut vault_placeholders: Vec<&str> = Vec::new();
        for vault_id in active_vault_ids {
            vault_placeholders.push("?");
            where_params.push(SqlValue::from(vault_id.clone()));
        }
        where_clauses.push(format!("s.vault_id IN ({})", vault_placeholders.join(", ")));

        let base_where_sql = format!("WHERE {}", where_clauses.join(" AND "));
        let base_where_params = where_params.clone();
        let unfiltered_count_sql = format!("SELECT COUNT(*) FROM sessions s {}", base_where_sql);
        let unfiltered_count: i64 = conn.query_row(
            &unfiltered_count_sql,
            rusqlite::params_from_iter(where_params.iter()),
            |row| row.get(0),
        )?;

        if let Some(query) = search_query {
            let trimmed = query.trim();
            if !trimmed.is_empty() {
                let like_value = format!("%{}%", trimmed.to_lowercase());
                where_clauses.push(
                    "(LOWER(COALESCE(s.title, '')) LIKE ? OR LOWER(COALESCE(s.calendar_event_summary, '')) LIKE ? OR LOWER(COALESCE(a.name, '')) LIKE ?)".to_string(),
                );
                where_params.push(SqlValue::from(like_value.clone()));
                where_params.push(SqlValue::from(like_value.clone()));
                where_params.push(SqlValue::from(like_value));
            }
        }

        if let Some(account_id_filter) = account_id {
            let trimmed = account_id_filter.trim();
            if !trimmed.is_empty() {
                where_clauses.push("s.account_id = ?".to_string());
                where_params.push(SqlValue::from(trimmed.to_string()));
            }
        }

        if let Some(filter) = filter_option.map(str::trim) {
            if filter == "has-notes" {
                // Evaluate meaningful content before counting/pagination, using
                // the same predicate as the notes indicator.
                let mut notes_stmt = conn.prepare(&format!(
                    "SELECT n.session_id, n.content FROM session_notes n JOIN sessions s ON s.id = n.session_id {}",
                    base_where_sql
                ))?;
                let notes = notes_stmt.query_map(
                    rusqlite::params_from_iter(base_where_params.iter()),
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )?;
                let mut ids = std::collections::BTreeSet::new();
                for note in notes {
                    let (id, content) = note?;
                    if has_session_note_content(&content) {
                        ids.insert(id);
                    }
                }
                where_clauses.push("s.id IN (SELECT value FROM json_each(?))".to_string());
                where_params.push(SqlValue::from(serde_json::to_string(&ids)?));
            } else if filter == "has-duration" {
                where_clauses.push("COALESCE(s.total_duration, 0) > 0".to_string());
            } else if matches!(filter, "internal" | "partner" | "external") {
                where_clauses.push("LOWER(COALESCE(s.meeting_class, '')) = ?".to_string());
                where_params.push(SqlValue::from(filter.to_string()));
            } else if let Some(id) = filter.strip_prefix("account-") {
                let trimmed = id.trim();
                if !trimmed.is_empty() {
                    where_clauses.push("s.account_id = ?".to_string());
                    where_params.push(SqlValue::from(trimmed.to_string()));
                }
            }
        }

        let now = chrono::Utc::now().timestamp();
        if let Some(filter) = time_filter.map(str::trim) {
            if matches!(filter, "upcoming" | "past") {
                let upcoming_expr = "(LOWER(COALESCE(s.calendar_event_status, '')) NOT IN ('cancelled', 'canceled', 'deleted') AND COALESCE(CAST(strftime('%s', s.calendar_event_end) AS INTEGER), CAST(strftime('%s', s.calendar_event_start) AS INTEGER), s.created_at) >= ?)";
                where_clauses.push(if filter == "upcoming" {
                    upcoming_expr.to_string()
                } else {
                    format!("NOT {}", upcoming_expr)
                });
                where_params.push(SqlValue::from(now));
            }
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        let count_sql = format!(
            "SELECT COUNT(*)
             FROM sessions s
             LEFT JOIN accounts a ON s.account_id = a.id
             {}",
            where_sql
        );

        let total_count: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(where_params.iter()),
            |row| row.get(0),
        )?;

        if total_count == 0 {
            return Ok(SessionPageResult {
                sessions: Vec::new(),
                session_ids_with_notes: Vec::new(),
                total_count,
                unfiltered_count,
                has_more: false,
            });
        }

        let effective_time_expr =
            "COALESCE(CAST(strftime('%s', s.calendar_event_start) AS INTEGER), s.created_at)";
        let cancelled_event_expr =
            "LOWER(COALESCE(s.calendar_event_status, '')) IN ('cancelled', 'canceled', 'deleted')";
        let declined_event_expr =
            "CASE WHEN LOWER(COALESCE(s.calendar_event_status, '')) = 'declined' THEN 1 ELSE 0 END";
        let placeholder_expr =
            "CASE WHEN COALESCE(s.metadata, '') LIKE '%\"placeholderSession\":true%' OR COALESCE(s.metadata, '') LIKE '%ida-session-placeholder-v1%' THEN 0 ELSE 1 END";

        let order_by_sql = match sort_option.unwrap_or("date-desc") {
            "date-asc" => format!(
                "ORDER BY {} ASC, {} ASC, {} ASC, s.created_at ASC",
                placeholder_expr, declined_event_expr, effective_time_expr
            ),
            "updated-desc" => format!(
                "ORDER BY {} ASC, COALESCE(s.updated_at, s.created_at) DESC, s.created_at DESC",
                placeholder_expr
            ),
            "title-asc" => format!(
                "ORDER BY {} ASC, LOWER(COALESCE(s.title, 'Session ' || s.id)) ASC, s.created_at DESC",
                placeholder_expr
            ),
            "title-desc" => format!(
                "ORDER BY {} ASC, LOWER(COALESCE(s.title, 'Session ' || s.id)) DESC, s.created_at DESC",
                placeholder_expr
            ),
            "duration-desc" => format!(
                "ORDER BY {} ASC, COALESCE(s.total_duration, 0) DESC, s.created_at DESC",
                placeholder_expr
            ),
            "duration-asc" => format!(
                "ORDER BY {} ASC, COALESCE(s.total_duration, 0) ASC, s.created_at DESC",
                placeholder_expr
            ),
            _ => format!(
                "ORDER BY {} ASC,
                        {} ASC,
                        CASE WHEN {} > {} AND NOT ({}) THEN 0 ELSE 1 END ASC,
                        CASE WHEN {} > {} AND NOT ({}) THEN {} END ASC,
                        CASE WHEN {} <= {} OR ({}) THEN {} END DESC,
                        s.created_at DESC",
                placeholder_expr,
                declined_event_expr,
                effective_time_expr,
                now,
                cancelled_event_expr,
                effective_time_expr,
                now,
                cancelled_event_expr,
                effective_time_expr,
                effective_time_expr,
                now,
                cancelled_event_expr,
                effective_time_expr
            ),
        };

        let data_sql = format!(
            "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                    s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
             FROM sessions s
             LEFT JOIN accounts a ON s.account_id = a.id
             {}
             {}
             LIMIT ? OFFSET ?",
            where_sql, order_by_sql
        );

        let mut data_params = where_params;
        data_params.push(SqlValue::from(limit as i64));
        data_params.push(SqlValue::from(offset as i64));

        let mut stmt = conn.prepare(&data_sql)?;
        let sessions = stmt
            .query_map(rusqlite::params_from_iter(data_params.iter()), |row| {
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    slug: None,
                    created_at: row.get(2)?,
                    ended_at: row.get(3)?,
                    total_duration: row.get(4)?,
                    metadata: row.get(5)?,
                    calendar_event_id: row.get(6)?,
                    calendar_event_status: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    calendar_event_start: row.get(9)?,
                    calendar_event_end: row.get(10)?,
                    meeting_class: row.get(11)?,
                    account_id: row.get(12)?,
                    account_name: row.get(13)?,
                    vault_id: row.get(14)?,
                    owner_email: row.get(15)?,
                    updated_at: row.get(16)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        // Only inspect notes belonging to the fetched page, in one indexed query.
        let mut session_ids_with_notes = std::collections::BTreeSet::new();
        if !sessions.is_empty() {
            let placeholders = vec!["?"; sessions.len()].join(",");
            let mut notes_stmt = conn.prepare(&format!(
                "SELECT session_id, content FROM session_notes WHERE session_id IN ({})",
                placeholders
            ))?;
            let notes = notes_stmt.query_map(
                rusqlite::params_from_iter(sessions.iter().map(|session| &session.id)),
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?;
            for note in notes {
                let (session_id, content) = note?;
                if has_session_note_content(&content) {
                    session_ids_with_notes.insert(session_id);
                }
            }
        }
        let fetched = sessions.len() as i64;
        let has_more = (offset as i64 + fetched) < total_count;

        Ok(SessionPageResult {
            sessions,
            session_ids_with_notes: session_ids_with_notes.into_iter().collect(),
            total_count,
            unfiltered_count,
            has_more,
        })
    }

    /// Delete a session and all its related data
    pub fn delete_session(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Delete all related data first (due to foreign key constraints)
        conn.execute(
            "DELETE FROM transcriptions WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM chat_messages WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM recommendations WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM session_notes WHERE session_id = ?1",
            params![session_id],
        )?;

        // Delete the session itself
        conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])?;

        debug!(session_id, "Deleted session and all related data");
        Ok(())
    }

    /// Delete all sessions and related data for a workspace vault
    pub fn delete_sessions_by_vault_id(&self, vault_id: &str) -> Result<usize> {
        let conn = self.conn.lock().unwrap();

        let mut stmt = conn.prepare("SELECT id FROM sessions WHERE vault_id = ?1")?;
        let session_ids: Vec<String> = stmt
            .query_map(params![vault_id], |row| row.get(0))?
            .collect::<std::result::Result<Vec<String>, _>>()?;

        if session_ids.is_empty() {
            return Ok(0);
        }

        for session_id in &session_ids {
            conn.execute(
                "DELETE FROM transcriptions WHERE session_id = ?1",
                params![session_id],
            )?;
            conn.execute(
                "DELETE FROM chat_messages WHERE session_id = ?1",
                params![session_id],
            )?;
            conn.execute(
                "DELETE FROM recommendations WHERE session_id = ?1",
                params![session_id],
            )?;
            conn.execute(
                "DELETE FROM session_notes WHERE session_id = ?1",
                params![session_id],
            )?;
            conn.execute(
                "DELETE FROM pinned_resources WHERE session_id = ?1",
                params![session_id],
            )?;
        }

        conn.execute(
            "DELETE FROM sessions WHERE vault_id = ?1",
            params![vault_id],
        )?;

        Ok(session_ids.len())
    }

    /// Remove a read-only admin snapshot from the shared local database.
    ///
    /// Admin data is never a durable local workspace cache. Purging it on exit
    /// prevents customer records from remaining mixed with the actor's normal
    /// cache and ensures the next ordinary sync starts from actor-owned state.
    pub fn purge_admin_workspace_snapshot(&self, vault_id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        tx.execute(
            "DELETE FROM session_people WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM account_people WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute("DELETE FROM people WHERE vault_id = ?1", params![vault_id])?;
        tx.execute(
            "DELETE FROM transcriptions
             WHERE session_id IN (SELECT id FROM sessions WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM chat_messages
             WHERE session_id IN (SELECT id FROM sessions WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM recommendations
             WHERE session_id IN (SELECT id FROM sessions WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM session_notes
             WHERE session_id IN (SELECT id FROM sessions WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM pinned_resources
             WHERE session_id IN (SELECT id FROM sessions WHERE vault_id = ?1)
                OR account_id IN (SELECT id FROM accounts WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM account_tasks
             WHERE vault_id = ?1
                OR account_id IN (SELECT id FROM accounts WHERE vault_id = ?1)",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM sessions WHERE vault_id = ?1",
            params![vault_id],
        )?;
        // Account notes, comments, stage transitions, and agency links cascade
        // through their account foreign keys.
        tx.execute(
            "DELETE FROM accounts WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM talk_tracks WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute("DELETE FROM vaults WHERE vault_id = ?1", params![vault_id])?;

        tx.commit()?;
        debug!(vault_id, "Purged read-only admin workspace snapshot");
        Ok(())
    }

    /// Save a transcription
    pub fn save_transcription(
        &self,
        session_id: &str,
        speaker: String,
        content: String,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let trimmed_content = content.trim();
        if trimmed_content.is_empty() {
            anyhow::bail!("Cannot save empty transcription content");
        }

        let now = chrono::Utc::now().timestamp();
        let id = uuid::Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO transcriptions (id, session_id, speaker, content, timestamp) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, session_id, speaker, trimmed_content, now],
        )?;

        Ok(id)
    }

    /// Append all imported turns atomically, with stable chronological ordering.
    pub fn import_transcription_turns(
        &self,
        session_id: &str,
        turns: &[(String, String)],
    ) -> Result<usize> {
        if turns.is_empty() || turns.len() > 10_000 {
            anyhow::bail!("Provide between 1 and 10,000 transcript turns");
        }
        if turns.iter().any(|(speaker, content)| {
            speaker.trim().is_empty() || speaker.chars().count() > 200 || content.trim().is_empty()
        }) {
            anyhow::bail!("Each transcript turn needs a speaker and nonempty text");
        }
        if serde_json::to_vec(turns)?.len() > 2 * 1024 * 1024 {
            anyhow::bail!("Transcript is too large. Use a file smaller than 2 MB");
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let latest: Option<i64> = tx.query_row(
            "SELECT MAX(timestamp) FROM transcriptions WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )?;
        let start = chrono::Utc::now().timestamp().max(latest.unwrap_or(0) + 1);
        for (index, (speaker, content)) in turns.iter().enumerate() {
            tx.execute(
                "INSERT INTO transcriptions (id, session_id, speaker, content, timestamp) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![uuid::Uuid::new_v4().to_string(), session_id, speaker.trim(), content.trim(), start + index as i64],
            )?;
        }
        tx.commit()?;
        Ok(turns.len())
    }

    /// Upsert a transcription turn by deterministic provider turn metadata.
    pub fn upsert_transcription_turn(
        &self,
        session_id: &str,
        speaker: String,
        content: String,
        turn_order: i64,
        turn_is_formatted: bool,
        end_of_turn: bool,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let trimmed_content = content.trim();
        if trimmed_content.is_empty() {
            anyhow::bail!("Cannot save empty transcription content");
        }

        let now = chrono::Utc::now().timestamp();
        let turn_is_formatted_int = if turn_is_formatted { 1 } else { 0 };
        let end_of_turn_int = if end_of_turn { 1 } else { 0 };

        let existing: Option<(String, String, String, i64, i64)> = conn
            .query_row(
                "SELECT id, speaker, content,
                        COALESCE(turn_is_formatted, 0),
                        COALESCE(end_of_turn, 0)
                 FROM transcriptions
                 WHERE session_id = ?1
                   AND turn_order = ?2
                 ORDER BY timestamp DESC
                 LIMIT 1",
                params![session_id, turn_order],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;

        if let Some((
            id,
            existing_speaker,
            existing_content,
            existing_formatted,
            existing_end_of_turn,
        )) = existing
        {
            if existing_speaker != speaker
                || existing_content.trim() != trimmed_content
                || existing_formatted != turn_is_formatted_int
                || existing_end_of_turn != end_of_turn_int
            {
                conn.execute(
                    "UPDATE transcriptions
                     SET speaker = ?1,
                         content = ?2,
                         timestamp = ?3,
                         turn_is_formatted = ?4,
                         end_of_turn = ?5,
                         cloud_sync_version = 0
                     WHERE id = ?6",
                    params![
                        speaker,
                        trimmed_content,
                        now,
                        turn_is_formatted_int,
                        end_of_turn_int,
                        id
                    ],
                )?;
            }
            return Ok(id);
        }

        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO transcriptions (id, session_id, speaker, content, timestamp, turn_order, turn_is_formatted, end_of_turn)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                session_id,
                speaker,
                trimmed_content,
                now,
                turn_order,
                turn_is_formatted_int,
                end_of_turn_int
            ],
        )?;

        Ok(id)
    }

    /// Update the provider speaker label for an existing deterministic turn.
    pub fn update_transcription_turn_speaker(
        &self,
        session_id: &str,
        turn_order: i64,
        speaker: String,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE transcriptions
             SET speaker = ?1,
                 cloud_sync_version = 0
             WHERE session_id = ?2
               AND turn_order = ?3",
            params![speaker, session_id, turn_order],
        )?;
        Ok(())
    }

    /// Clear all transcriptions for a session
    pub fn clear_session_transcriptions(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM transcriptions WHERE session_id = ?1",
            params![session_id],
        )?;
        debug!(session_id, "Cleared all transcriptions for session");
        Ok(())
    }

    /// Get all transcriptions for a session
    pub fn get_session_transcriptions(&self, session_id: &str) -> Result<Vec<Transcription>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, session_id, speaker, content, timestamp
                         FROM transcriptions t
                         WHERE t.session_id = ?1
                             AND (
                                 t.turn_order IS NULL
                                 OR t.id = (
                                     SELECT MAX(t2.id)
                                     FROM transcriptions t2
                                     WHERE t2.session_id = t.session_id
                                         AND t2.turn_order = t.turn_order
                                 )
                             )
                         ORDER BY timestamp ASC, id ASC",
        )?;

        let transcriptions = stmt
            .query_map(params![session_id], |row| {
                Ok(Transcription {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    speaker: row.get(2)?,
                    content: row.get(3)?,
                    timestamp: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(transcriptions)
    }

    /// Get all transcriptions for an account (from all linked sessions)
    pub fn get_account_transcriptions(
        &self,
        account_id: &str,
        owner_email: Option<&str>,
        include_shared: bool,
    ) -> Result<Vec<(Session, Vec<Transcription>)>> {
        let conn = self.conn.lock().unwrap();

        // Get all sessions for this account
        let (query, params) = if include_shared || owner_email.is_none() {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 WHERE s.account_id = ?1
                 ORDER BY s.created_at DESC",
                params![account_id],
            )
        } else {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 WHERE s.account_id = ?1
                   AND (
                        LOWER(TRIM(COALESCE(s.owner_email, ''))) = LOWER(TRIM(?2))
                        OR (
                            TRIM(COALESCE(s.owner_email, '')) = ''
                            AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')
                        )
                   )
                 ORDER BY s.created_at DESC",
                params![account_id, owner_email],
            )
        };

        let mut session_stmt = conn.prepare(query)?;
        let sessions: Vec<Session> = session_stmt
            .query_map(params, |row| {
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    slug: None,
                    created_at: row.get(2)?,
                    ended_at: row.get(3)?,
                    total_duration: row.get(4)?,
                    metadata: row.get(5)?,
                    calendar_event_id: row.get(6)?,
                    calendar_event_status: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    calendar_event_start: row.get(9)?,
                    calendar_event_end: row.get(10)?,
                    meeting_class: row.get(11)?,
                    account_id: row.get(12)?,
                    account_name: row.get(13)?,
                    vault_id: row.get(14)?,
                    owner_email: row.get(15)?,
                    updated_at: row.get(16)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        // Get transcriptions for each session
        let mut result = Vec::new();
        let mut trans_stmt = conn.prepare(
            "SELECT id, session_id, speaker, content, timestamp
                         FROM transcriptions t
                         WHERE t.session_id = ?1
                             AND (
                                 t.turn_order IS NULL
                                 OR t.id = (
                                     SELECT MAX(t2.id)
                                     FROM transcriptions t2
                                     WHERE t2.session_id = t.session_id
                                         AND t2.turn_order = t.turn_order
                                 )
                             )
                         ORDER BY timestamp ASC, id ASC",
        )?;

        for session in sessions {
            let transcriptions: Vec<Transcription> = trans_stmt
                .query_map(params![session.id], |row| {
                    Ok(Transcription {
                        id: row.get(0)?,
                        session_id: row.get(1)?,
                        speaker: row.get(2)?,
                        content: row.get(3)?,
                        timestamp: row.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;

            // Only include sessions that have transcriptions
            if !transcriptions.is_empty() {
                result.push((session, transcriptions));
            }
        }

        Ok(result)
    }

    /// Save a chat message
    pub fn save_chat_message(
        &self,
        session_id: &str,
        role: String,
        content: String,
        sources: Option<String>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let id = uuid::Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, sources, timestamp) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, session_id, role, content, sources, now],
        )?;

        Ok(id)
    }

    /// Clear all chat messages for a session
    pub fn clear_session_chat_messages(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM chat_messages WHERE session_id = ?1",
            params![session_id],
        )?;
        debug!(session_id = %session_id, "Cleared all chat messages for session");
        Ok(())
    }

    /// Get all chat messages for a session
    pub fn get_session_chat_messages(&self, session_id: &str) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, session_id, role, content, sources, timestamp
             FROM chat_messages WHERE session_id = ?1 ORDER BY timestamp ASC",
        )?;

        let messages = stmt
            .query_map(params![session_id], |row| {
                Ok(ChatMessage {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    role: row.get(2)?,
                    content: row.get(3)?,
                    sources: row.get(4)?,
                    timestamp: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(messages)
    }

    /// Save a recommendation
    pub fn save_recommendation(
        &self,
        session_id: &str,
        content: String,
        sources: String,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let id = uuid::Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO recommendations (id, session_id, content, sources, timestamp) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, session_id, content, sources, now],
        )?;

        Ok(id)
    }

    /// Get all recommendations for a session
    pub fn get_session_recommendations(&self, session_id: &str) -> Result<Vec<Recommendation>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, session_id, content, sources, timestamp
             FROM recommendations WHERE session_id = ?1 ORDER BY timestamp ASC",
        )?;

        let recommendations = stmt
            .query_map(params![session_id], |row| {
                Ok(Recommendation {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    content: row.get(2)?,
                    sources: row.get(3)?,
                    timestamp: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(recommendations)
    }

    /// Save or update a note and return both local id and cloud_id
    pub fn save_note_with_cloud_id(
        &self,
        session_id: Option<String>,
        title: Option<String>,
        content: String,
        note_id: Option<String>,
    ) -> Result<(String, String)> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();
        let next_updated_at =
            |previous_updated_at: i64| -> i64 { now.max(previous_updated_at.saturating_add(1)) };

        // Helper to check if content is "empty" (just Lexical boilerplate with no text)
        let is_empty_content = |c: &str| -> bool {
            if c.len() > 250 {
                return false;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(c) {
                fn has_text(val: &serde_json::Value) -> bool {
                    match val {
                        serde_json::Value::Object(obj) => {
                            if let Some(serde_json::Value::String(text)) = obj.get("text") {
                                if !text.is_empty() {
                                    return true;
                                }
                            }
                            obj.values().any(has_text)
                        }
                        serde_json::Value::Array(arr) => arr.iter().any(has_text),
                        _ => false,
                    }
                }
                !has_text(&json)
            } else {
                false
            }
        };

        let result_id = if let Some(id) = note_id {
            let existing_meta: Option<(String, String, Option<String>, i64)> = conn
                .query_row(
                    "SELECT id, content, crdt_state, updated_at
                     FROM session_notes
                     WHERE id = ?1 OR (?2 IS NOT NULL AND session_id = ?2)
                     ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END, updated_at DESC
                     LIMIT 1",
                    params![id, session_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .ok();

            let Some((canonical_id, existing_content, existing_crdt_state, existing_updated_at)) =
                existing_meta
            else {
                let crdt_state =
                    note_crdt::bump_fields(None, &["session_id", "title", "content"], &actor, now);
                conn.execute(
                    "INSERT INTO session_notes (id, session_id, title, content, crdt_state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![id, session_id, title, content, crdt_state, now, now],
                )?;
                return Ok((id.clone(), id));
            };

            // Only protect bootstrap aliases. A save targeting the existing
            // note ID can intentionally clear its content.
            if id != canonical_id
                && !is_empty_content(&existing_content)
                && is_empty_content(&content)
            {
                warn!(
                    session_id = ?session_id,
                    incoming_note_id = %id,
                    canonical_id = %canonical_id,
                    existing_len = existing_content.len(),
                    new_len = content.len(),
                    "PREVENTED overwriting canonical note with empty content"
                );
                return Ok((canonical_id.clone(), canonical_id));
            }

            let updated_at = next_updated_at(existing_updated_at);

            let next_crdt_state = note_crdt::bump_fields(
                existing_crdt_state.as_deref(),
                &["session_id", "title", "content"],
                &actor,
                updated_at,
            );

            conn.execute(
                "UPDATE session_notes SET session_id = ?1, title = ?2, content = ?3, crdt_state = ?4, updated_at = ?5 WHERE id = ?6",
                params![session_id, title, content, next_crdt_state, updated_at, canonical_id],
            )?;
            canonical_id
        } else if let Some(sid) = session_id.clone() {
            let existing: Option<(String, String, Option<String>, i64)> = conn
                .query_row(
                    "SELECT id, content, crdt_state, updated_at FROM session_notes WHERE session_id = ?1 LIMIT 1",
                    params![sid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .ok();

            if let Some((existing_id, existing_content, existing_crdt_state, existing_updated_at)) =
                existing
            {
                let updated_at = next_updated_at(existing_updated_at);

                let existing_has_content = !is_empty_content(&existing_content);
                let new_is_empty = is_empty_content(&content);

                if existing_has_content && new_is_empty {
                    warn!(
                        session_id = %sid,
                        note_id = %existing_id,
                        existing_len = existing_content.len(),
                        new_len = content.len(),
                        "PREVENTED overwriting existing note with empty content"
                    );
                    let cloned = existing_id.clone();
                    return Ok((cloned.clone(), cloned));
                }

                let next_crdt_state = note_crdt::bump_fields(
                    existing_crdt_state.as_deref(),
                    &["title", "content"],
                    &actor,
                    updated_at,
                );

                conn.execute(
                    "UPDATE session_notes SET title = ?1, content = ?2, crdt_state = ?3, updated_at = ?4 WHERE id = ?5",
                    params![title, content, next_crdt_state, updated_at, existing_id],
                )?;
                existing_id
            } else {
                let new_id = uuid::Uuid::new_v4().to_string();
                let crdt_state =
                    note_crdt::bump_fields(None, &["session_id", "title", "content"], &actor, now);
                conn.execute(
                    "INSERT INTO session_notes (id, session_id, title, content, crdt_state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![new_id, session_id, title, content, crdt_state, now, now],
                )?;
                new_id
            }
        } else {
            let new_id = uuid::Uuid::new_v4().to_string();
            let crdt_state =
                note_crdt::bump_fields(None, &["session_id", "title", "content"], &actor, now);
            conn.execute(
                "INSERT INTO session_notes (id, session_id, title, content, crdt_state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![new_id, session_id, title, content, crdt_state, now, now],
            )?;
            new_id
        };

        let cloned = result_id.clone();
        Ok((cloned.clone(), cloned))
    }

    /// Get note for a session (returns None if doesn't exist)
    pub fn get_session_note(&self, session_id: &str) -> Result<Option<Note>> {
        let conn = self.conn.lock().unwrap();

        let result = conn.query_row(
            "SELECT id, session_id, title, content, created_at, updated_at
             FROM session_notes WHERE session_id = ?1 LIMIT 1",
            params![session_id],
            |row| {
                Ok(Note {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            },
        );

        match result {
            Ok(note) => Ok(Some(note)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn get_session_notes_for_sessions(
        &self,
        session_ids: &[String],
        active_vault_ids: &[String],
        limit: usize,
    ) -> Result<Vec<Note>> {
        if session_ids.is_empty() || active_vault_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap();
        let session_placeholders = vec!["?"; session_ids.len()].join(", ");
        let vault_placeholders = vec!["?"; active_vault_ids.len()].join(", ");
        let sql = format!(
            "SELECT n.id, n.session_id, n.title, n.content, n.created_at, n.updated_at
             FROM session_notes n
             JOIN sessions s ON s.id = n.session_id
             WHERE n.session_id IN ({}) AND s.vault_id IN ({})
             ORDER BY n.updated_at DESC, n.created_at DESC
             LIMIT ?",
            session_placeholders, vault_placeholders
        );

        let mut query_params: Vec<SqlValue> =
            session_ids.iter().cloned().map(SqlValue::from).collect();
        query_params.extend(active_vault_ids.iter().cloned().map(SqlValue::from));
        query_params.push(SqlValue::from(limit as i64));

        let mut stmt = conn.prepare(&sql)?;
        let notes = stmt
            .query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
                Ok(Note {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(notes)
    }

    /// Get a note by its primary key.
    pub fn get_note(&self, id: &str) -> Result<Option<Note>> {
        let conn = self.conn.lock().unwrap();

        let result = conn.query_row(
            "SELECT id, session_id, title, content, created_at, updated_at
             FROM session_notes WHERE id = ?1",
            params![id],
            |row| {
                Ok(Note {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            },
        );

        match result {
            Ok(note) => Ok(Some(note)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Get all session notes for sessions linked to an account (one note per session, most recent)
    pub fn get_account_session_notes(
        &self,
        account_id: &str,
    ) -> Result<Vec<SessionNoteWithSession>> {
        let conn = self.conn.lock().unwrap();
        // Get the best note per session: prefer notes with content, then most recently updated
        let mut stmt = conn.prepare(
            "SELECT n.id, s.id, s.title, s.created_at, s.calendar_event_summary, n.content, n.updated_at
             FROM session_notes n
             INNER JOIN sessions s ON n.session_id = s.id
             WHERE s.account_id = ?1
               AND n.id = (
                 SELECT n2.id FROM session_notes n2
                 WHERE n2.session_id = s.id
                 ORDER BY length(n2.content) DESC, n2.updated_at DESC
                 LIMIT 1
               )
             ORDER BY s.created_at DESC"
        )?;

        let notes = stmt
            .query_map(params![account_id], |row| {
                Ok(SessionNoteWithSession {
                    note_id: row.get(0)?,
                    session_id: row.get(1)?,
                    session_title: row.get(2)?,
                    session_created_at: row.get(3)?,
                    calendar_event_summary: row.get(4)?,
                    note_content: row.get(5)?,
                    note_updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        trace!(
            account_id = %account_id,
            note_count = notes.len(),
            "Retrieved account session notes"
        );
        Ok(notes)
    }

    /// Clean up duplicate notes per session, keeping only the one with the most content
    pub fn cleanup_duplicate_notes(&self) -> Result<u64> {
        let conn = self.conn.lock().unwrap();

        // Delete notes that aren't the "best" note for their session
        // Best = longest content, or most recently updated if same length
        let deleted = conn.execute(
            "DELETE FROM session_notes WHERE id NOT IN (
               SELECT (
                 SELECT n2.id FROM session_notes n2
                 WHERE n2.session_id = n.session_id
                 ORDER BY length(n2.content) DESC, n2.updated_at DESC
                 LIMIT 1
               )
               FROM session_notes n
               WHERE n.session_id IS NOT NULL
               GROUP BY n.session_id
             ) AND session_id IS NOT NULL",
            [],
        )?;

        if deleted > 0 {
            info!(deleted, "Cleaned up duplicate session notes");
        }
        Ok(deleted as u64)
    }

    // ==================== Account Methods ====================
    /// Create a new account and return both local id and cloud_id
    pub fn create_account(
        &self,
        vault_id: &str,
        name: String,
        domain: Option<String>,
        industry: Option<String>,
        stage: Option<String>,
        estimated_deal_size: Option<i64>,
        priority: Option<String>,
        custom_properties: Option<String>,
    ) -> Result<Account> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let stage_entered_at = stage.as_ref().map(|_| now);
        let domain = normalize_account_domain_field(domain);

        if vault_id.trim().is_empty() {
            anyhow::bail!("vault_id is required for account creation");
        }

        // Calendar reconciliation and the manual Add Account modal can race
        // while this local-first row is still offline. Domain-backed accounts
        // therefore share the calendar service's deterministic identity.
        let id = domain
            .as_deref()
            .and_then(|value| {
                value
                    .split([',', ';', '\n'])
                    .find_map(ida_sync::company_domain_key)
            })
            .as_deref()
            .and_then(|value| ida_sync::stable_domain_account_id(vault_id, value))
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let slug = slugify_account_name(&name);

        conn.execute(
            "INSERT INTO accounts (id, name, slug, domain, industry, stage, stage_entered_at, estimated_deal_size, priority, custom_properties, vault_id, assignees, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![id, name, slug, domain, industry, stage, stage_entered_at, estimated_deal_size, priority, custom_properties, vault_id, "[]", now, now],
        )?;

        debug!(account_id = %id, name = %name, "Created account");
        Ok(Account {
            id,
            name,
            slug,
            domain,
            industry,
            stage,
            stage_entered_at,
            disqualified_reason: None,
            estimated_deal_size,
            priority,
            people_overrides: None,
            custom_properties,
            vault_id: Some(vault_id.to_string()),
            assignees: Vec::new(),
            created_at: now,
            updated_at: now,
        })
    }

    /// Get an account by ID
    pub fn get_account(&self, account_id: &str) -> Result<Account> {
        let conn = self.conn.lock().unwrap();
        let account = conn.query_row(
            "SELECT id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at FROM accounts WHERE id = ?1",
            params![account_id],
            |row| {
                Ok(Account {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    slug: row.get(2)?,
                    domain: row.get(3)?,
                    industry: row.get(4)?,
                    stage: row.get(5)?,
                    stage_entered_at: row.get(6)?,
                    disqualified_reason: row.get(7)?,
                    estimated_deal_size: row.get(8)?,
                    priority: row.get(9)?,
                    people_overrides: row.get(10)?,
                    custom_properties: row.get(11)?,
                    vault_id: row.get(12)?,
                    assignees: SessionDB::parse_assignees(row.get(13)?),
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                })
            },
        )?;
        Ok(account)
    }

    /// Get all accounts
    pub fn get_all_accounts(&self) -> Result<Vec<Account>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at
             FROM accounts ORDER BY updated_at DESC"
        )?;

        let accounts = stmt
            .query_map([], |row| {
                Ok(Account {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    slug: row.get(2)?,
                    domain: row.get(3)?,
                    industry: row.get(4)?,
                    stage: row.get(5)?,
                    stage_entered_at: row.get(6)?,
                    disqualified_reason: row.get(7)?,
                    estimated_deal_size: row.get(8)?,
                    priority: row.get(9)?,
                    people_overrides: row.get(10)?,
                    custom_properties: row.get(11)?,
                    vault_id: row.get(12)?,
                    assignees: SessionDB::parse_assignees(row.get(13)?),
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(accounts)
    }

    /// Get all accounts with summary stats
    pub fn get_all_accounts_with_stats(&self) -> Result<Vec<AccountSummary>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT a.id, a.name, a.slug, a.domain, a.industry, a.stage, a.stage_entered_at, a.disqualified_reason, a.estimated_deal_size, a.priority, a.people_overrides, a.custom_properties, a.vault_id, a.assignees, a.created_at, a.updated_at,
                    COUNT(s.id) as session_count,
                    COALESCE(SUM(s.total_duration), 0) as total_duration,
                    MAX(CASE
                        WHEN COALESCE(CAST(strftime('%s', s.calendar_event_start) AS INTEGER), s.created_at) <= CAST(strftime('%s', 'now') AS INTEGER)
                             AND LOWER(COALESCE(s.calendar_event_status, '')) NOT IN ('cancelled', 'canceled', 'deleted')
                        THEN COALESCE(CAST(strftime('%s', s.calendar_event_start) AS INTEGER), s.created_at)
                        ELSE NULL
                    END) as last_session_at,
                    MIN(CASE
                        WHEN s.calendar_event_start IS NOT NULL
                             AND LOWER(COALESCE(s.calendar_event_status, '')) NOT IN ('cancelled', 'canceled', 'deleted')
                             AND COALESCE(
                                 CAST(strftime('%s', s.calendar_event_end) AS INTEGER),
                                 CAST(strftime('%s', s.calendar_event_start) AS INTEGER) + 3600
                             ) > CAST(strftime('%s', 'now') AS INTEGER)
                        THEN CAST(strftime('%s', s.calendar_event_start) AS INTEGER)
                        ELSE NULL
                    END) as next_session_at,
                    (
                        SELECT s2.calendar_event_status
                        FROM sessions s2
                        WHERE s2.account_id = a.id
                          AND s2.calendar_event_start IS NOT NULL
                          AND LOWER(COALESCE(s2.calendar_event_status, '')) NOT IN ('cancelled', 'canceled', 'deleted')
                          AND COALESCE(
                              CAST(strftime('%s', s2.calendar_event_end) AS INTEGER),
                              CAST(strftime('%s', s2.calendar_event_start) AS INTEGER) + 3600
                          ) > CAST(strftime('%s', 'now') AS INTEGER)
                        ORDER BY
                          CAST(strftime('%s', s2.calendar_event_start) AS INTEGER) ASC,
                          CASE WHEN LOWER(COALESCE(s2.calendar_event_status, '')) = 'declined' THEN 1 ELSE 0 END ASC,
                          s2.created_at ASC
                        LIMIT 1
                    ) as next_session_status
             FROM accounts a
             LEFT JOIN sessions s ON a.id = s.account_id
             GROUP BY a.id
             ORDER BY a.updated_at DESC"
        )?;

        let summaries = stmt
            .query_map([], |row| {
                Ok(AccountSummary {
                    account: Account {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        slug: row.get(2)?,
                        domain: row.get(3)?,
                        industry: row.get(4)?,
                        stage: row.get(5)?,
                        stage_entered_at: row.get(6)?,
                        disqualified_reason: row.get(7)?,
                        estimated_deal_size: row.get(8)?,
                        priority: row.get(9)?,
                        people_overrides: row.get(10)?,
                        custom_properties: row.get(11)?,
                        vault_id: row.get(12)?,
                        assignees: SessionDB::parse_assignees(row.get(13)?),
                        created_at: row.get(14)?,
                        updated_at: row.get(15)?,
                    },
                    session_count: row.get(16)?,
                    total_duration: row.get(17)?,
                    last_session_at: row.get(18)?,
                    next_session_at: row.get(19)?,
                    next_session_status: row.get(20)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(summaries)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_prospects_page(
        &self,
        active_vault_ids: &[String],
        search_query: Option<&str>,
        statuses: &[String],
        sources: &[String],
        industries: &[String],
        enrichment: &[String],
        minimum_score: f64,
        only_missing_domain: bool,
        sort_field: Option<&str>,
        sort_custom_field: Option<&str>,
        sort_custom_field_type: Option<&str>,
        sort_direction: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<ProspectPageResult> {
        if active_vault_ids.is_empty() {
            return Ok(ProspectPageResult {
                prospects: Vec::new(),
                total_count: 0,
                unfiltered_count: 0,
                has_more: false,
            });
        }

        let mut prospects: Vec<IndexedProspect> = self
            .get_all_accounts_with_stats()?
            .into_iter()
            .filter(|summary| {
                summary
                    .account
                    .vault_id
                    .as_ref()
                    .is_some_and(|vault_id| active_vault_ids.contains(vault_id))
            })
            .filter_map(|summary| {
                let properties =
                    parse_prospect_properties(summary.account.custom_properties.as_deref());
                let is_prospect = match properties
                    .get("prospect tracking")
                    .filter(|v| !v.is_empty())
                {
                    Some(value) => value.eq_ignore_ascii_case("true"),
                    None => properties
                        .get("lifecycle")
                        .is_some_and(|v| v.eq_ignore_ascii_case("prospect")),
                };
                is_prospect.then_some(IndexedProspect {
                    summary,
                    properties,
                })
            })
            .collect();

        let unfiltered_count = prospects.len() as i64;
        let search_terms: Vec<String> = search_query
            .unwrap_or("")
            .split_whitespace()
            .map(str::to_lowercase)
            .collect();
        let minimum_score = if minimum_score.is_finite() {
            minimum_score.max(0.0)
        } else {
            0.0
        };

        prospects.retain(|prospect| {
            if !search_terms.is_empty() {
                let searchable = prospect.searchable();
                if search_terms.iter().any(|term| !searchable.contains(term)) {
                    return false;
                }
            }
            if !statuses.is_empty() && !statuses.iter().any(|value| value == prospect.status()) {
                return false;
            }
            if !sources.is_empty() && !sources.iter().any(|value| value == prospect.source()) {
                return false;
            }
            if !industries.is_empty()
                && !industries.iter().any(|value| {
                    value == prospect.summary.account.industry.as_deref().unwrap_or("")
                })
            {
                return false;
            }
            if !enrichment.is_empty()
                && !enrichment
                    .iter()
                    .any(|value| value == prospect.enrichment())
            {
                return false;
            }
            if prospect.score() < minimum_score {
                return false;
            }
            if only_missing_domain
                && prospect
                    .summary
                    .account
                    .domain
                    .as_deref()
                    .is_some_and(|domain| !domain.trim().is_empty())
            {
                return false;
            }
            true
        });

        let ascending = sort_direction == Some("asc");
        prospects.sort_by(|left, right| {
            let ordering = match sort_field.unwrap_or("score") {
                "score" => left
                    .score()
                    .partial_cmp(&right.score())
                    .unwrap_or(Ordering::Equal),
                "status" => left.status().cmp(right.status()),
                "source" => left.source().cmp(right.source()),
                "industry" => left
                    .summary
                    .account
                    .industry
                    .as_deref()
                    .unwrap_or("")
                    .cmp(right.summary.account.industry.as_deref().unwrap_or("")),
                "completeness" => left.completeness().cmp(&right.completeness()),
                "updated" => left
                    .summary
                    .account
                    .updated_at
                    .cmp(&right.summary.account.updated_at),
                "custom" => {
                    return compare_prospect_custom_values(
                        left.property(sort_custom_field.unwrap_or("")),
                        right.property(sort_custom_field.unwrap_or("")),
                        sort_custom_field_type.unwrap_or("text"),
                        ascending,
                    )
                    .then_with(|| left.summary.account.name.cmp(&right.summary.account.name))
                    .then_with(|| left.summary.account.id.cmp(&right.summary.account.id));
                }
                _ => left.summary.account.name.cmp(&right.summary.account.name),
            };
            let ordering = if ascending {
                ordering
            } else {
                ordering.reverse()
            };
            ordering
                .then_with(|| left.summary.account.name.cmp(&right.summary.account.name))
                .then_with(|| left.summary.account.id.cmp(&right.summary.account.id))
        });

        let total_count = prospects.len();
        let page = prospects
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|prospect| prospect.summary)
            .collect::<Vec<_>>();
        let has_more = offset.saturating_add(page.len()) < total_count;

        Ok(ProspectPageResult {
            prospects: page,
            total_count: total_count as i64,
            unfiltered_count,
            has_more,
        })
    }

    /// Update an account
    pub fn update_account(
        &self,
        account_id: &str,
        name: Option<String>,
        domain: Option<String>,
        industry: Option<String>,
        stage: Option<String>,
        disqualified_reason: Option<String>,
        estimated_deal_size: Option<Option<i64>>,
        priority: Option<Option<String>>,
        people_overrides: Option<String>,
        custom_properties: Option<String>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let wall_now = chrono::Utc::now().timestamp();

        // Build dynamic update query based on provided fields
        let current = conn.query_row(
            "SELECT name, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, people_overrides, custom_properties, updated_at, priority FROM accounts WHERE id = ?1",
            params![account_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, i64>(9)?,
                    row.get::<_, Option<String>>(10)?,
                ))
            },
        )?;

        let next_updated_at = wall_now.max(current.9.saturating_add(1));

        let final_name = name.unwrap_or(current.0);
        let final_domain = normalize_account_domain_field(domain.or(current.1));
        let final_industry = industry.or(current.2);
        let current_stage = current.3.clone();
        let final_stage = stage.clone().or(current_stage.clone());
        let final_disqualified_reason = if final_stage.as_deref() == Some("Disqualified") {
            disqualified_reason.or(current.5)
        } else {
            None
        };
        // None = don't update, Some(None) = set to null, Some(Some(v)) = set to value
        let final_estimated_deal_size = match estimated_deal_size {
            Some(new_value) => new_value,
            None => current.6,
        };
        // None = don't update, Some(None) = clear priority, Some(Some(v)) = set priority
        let final_priority = match priority {
            Some(new_value) => new_value,
            None => current.10,
        };

        let final_people_overrides = people_overrides.or(current.7);
        let final_custom_properties = custom_properties.or(current.8);

        let stage_changed = stage.is_some() && final_stage != current_stage;
        let final_stage_entered_at = if stage_changed {
            final_stage.as_ref().map(|_| next_updated_at)
        } else {
            current.4
        };

        let final_slug = slugify_account_name(&final_name);

        // Only update the account row locally. Stage-transition audit rows are
        // authored by the server when the stage actually changes and arrive as
        // their own AccountStageTransition sync messages (realtime + HTTP pull),
        // so we no longer insert them here.
        conn.execute(
            "UPDATE accounts SET name = ?1, slug = ?2, domain = ?3, industry = ?4, stage = ?5, stage_entered_at = ?6, disqualified_reason = ?7, estimated_deal_size = ?8, priority = ?9, people_overrides = ?10, custom_properties = ?11, updated_at = ?12 WHERE id = ?13",
            params![final_name, final_slug, final_domain, final_industry, final_stage, final_stage_entered_at, final_disqualified_reason, final_estimated_deal_size, final_priority, final_people_overrides, final_custom_properties, next_updated_at, account_id],
        )?;

        debug!(account_id, stage_changed, "Updated account");
        Ok(())
    }

    /// Update custom properties for many accounts under one SQLite lock and
    /// transaction. This is used by background prospect-schema operations so
    /// a large attribute removal does not perform one foreground write per
    /// account.
    pub fn batch_update_account_custom_properties(
        &self,
        updates: &[(String, String)],
        allowed_vault_ids: &std::collections::HashSet<String>,
    ) -> Result<Vec<String>> {
        if updates.is_empty() {
            return Ok(Vec::new());
        }

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let wall_now = chrono::Utc::now().timestamp();
        let mut updated_ids = Vec::with_capacity(updates.len());

        for (account_id, custom_properties) in updates {
            let account_context = tx
                .query_row(
                    "SELECT vault_id, updated_at FROM accounts WHERE id = ?1",
                    params![account_id],
                    |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?)),
                )
                .optional()?;
            let Some((vault_id, current_updated_at)) = account_context else {
                anyhow::bail!("Account not found: {}", account_id);
            };
            let Some(vault_id) = vault_id else {
                anyhow::bail!("Account is not linked to a workspace: {}", account_id);
            };
            if !allowed_vault_ids.contains(&vault_id) {
                anyhow::bail!("Account is not in the active workspace: {}", account_id);
            }

            let next_updated_at = wall_now.max(current_updated_at.saturating_add(1));
            tx.execute(
                "UPDATE accounts SET custom_properties = ?1, updated_at = ?2 WHERE id = ?3",
                params![custom_properties, next_updated_at, account_id],
            )?;
            updated_ids.push(account_id.clone());
        }

        tx.commit()?;
        debug!(
            account_count = updated_ids.len(),
            "Batch-updated account custom properties"
        );
        Ok(updated_ids)
    }

    /// Get stage transition history, optionally filtered by account and/or
    /// scoped to a set of vault ids. The local DB holds transitions from any
    /// workspace the user has ever been in, so callers that surface activity
    /// to the user (e.g. the home timeline) MUST pass `vault_ids` to keep
    /// transitions from other workspaces from bleeding through as
    /// "unknown account" entries.
    pub fn get_account_stage_transitions(
        &self,
        account_id: Option<&str>,
        vault_ids: Option<&[String]>,
    ) -> Result<Vec<AccountStageTransition>> {
        // An explicit empty vault filter means "no active workspace" → no rows.
        if let Some(ids) = vault_ids {
            if ids.is_empty() {
                return Ok(Vec::new());
            }
        }

        let conn = self.conn.lock().unwrap();

        let mut where_clauses: Vec<String> = Vec::new();
        let mut where_params: Vec<SqlValue> = Vec::new();

        if let Some(ids) = vault_ids {
            let placeholders: Vec<&str> = vec!["?"; ids.len()];
            where_clauses.push(format!("a.vault_id IN ({})", placeholders.join(", ")));
            for vault_id in ids {
                where_params.push(SqlValue::from(vault_id.clone()));
            }
        }

        if let Some(account_id) = account_id {
            where_clauses.push("t.account_id = ?".to_string());
            where_params.push(SqlValue::from(account_id.to_string()));
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        // JOIN to accounts so we can vault-scope (account_stage_transitions
        // itself has no vault_id column).
        let sql = format!(
            "SELECT t.id, t.account_id, t.from_stage, t.to_stage, t.transitioned_at
             FROM account_stage_transitions t
             JOIN accounts a ON a.id = t.account_id
             {}
             ORDER BY t.transitioned_at DESC",
            where_sql
        );

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(where_params.iter()), |row| {
                Ok(AccountStageTransition {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    from_stage: row.get(2)?,
                    to_stage: row.get(3)?,
                    transitioned_at: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Apply a server-authored stage transition to the local DB. Transitions
    /// are append-only so we use INSERT OR IGNORE keyed on the server-supplied
    /// UUID — replaying the same transition from pull + realtime is a no-op.
    pub fn upsert_account_stage_transition_from_cloud(
        &self,
        id: &str,
        account_id: &str,
        from_stage: Option<&str>,
        to_stage: Option<&str>,
        transitioned_at: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO account_stage_transitions
             (id, account_id, from_stage, to_stage, transitioned_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, account_id, from_stage, to_stage, transitioned_at],
        )?;
        Ok(())
    }

    /// Set assignees for an account
    pub fn set_account_assignees(&self, account_id: &str, assignees: Vec<String>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let local_updated_at: i64 = conn.query_row(
            "SELECT COALESCE(updated_at, 0) FROM accounts WHERE id = ?1",
            params![account_id],
            |row| row.get(0),
        )?;
        let now = chrono::Utc::now()
            .timestamp()
            .max(local_updated_at.saturating_add(1));
        let assignees_json = serde_json::to_string(&assignees).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "UPDATE accounts SET assignees = ?1, updated_at = ?2 WHERE id = ?3",
            params![assignees_json, now, account_id],
        )?;

        debug!(account_id, "Updated account assignees");
        Ok(())
    }

    /// Delete an account (sessions will have account_id set to NULL)
    pub fn delete_account(&self, account_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Delete account notes first
        conn.execute(
            "DELETE FROM account_notes WHERE account_id = ?1",
            params![account_id],
        )?;
        // Delete the account (sessions will have account_id set to NULL due to ON DELETE SET NULL)
        conn.execute("DELETE FROM accounts WHERE id = ?1", params![account_id])?;

        debug!(account_id, "Deleted account");
        Ok(())
    }

    // ==================== Parent Account Methods ====================

    /// Set the parent account for an account (member_account belongs to parent_account).
    /// Replaces any existing parent assignment for this member.
    pub fn set_account_parent(
        &self,
        member_account_id: &str,
        parent_account_id: &str,
    ) -> Result<()> {
        if member_account_id == parent_account_id {
            anyhow::bail!("An account cannot be its own parent");
        }
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        // Remove any existing parent assignment for this member first (1 member → 1 parent)
        conn.execute(
            "DELETE FROM account_agencies WHERE member_account_id = ?1",
            params![member_account_id],
        )?;
        conn.execute(
            "INSERT INTO account_agencies (agency_account_id, member_account_id, created_at)
             VALUES (?1, ?2, ?3)",
            params![parent_account_id, member_account_id, now],
        )?;
        Ok(())
    }

    /// Remove the parent account assignment for an account.
    pub fn remove_account_parent(&self, member_account_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM account_agencies WHERE member_account_id = ?1",
            params![member_account_id],
        )?;
        Ok(())
    }

    /// Get the parent account for a given member account, if any.
    pub fn get_account_parent(&self, member_account_id: &str) -> Result<Option<Account>> {
        let conn = self.conn.lock().unwrap();
        let result = conn.query_row(
            "SELECT a.id, a.name, a.slug, a.domain, a.industry, a.stage, a.stage_entered_at,
                    a.disqualified_reason, a.estimated_deal_size, a.priority, a.people_overrides, a.custom_properties,
                    a.vault_id, a.assignees, a.created_at, a.updated_at
             FROM accounts a
             INNER JOIN account_agencies aa ON a.id = aa.agency_account_id
             WHERE aa.member_account_id = ?1",
            params![member_account_id],
            |row| {
                let assignees_json: Option<String> = row.get(13)?;
                let assignees: Vec<String> = assignees_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                Ok(Account {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    slug: row.get(2)?,
                    domain: row.get(3)?,
                    industry: row.get(4)?,
                    stage: row.get(5)?,
                    stage_entered_at: row.get(6)?,
                    disqualified_reason: row.get(7)?,
                    estimated_deal_size: row.get(8)?,
                    priority: row.get(9)?,
                    people_overrides: row.get(10)?,
                    custom_properties: row.get(11)?,
                    vault_id: row.get(12)?,
                    assignees,
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                })
            },
        );
        match result {
            Ok(account) => Ok(Some(account)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Get all member accounts for a given parent account.
    pub fn get_parent_account_members(&self, parent_account_id: &str) -> Result<Vec<Account>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT a.id, a.name, a.slug, a.domain, a.industry, a.stage, a.stage_entered_at,
                    a.disqualified_reason, a.estimated_deal_size, a.priority, a.people_overrides, a.custom_properties,
                    a.vault_id, a.assignees, a.created_at, a.updated_at
             FROM accounts a
             INNER JOIN account_agencies aa ON a.id = aa.member_account_id
             WHERE aa.agency_account_id = ?1
             ORDER BY a.name ASC",
        )?;
        let accounts = stmt
            .query_map(params![parent_account_id], |row| {
                let assignees_json: Option<String> = row.get(13)?;
                let assignees: Vec<String> = assignees_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                Ok(Account {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    slug: row.get(2)?,
                    domain: row.get(3)?,
                    industry: row.get(4)?,
                    stage: row.get(5)?,
                    stage_entered_at: row.get(6)?,
                    disqualified_reason: row.get(7)?,
                    estimated_deal_size: row.get(8)?,
                    priority: row.get(9)?,
                    people_overrides: row.get(10)?,
                    custom_properties: row.get(11)?,
                    vault_id: row.get(12)?,
                    assignees,
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(accounts)
    }

    /// Find account by domain
    pub fn find_account_by_domain(&self, domain: &str) -> Result<Option<Account>> {
        let candidates = split_account_domains(domain);
        if candidates.is_empty() {
            return Ok(None);
        }

        for candidate in candidates {
            if let Some(account) = self.find_account_by_normalized_domain(&candidate)? {
                return Ok(Some(account));
            }
        }

        Ok(None)
    }

    /// Find account by domain within a specific vault.
    pub fn find_account_by_domain_in_vault(
        &self,
        domain: &str,
        vault_id: &str,
    ) -> Result<Option<Account>> {
        let candidates = split_account_domains(domain);
        if candidates.is_empty() {
            return Ok(None);
        }

        for candidate in candidates {
            if let Some(account) =
                self.find_account_by_normalized_domain_in_vault(&candidate, vault_id)?
            {
                return Ok(Some(account));
            }
        }

        Ok(None)
    }

    /// Find account by normalized domain (handles various URL formats)
    /// Matches domains like "example.com" against stored values like "https://www.example.com/"
    pub fn find_account_by_normalized_domain(&self, email_domain: &str) -> Result<Option<Account>> {
        let conn = self.conn.lock().unwrap();
        let email_domain_lower = email_domain.to_lowercase();

        // Get all accounts and check domain match with normalization
        let mut stmt = conn.prepare(
            "SELECT id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at
             FROM accounts WHERE domain IS NOT NULL"
        )?;

        let accounts = stmt.query_map([], |row| {
            Ok(Account {
                id: row.get(0)?,
                name: row.get(1)?,
                slug: row.get(2)?,
                domain: row.get(3)?,
                industry: row.get(4)?,
                stage: row.get(5)?,
                stage_entered_at: row.get(6)?,
                disqualified_reason: row.get(7)?,
                estimated_deal_size: row.get(8)?,
                priority: row.get(9)?,
                people_overrides: row.get(10)?,
                custom_properties: row.get(11)?,
                vault_id: row.get(12)?,
                assignees: SessionDB::parse_assignees(row.get(13)?),
                created_at: row.get(14)?,
                updated_at: row.get(15)?,
            })
        })?;

        for account_result in accounts {
            let account = account_result?;
            if let Some(ref stored_domain) = account.domain {
                for domain_candidate in split_account_domains(stored_domain) {
                    let normalized = normalize_domain_for_match(&domain_candidate);
                    let email_domain_prefix = email_domain_lower.split('.').next().unwrap_or("");

                    let normalized_matches = normalized == email_domain_lower
                        || normalized == email_domain_prefix
                        || email_domain_lower.ends_with(&format!(".{}", normalized))
                        || normalized.ends_with(&format!(".{}", email_domain_lower));

                    if normalized_matches {
                        return Ok(Some(account));
                    }
                }
            }
        }

        Ok(None)
    }

    /// Find account by normalized domain but restrict to a specific vault.
    pub fn find_account_by_normalized_domain_in_vault(
        &self,
        email_domain: &str,
        vault_id: &str,
    ) -> Result<Option<Account>> {
        let conn = self.conn.lock().unwrap();
        let Some(requested) = ida_sync::company_domain_key(email_domain) else {
            return Ok(None);
        };
        let mut stmt = conn.prepare(
            "SELECT id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at
             FROM accounts WHERE domain IS NOT NULL AND vault_id = ?1",
        )?;

        let accounts = stmt.query_map([vault_id], |row| {
            Ok(Account {
                id: row.get(0)?,
                name: row.get(1)?,
                slug: row.get(2)?,
                domain: row.get(3)?,
                industry: row.get(4)?,
                stage: row.get(5)?,
                stage_entered_at: row.get(6)?,
                disqualified_reason: row.get(7)?,
                estimated_deal_size: row.get(8)?,
                priority: row.get(9)?,
                people_overrides: row.get(10)?,
                custom_properties: row.get(11)?,
                vault_id: row.get(12)?,
                assignees: SessionDB::parse_assignees(row.get(13)?),
                created_at: row.get(14)?,
                updated_at: row.get(15)?,
            })
        })?;

        for account_result in accounts {
            let account = account_result?;
            if let Some(ref stored_domain) = account.domain {
                for domain_candidate in split_account_domains(stored_domain) {
                    if ida_sync::company_domain_key(&domain_candidate).as_ref() == Some(&requested)
                    {
                        return Ok(Some(account));
                    }
                }
            }
        }

        Ok(None)
    }

    /// Get the most recently updated session linked to a calendar event.
    /// When owner_email is provided, only returns rows for that calendar owner.
    pub fn get_session_id_for_calendar_event(
        &self,
        event_id: &str,
        owner_email: Option<&str>,
    ) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let event_id = event_id.trim();
        if event_id.is_empty() {
            return Ok(None);
        }

        let result: rusqlite::Result<String> = if let Some(owner_email) = owner_email {
            conn.query_row(
                "SELECT id FROM sessions
                 WHERE calendar_event_id = ?1
                   AND LOWER(owner_email) = LOWER(?2)
                 ORDER BY COALESCE(updated_at, 0) DESC, created_at DESC, id DESC
                 LIMIT 1",
                params![event_id, owner_email],
                |row| row.get::<_, String>(0),
            )
        } else {
            conn.query_row(
                "SELECT id FROM sessions
                 WHERE calendar_event_id = ?1
                 ORDER BY COALESCE(updated_at, 0) DESC, created_at DESC, id DESC
                 LIMIT 1",
                params![event_id],
                |row| row.get::<_, String>(0),
            )
        };

        match result {
            Ok(id) => Ok(Some(id)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Link a session to an account
    pub fn link_session_to_account(&self, session_id: &str, account_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Verify the account exists before linking.
        let account_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE id = ?1)",
            params![account_id],
            |row| row.get(0),
        )?;
        if !account_exists {
            anyhow::bail!("Cannot link session {session_id} to non-existent account {account_id}");
        }

        let session_vault_id: Option<String> = conn.query_row(
            "SELECT vault_id FROM sessions WHERE id = ?1",
            params![session_id],
            |row| row.get(0),
        )?;

        let account_vault_id: Option<String> = conn.query_row(
            "SELECT vault_id FROM accounts WHERE id = ?1",
            params![account_id],
            |row| row.get(0),
        )?;

        let session_vault = session_vault_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Session {session_id} is missing vault_id"))?;
        let account_vault = account_vault_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Account {account_id} is missing vault_id"))?;

        if session_vault != account_vault {
            anyhow::bail!(
                "Cannot link session {} (vault {}) to account {} (vault {})",
                session_id,
                session_vault,
                account_id,
                account_vault
            );
        }

        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET account_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![account_id, now, session_id],
        )?;
        debug!(%session_id, %account_id, "Linked session to account");
        Ok(())
    }

    /// Set the vault_id for a session (used for sharing)
    pub fn set_session_vault_id(&self, session_id: &str, vault_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET vault_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![vault_id, now, session_id],
        )?;
        debug!(session_id = %session_id, vault_id = ?vault_id, "Updated session vault_id");
        Ok(())
    }

    /// Backfill legacy rows that predate vault scoping.
    ///
    /// Strategy:
    /// 1) If a session is linked to an account with a vault_id, inherit that vault_id.
    /// 2) Any remaining unscoped sessions are assigned to the provided default vault.
    /// 3) Any unscoped accounts are assigned to the provided default vault.
    /// 4) Any unscoped talk tracks are assigned to the provided default vault.
    ///
    /// This is idempotent and safe to run on every startup.
    pub fn backfill_legacy_vault_ids(
        &self,
        default_vault_id: &str,
    ) -> Result<LegacyVaultBackfillReport> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().timestamp();

        let sessions_from_account_vault = tx.execute(
            "UPDATE sessions
             SET vault_id = (
                 SELECT a.vault_id
                 FROM accounts a
                 WHERE a.id = sessions.account_id
             ),
                 updated_at = ?1
             WHERE (sessions.vault_id IS NULL OR length(trim(sessions.vault_id)) = 0)
               AND sessions.account_id IS NOT NULL
               AND EXISTS (
                   SELECT 1
                   FROM accounts a
                   WHERE a.id = sessions.account_id
                     AND a.vault_id IS NOT NULL
                     AND length(trim(a.vault_id)) > 0
               )",
            params![now],
        )?;

        let sessions_to_default_vault = tx.execute(
            "UPDATE sessions
             SET vault_id = ?1,
                 updated_at = ?2
             WHERE vault_id IS NULL OR length(trim(vault_id)) = 0",
            params![default_vault_id, now],
        )?;

        let accounts_to_default_vault = tx.execute(
            "UPDATE accounts
             SET vault_id = ?1,
                 updated_at = ?2
             WHERE vault_id IS NULL OR length(trim(vault_id)) = 0",
            params![default_vault_id, now],
        )?;

        // Repair cross-vault account links from legacy bugs by aligning an account's vault_id
        // when all of its linked sessions point to the same (different) vault.
        let accounts_aligned_to_linked_sessions_vault = tx.execute(
            "UPDATE accounts
                         SET vault_id = (
                                        SELECT s.vault_id
                                        FROM sessions s
                                        WHERE s.account_id = accounts.id
                                            AND s.vault_id IS NOT NULL
                                            AND length(trim(s.vault_id)) > 0
                                        GROUP BY s.vault_id
                                        ORDER BY COUNT(*) DESC
                                        LIMIT 1
                                 ),
                                 updated_at = ?1
                         WHERE EXISTS (
                                 SELECT 1
                                 FROM sessions s
                                 WHERE s.account_id = accounts.id
                                     AND s.vault_id IS NOT NULL
                                     AND length(trim(s.vault_id)) > 0
                                     AND s.vault_id <> accounts.vault_id
                         )
                             AND NOT EXISTS (
                                 SELECT 1
                                 FROM sessions s
                                 WHERE s.account_id = accounts.id
                                     AND s.vault_id IS NOT NULL
                                     AND length(trim(s.vault_id)) > 0
                                     AND s.vault_id = accounts.vault_id
                         )",
            params![now],
        )?;

        let talk_tracks_to_default_vault = tx.execute(
            "UPDATE talk_tracks
             SET vault_id = ?1,
                 updated_at = ?2
             WHERE vault_id IS NULL OR length(trim(vault_id)) = 0",
            params![default_vault_id, now],
        )?;

        tx.commit()?;

        Ok(LegacyVaultBackfillReport {
            sessions_from_account_vault,
            sessions_to_default_vault,
            accounts_to_default_vault,
            accounts_aligned_to_linked_sessions_vault,
            talk_tracks_to_default_vault,
        })
    }

    /// Unlink a session from its account
    pub fn unlink_session_from_account(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE sessions SET account_id = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, session_id],
        )?;
        debug!(session_id, "Unlinked session from account");
        Ok(())
    }

    /// Get all sessions for an account
    pub fn get_account_sessions(
        &self,
        account_id: &str,
        owner_email: Option<&str>,
        include_shared: bool,
    ) -> Result<Vec<Session>> {
        let conn = self.conn.lock().unwrap();
        let (query, params) = if include_shared || owner_email.is_none() {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 WHERE s.account_id = ?1
                 ORDER BY s.created_at DESC",
                params![account_id],
            )
        } else {
            (
                "SELECT s.id, s.title, s.created_at, s.ended_at, s.total_duration, s.metadata,
                        s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.account_id, a.name, s.vault_id, s.owner_email, s.updated_at
                 FROM sessions s
                 LEFT JOIN accounts a ON s.account_id = a.id
                 WHERE s.account_id = ?1
                   AND (
                        LOWER(TRIM(COALESCE(s.owner_email, ''))) = LOWER(TRIM(?2))
                        OR (
                            TRIM(COALESCE(s.owner_email, '')) = ''
                            AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')
                        )
                   )
                 ORDER BY s.created_at DESC",
                params![account_id, owner_email],
            )
        };

        let mut stmt = conn.prepare(query)?;
        let sessions = stmt
            .query_map(params, |row| {
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    slug: None,
                    created_at: row.get(2)?,
                    ended_at: row.get(3)?,
                    total_duration: row.get(4)?,
                    metadata: row.get(5)?,
                    calendar_event_id: row.get(6)?,
                    calendar_event_status: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    calendar_event_start: row.get(9)?,
                    calendar_event_end: row.get(10)?,
                    meeting_class: row.get(11)?,
                    account_id: row.get(12)?,
                    account_name: row.get(13)?,
                    vault_id: row.get(14)?,
                    owner_email: row.get(15)?,
                    updated_at: row.get(16)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(sessions)
    }

    // ==================== Account Notes Methods ====================

    /// Get a single account note by its id.
    pub fn get_account_note(&self, note_id: &str) -> Result<Option<AccountNote>> {
        let conn = self.conn.lock().unwrap();

        let result = conn.query_row(
            "SELECT id, account_id, title, content, crdt_state, created_at, updated_at
             FROM account_notes WHERE id = ?1",
            params![note_id],
            |row| {
                Ok(AccountNote {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    crdt_state: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            },
        );

        match result {
            Ok(note) => Ok(Some(note)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Get all notes for an account
    pub fn get_account_notes(&self, account_id: &str) -> Result<Vec<AccountNote>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, account_id, title, content, crdt_state, created_at, updated_at
             FROM account_notes WHERE account_id = ?1 ORDER BY updated_at DESC",
        )?;

        let notes = stmt
            .query_map(params![account_id], |row| {
                Ok(AccountNote {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    crdt_state: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(notes)
    }

    // ==================== Account Tasks Methods ====================

    fn get_next_meeting_due_date_for_account(
        conn: &Connection,
        account_id: &str,
        now_ts: i64,
    ) -> Result<Option<String>> {
        let next_start_ts: Option<i64> = conn
            .query_row(
                "SELECT MIN(CAST(strftime('%s', calendar_event_start) AS INTEGER))
                 FROM sessions
                 WHERE account_id = ?1
                   AND calendar_event_start IS NOT NULL
                   AND COALESCE(
                     CAST(strftime('%s', calendar_event_end) AS INTEGER),
                     CAST(strftime('%s', calendar_event_start) AS INTEGER) + 3600
                   ) > ?2",
                params![account_id, now_ts],
                |row| row.get(0),
            )
            .optional()?
            .flatten();

        let Some(next_start_ts) = next_start_ts else {
            return Ok(None);
        };

        let Some(local_dt) = chrono::Local.timestamp_opt(next_start_ts, 0).single() else {
            return Ok(None);
        };

        Ok(Some(local_dt.date_naive().format("%Y-%m-%d").to_string()))
    }

    pub fn sync_next_meeting_due_dates_for_account_tasks(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        let mut stmt = conn.prepare(
            "SELECT id, account_id, due_date, crdt_state
             FROM account_tasks
             WHERE account_id IS NOT NULL
               AND due_date IS NOT NULL
               AND due_date GLOB '????-??-??|next_meeting'",
        )?;

        let task_rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut changed_task_ids = Vec::new();
        let mut next_due_by_account = std::collections::HashMap::<String, Option<String>>::new();

        for (task_id, account_id, current_due_date, current_crdt_state) in task_rows {
            let next_due_date = if let Some(cached) = next_due_by_account.get(&account_id) {
                cached.clone()
            } else {
                let computed =
                    SessionDB::get_next_meeting_due_date_for_account(&conn, &account_id, now)?;
                next_due_by_account.insert(account_id, computed.clone());
                computed
            };

            let Some(next_due_date) = next_due_date else {
                continue;
            };

            let next_due_value = format!("{}{}", next_due_date, NEXT_MEETING_DUE_DATE_SUFFIX);
            if current_due_date.as_deref() == Some(next_due_value.as_str()) {
                continue;
            }

            let next_crdt_state =
                note_crdt::bump_fields(current_crdt_state.as_deref(), &["due_date"], "local", now);

            conn.execute(
                "UPDATE account_tasks
                 SET due_date = ?1,
                     crdt_state = ?2,
                     updated_at = ?3
                 WHERE id = ?4",
                params![next_due_value, next_crdt_state, now, task_id],
            )?;

            changed_task_ids.push(task_id);
        }

        Ok(changed_task_ids)
    }

    pub fn get_account_task(&self, task_id: &str) -> Result<Option<AccountTask>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at
             FROM account_tasks
             WHERE id = ?1",
            params![task_id],
            |row| {
                let completed_flag: i64 = row.get(7)?;
                let assignees_raw: Option<String> = row.get(8)?;
                Ok(AccountTask {
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    title: row.get(3)?,
                    details: row.get(4)?,
                    due_date: row.get(5)?,
                    status: row.get(6)?,
                    completed: completed_flag != 0,
                    assignees: SessionDB::parse_assignees(assignees_raw),
                    crdt_state: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.into())
    }

    pub fn get_account_tasks(&self, account_id: &str) -> Result<Vec<AccountTask>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at
             FROM account_tasks
             WHERE account_id = ?1
               ORDER BY completed ASC, COALESCE(due_date, '9999-12-31') ASC, created_at DESC",
        )?;

        let tasks = stmt
            .query_map(params![account_id], |row| {
                let completed_flag: i64 = row.get(7)?;
                let assignees_raw: Option<String> = row.get(8)?;
                Ok(AccountTask {
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    title: row.get(3)?,
                    details: row.get(4)?,
                    due_date: row.get(5)?,
                    status: row.get(6)?,
                    completed: completed_flag != 0,
                    assignees: SessionDB::parse_assignees(assignees_raw),
                    crdt_state: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(tasks)
    }

    pub fn get_all_account_tasks(&self) -> Result<Vec<AccountTaskWithAccount>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT t.id,
                    t.vault_id,
                    t.account_id,
                    COALESCE(a.name, 'No account') as account_name,
                    t.title,
                    t.details,
                    t.due_date,
                    t.status,
                    t.completed,
                    t.assignees,
                    t.created_at,
                    t.updated_at
             FROM account_tasks t
             LEFT JOIN accounts a ON a.id = t.account_id
               ORDER BY t.completed ASC, COALESCE(t.due_date, '9999-12-31') ASC, t.created_at DESC",
        )?;

        let tasks = stmt
            .query_map([], |row| {
                let completed_flag: i64 = row.get(8)?;
                let assignees_raw: Option<String> = row.get(9)?;
                Ok(AccountTaskWithAccount {
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    account_name: row.get(3)?,
                    title: row.get(4)?,
                    details: row.get(5)?,
                    due_date: row.get(6)?,
                    status: row.get(7)?,
                    completed: completed_flag != 0,
                    assignees: SessionDB::parse_assignees(assignees_raw),
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(tasks)
    }

    pub fn get_tasks_page(
        &self,
        active_vault_ids: &[String],
        search_query: Option<&str>,
        account_id: Option<&str>,
        filter_option: Option<&str>,
        sort_option: Option<&str>,
        custom_order: &[String],
        limit: usize,
        offset: usize,
    ) -> Result<TaskPageResult> {
        if active_vault_ids.is_empty() {
            return Ok(TaskPageResult {
                tasks: Vec::new(),
                total_count: 0,
                has_more: false,
            });
        }

        let conn = self.conn.lock().unwrap();

        let mut where_clauses: Vec<String> = Vec::new();
        let mut where_params: Vec<SqlValue> = Vec::new();

        // Prefer the task's explicit vault. The account fallback only supports
        // databases from before task vault scoping was introduced.
        let mut vault_placeholders: Vec<&str> = Vec::new();
        for vault_id in active_vault_ids {
            vault_placeholders.push("?");
            where_params.push(SqlValue::from(vault_id.clone()));
        }
        where_clauses.push(format!(
            "COALESCE(NULLIF(TRIM(t.vault_id), ''), a.vault_id) IN ({})",
            vault_placeholders.join(", ")
        ));

        // Search — split into terms so "auth 4410" matches "authentication flow (#4410)"
        if let Some(query) = search_query {
            let terms: Vec<&str> = query.split_whitespace().collect();
            for term in &terms {
                let like_value = format!("%{}%", term.to_lowercase());
                where_clauses.push(
                    "(LOWER(t.title) LIKE ? OR LOWER(COALESCE(t.details, '')) LIKE ? OR LOWER(COALESCE(a.name, '')) LIKE ?)".to_string(),
                );
                where_params.push(SqlValue::from(like_value.clone()));
                where_params.push(SqlValue::from(like_value.clone()));
                where_params.push(SqlValue::from(like_value));
            }
        }

        // Account filter
        if let Some(aid) = account_id {
            let trimmed = aid.trim();
            if !trimmed.is_empty() {
                where_clauses.push("t.account_id = ?".to_string());
                where_params.push(SqlValue::from(trimmed.to_string()));
            }
        }

        // Filter option
        if let Some(filter) = filter_option {
            match filter {
                "open" => {
                    where_clauses.push(
                        "t.completed = 0 AND t.status NOT IN ('done', 'canceled')".to_string(),
                    );
                }
                "completed" => {
                    where_clauses
                        .push("(t.completed = 1 OR t.status IN ('done', 'canceled'))".to_string());
                }
                "due-today" => {
                    where_clauses.push("t.completed = 0 AND t.status NOT IN ('done', 'canceled') AND t.due_date = date('now', 'localtime')".to_string());
                }
                "overdue" => {
                    where_clauses.push("t.completed = 0 AND t.status NOT IN ('done', 'canceled') AND t.due_date IS NOT NULL AND t.due_date < date('now', 'localtime')".to_string());
                }
                "has-due-date" => {
                    where_clauses.push("t.due_date IS NOT NULL AND t.due_date != ''".to_string());
                }
                "has-details" => {
                    where_clauses
                        .push("t.details IS NOT NULL AND TRIM(t.details) != ''".to_string());
                }
                _ => {
                    if let Some(id) = filter.strip_prefix("account-") {
                        let trimmed = id.trim();
                        if !trimmed.is_empty() {
                            where_clauses.push("t.account_id = ?".to_string());
                            where_params.push(SqlValue::from(trimmed.to_string()));
                        }
                    }
                }
            }
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        // Count query
        let count_sql = format!(
            "SELECT COUNT(*) FROM account_tasks t LEFT JOIN accounts a ON a.id = t.account_id {}",
            where_sql
        );
        let total_count: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(where_params.iter()),
            |row| row.get(0),
        )?;

        if total_count == 0 {
            return Ok(TaskPageResult {
                tasks: Vec::new(),
                total_count,
                has_more: false,
            });
        }

        // Keep custom ordering ahead of pagination. A JSON parameter avoids
        // SQLite bind-variable limits for large saved task lists.
        let mut order_params: Vec<SqlValue> = Vec::new();
        // Sort
        let order_by_sql = match sort_option.unwrap_or("due-asc") {
            "custom" => {
                order_params.push(SqlValue::from(serde_json::to_string(custom_order)?));
                "ORDER BY COALESCE((SELECT CAST(key AS INTEGER) FROM json_each(?) WHERE value = t.id LIMIT 1), 9223372036854775807) ASC, t.created_at DESC, t.id ASC".to_string()
            }
            "updated-desc" => "ORDER BY t.updated_at DESC".to_string(),
            "updated-asc" => "ORDER BY t.updated_at ASC".to_string(),
            "due-desc" => "ORDER BY t.completed ASC, COALESCE(t.due_date, '0000-00-00') DESC, t.created_at DESC".to_string(),
            "title-asc" => "ORDER BY LOWER(t.title) ASC, t.created_at DESC".to_string(),
            "title-desc" => "ORDER BY LOWER(t.title) DESC, t.created_at DESC".to_string(),
            _ => "ORDER BY t.completed ASC, COALESCE(t.due_date, '9999-12-31') ASC, t.created_at DESC".to_string(),
        };

        let data_sql = format!(
            "SELECT t.id, t.vault_id, t.account_id, COALESCE(a.name, 'No account') as account_name,
                    t.title, t.details, t.due_date, t.status, t.completed, t.assignees,
                    t.created_at, t.updated_at
             FROM account_tasks t
             LEFT JOIN accounts a ON a.id = t.account_id
             {} {} LIMIT ? OFFSET ?",
            where_sql, order_by_sql
        );

        let mut data_params = where_params;
        data_params.extend(order_params);
        data_params.push(SqlValue::from(limit as i64));
        data_params.push(SqlValue::from(offset as i64));

        let mut stmt = conn.prepare(&data_sql)?;
        let tasks = stmt
            .query_map(rusqlite::params_from_iter(data_params.iter()), |row| {
                let completed_flag: i64 = row.get(8)?;
                let assignees_raw: Option<String> = row.get(9)?;
                Ok(AccountTaskWithAccount {
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    account_name: row.get(3)?,
                    title: row.get(4)?,
                    details: row.get(5)?,
                    due_date: row.get(6)?,
                    status: row.get(7)?,
                    completed: completed_flag != 0,
                    assignees: SessionDB::parse_assignees(assignees_raw),
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let has_more = (offset + tasks.len()) < total_count as usize;

        Ok(TaskPageResult {
            tasks,
            total_count,
            has_more,
        })
    }

    pub fn create_account_task(
        &self,
        vault_id: &str,
        account_id: Option<&str>,
        title: String,
        details: Option<String>,
        due_date: Option<String>,
        status: String,
        assignees: Vec<String>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let completed = if status == "done" { 1 } else { 0 };
        let id = Uuid::new_v4().to_string();
        let crdt_state = note_crdt::bump_fields(
            None,
            &[
                "account_id",
                "title",
                "details",
                "due_date",
                "status",
                "completed",
                "assignees",
            ],
            "local",
            now,
        );
        let assignees_json = serde_json::to_string(&assignees).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "INSERT INTO account_tasks (id, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at, cloud_sync_version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0)",
            params![
                id,
                vault_id,
                account_id,
                title,
                details,
                due_date,
                status,
                completed,
                assignees_json,
                crdt_state,
                now,
                now
            ],
        )?;
        Ok(id)
    }

    pub fn update_account_task(
        &self,
        task_id: &str,
        account_id: Option<&str>,
        title: String,
        details: Option<String>,
        due_date: Option<String>,
        status: String,
        completed: bool,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let wall_now = chrono::Utc::now().timestamp();
        let completed_flag = if status == "done" || completed { 1 } else { 0 };

        let existing_meta: Option<(
            Option<String>,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
            String,
            i64,
            i64,
        )> = conn
            .query_row(
                "SELECT crdt_state, account_id, title, details, due_date, status, completed, updated_at FROM account_tasks WHERE id = ?1",
                params![task_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )
            .optional()?;

        let next_updated_at = wall_now.max(
            existing_meta
                .as_ref()
                .map(|meta| meta.7.saturating_add(1))
                .unwrap_or(wall_now),
        );

        let changed_fields = if let Some((
            _,
            local_account_id,
            local_title,
            local_details,
            local_due_date,
            local_status,
            local_completed,
            _,
        )) = &existing_meta
        {
            let mut fields = Vec::new();
            if local_account_id.as_deref() != account_id {
                fields.push("account_id");
            }
            if local_title != &title {
                fields.push("title");
            }
            if local_details.as_deref() != details.as_deref() {
                fields.push("details");
            }
            if local_due_date.as_deref() != due_date.as_deref() {
                fields.push("due_date");
            }
            if local_status != &status {
                fields.push("status");
            }
            if *local_completed != completed_flag {
                fields.push("completed");
            }
            fields
        } else {
            vec![
                "account_id",
                "title",
                "details",
                "due_date",
                "status",
                "completed",
            ]
        };

        let existing_crdt_state = existing_meta.as_ref().and_then(|meta| meta.0.as_deref());
        let next_crdt_state = if changed_fields.is_empty() {
            existing_meta.and_then(|meta| meta.0)
        } else {
            note_crdt::bump_fields(
                existing_crdt_state,
                &changed_fields,
                "local",
                next_updated_at,
            )
        };

        conn.execute(
            "UPDATE account_tasks
             SET account_id = ?1,
                 title = ?2,
                 details = ?3,
                 due_date = ?4,
                 status = ?5,
                 completed = ?6,
                 crdt_state = ?7,
                 updated_at = ?8
             WHERE id = ?9",
            params![
                account_id,
                title,
                details,
                due_date,
                status,
                completed_flag,
                next_crdt_state,
                next_updated_at,
                task_id
            ],
        )?;
        Ok(())
    }

    pub fn delete_account_task(&self, task_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM account_tasks WHERE id = ?1", params![task_id])?;
        Ok(())
    }

    /// Set assignees for a task
    pub fn set_task_assignees(&self, task_id: &str, assignees: Vec<String>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let wall_now = chrono::Utc::now().timestamp();
        let assignees_json = serde_json::to_string(&assignees).unwrap_or_else(|_| "[]".to_string());
        let existing_meta: Option<(Option<String>, i64)> = conn
            .query_row(
                "SELECT crdt_state, updated_at FROM account_tasks WHERE id = ?1",
                params![task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .map(|(crdt_state, updated_at)| (crdt_state, updated_at));

        let next_updated_at = wall_now.max(
            existing_meta
                .as_ref()
                .map(|(_, updated_at)| updated_at.saturating_add(1))
                .unwrap_or(wall_now),
        );

        let existing_crdt_state = existing_meta
            .as_ref()
            .and_then(|(crdt_state, _)| crdt_state.as_deref());
        let next_crdt_state = note_crdt::bump_fields(
            existing_crdt_state,
            &["assignees"],
            "local",
            next_updated_at,
        );

        conn.execute(
            "UPDATE account_tasks SET assignees = ?1, crdt_state = ?2, updated_at = ?3 WHERE id = ?4",
            params![assignees_json, next_crdt_state, next_updated_at, task_id],
        )?;

        debug!(task_id, "Updated task assignees");
        Ok(())
    }

    // ==================== Account Comments Methods ====================

    pub fn get_account_comments(&self, account_id: &str) -> Result<Vec<AccountComment>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, account_id, parent_id, author_email, content, created_at, updated_at
             FROM account_comments
             WHERE account_id = ?1
             ORDER BY created_at ASC",
        )?;

        let comments = stmt
            .query_map(params![account_id], |row| {
                Ok(AccountComment {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    parent_id: row.get(2)?,
                    author_email: row.get(3)?,
                    content: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(comments)
    }

    pub fn get_recent_account_comments(
        &self,
        active_vault_ids: &[String],
        limit: usize,
    ) -> Result<Vec<AccountComment>> {
        if active_vault_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap();
        let vault_placeholders = vec!["?"; active_vault_ids.len()].join(", ");
        let sql = format!(
            "SELECT c.id, c.account_id, c.parent_id, c.author_email, c.content, c.created_at, c.updated_at
             FROM account_comments c
             JOIN accounts a ON a.id = c.account_id
             WHERE a.vault_id IN ({})
             ORDER BY MAX(c.created_at, c.updated_at) DESC
             LIMIT ?",
            vault_placeholders
        );

        let mut query_params: Vec<SqlValue> = active_vault_ids
            .iter()
            .cloned()
            .map(SqlValue::from)
            .collect();
        query_params.push(SqlValue::from(limit as i64));

        let mut stmt = conn.prepare(&sql)?;
        let comments = stmt
            .query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
                Ok(AccountComment {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    parent_id: row.get(2)?,
                    author_email: row.get(3)?,
                    content: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(comments)
    }

    pub fn add_account_comment(
        &self,
        account_id: &str,
        parent_id: Option<&str>,
        author_email: Option<String>,
        content: String,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        let id = Uuid::new_v4().to_string();

        if let Some(parent_id) = parent_id {
            let parent_account_id: Option<String> = conn
                .query_row(
                    "SELECT account_id FROM account_comments WHERE id = ?1",
                    params![parent_id],
                    |row| row.get(0),
                )
                .optional()?;

            match parent_account_id.as_deref() {
                Some(found_account_id) if found_account_id == account_id => {}
                Some(_) => {
                    anyhow::bail!("Parent comment does not belong to this account")
                }
                None => anyhow::bail!("Parent comment not found"),
            }
        }

        conn.execute(
            "INSERT INTO account_comments (id, account_id, parent_id, author_email, content, created_at, updated_at, cloud_sync_version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
            params![
                id,
                account_id,
                parent_id,
                author_email,
                content,
                now,
                now
            ],
        )?;

        Ok(id)
    }

    pub fn get_account_comment(&self, comment_id: &str) -> Result<Option<AccountComment>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, account_id, parent_id, author_email, content, created_at, updated_at
             FROM account_comments
             WHERE id = ?1",
            params![comment_id],
            |row| {
                Ok(AccountComment {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    parent_id: row.get(2)?,
                    author_email: row.get(3)?,
                    content: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.into())
    }

    pub fn update_account_comment(&self, comment_id: &str, content: String) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "UPDATE account_comments SET content = ?1, updated_at = ?2 WHERE id = ?3",
            params![content, now, comment_id],
        )?;
        Ok(())
    }

    pub fn delete_account_comment(&self, comment_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM account_comments WHERE id = ?1",
            params![comment_id],
        )?;
        Ok(())
    }

    pub fn get_all_account_comments_for_sync(&self) -> Result<Vec<AccountComment>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.id,
                    c.account_id,
                    c.parent_id,
                    c.author_email,
                    c.content,
                    c.created_at,
                    c.updated_at
             FROM account_comments c
             WHERE (c.cloud_sync_version IS NULL OR c.cloud_sync_version < c.updated_at)
             ORDER BY c.updated_at DESC",
        )?;

        let rows = stmt
            .query_map([], |row| {
                Ok(AccountComment {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    parent_id: row.get(2)?,
                    author_email: row.get(3)?,
                    content: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    pub fn upsert_account_comment_from_cloud(
        &self,
        id: &str,
        account_id: &str,
        parent_id: Option<&str>,
        author_email: Option<&str>,
        content: &str,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(String, String)> {
        let conn = self.conn.lock().unwrap();

        let existing: Option<i64> = conn
            .query_row(
                "SELECT updated_at FROM account_comments WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .ok();

        match existing {
            Some(local_updated_at) => {
                if updated_at >= local_updated_at {
                    conn.execute(
                        "UPDATE account_comments
                         SET account_id = ?1,
                             parent_id = ?2,
                             author_email = ?3,
                             content = ?4,
                             updated_at = ?5,
                             cloud_sync_version = ?5,
                             created_at = ?6
                         WHERE id = ?7",
                        params![
                            account_id,
                            parent_id,
                            author_email,
                            content,
                            updated_at,
                            created_at,
                            id
                        ],
                    )?;
                }
            }
            None => {
                conn.execute(
                    "INSERT INTO account_comments
                        (id, account_id, parent_id, author_email, content, created_at, updated_at, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                    params![
                        id,
                        account_id,
                        parent_id,
                        author_email,
                        content,
                        created_at,
                        updated_at
                    ],
                )?;
            }
        };

        Ok((id.to_string(), account_id.to_string()))
    }

    pub fn delete_account_comment_by_cloud_id(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();

        let account_id: Option<String> = conn
            .query_row(
                "SELECT account_id FROM account_comments WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;

        let _ = conn.execute("DELETE FROM account_comments WHERE id = ?1", params![id])?;

        Ok(account_id)
    }

    pub fn upsert_account_task_from_cloud(
        &self,
        cloud_id: &str,
        vault_id: &str,
        account_cloud_id: &str,
        title: &str,
        details: Option<&str>,
        due_date: Option<&str>,
        status: &str,
        completed: bool,
        assignees: &[String],
        crdt_state: Option<&str>,
        incoming_actor: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(String, String)> {
        let conn = self.conn.lock().unwrap();
        let actor = incoming_actor.unwrap_or("cloud");

        // Normalize empty strings to an empty account_id so accountless
        // ("inbox") tasks can round-trip through the cloud wire format.
        let account_id = account_cloud_id.trim().to_string();
        let account_id_for_db: Option<String> = if account_id.is_empty() {
            None
        } else {
            Some(account_id.clone())
        };
        let effective_vault_id = if !vault_id.trim().is_empty() {
            vault_id.trim().to_string()
        } else if let Some(account_id) = account_id_for_db.as_deref() {
            conn.query_row(
                "SELECT vault_id FROM accounts WHERE id = ?1",
                params![account_id],
                |row| row.get::<_, String>(0),
            )?
        } else {
            anyhow::bail!("Accountless cloud task is missing vault_id");
        };

        let existing: Option<(
            String,
            i64,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
            String,
            i64,
            Option<String>,
            Option<String>,
        )> = conn
            .query_row(
                "SELECT id, updated_at, account_id, title, details, due_date, status, completed, assignees, crdt_state FROM account_tasks WHERE id = ?1",
                params![cloud_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                    ))
                },
            )
            .ok();

        let assignees_json = serde_json::to_string(assignees).unwrap_or_else(|_| "[]".to_string());

        let local_id = match existing {
            Some((
                id,
                local_updated_at,
                local_account_id,
                local_title,
                local_details,
                local_due_date,
                local_status,
                local_completed,
                local_assignees,
                local_crdt_state,
            )) => {
                let mut local_values = BTreeMap::new();
                local_values.insert(
                    "account_id".to_string(),
                    local_account_id.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("title".to_string(), Value::String(local_title));
                local_values.insert(
                    "details".to_string(),
                    local_details.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "due_date".to_string(),
                    local_due_date.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("status".to_string(), Value::String(local_status));
                local_values.insert("completed".to_string(), Value::Bool(local_completed != 0));
                local_values.insert(
                    "assignees".to_string(),
                    serde_json::from_str::<Value>(local_assignees.as_deref().unwrap_or("[]"))
                        .unwrap_or(Value::Array(vec![])),
                );

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert("account_id".to_string(), Value::String(account_id.clone()));
                incoming_values.insert("title".to_string(), Value::String(title.to_string()));
                incoming_values.insert(
                    "details".to_string(),
                    details
                        .map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "due_date".to_string(),
                    due_date
                        .map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert("status".to_string(), Value::String(status.to_string()));
                incoming_values.insert("completed".to_string(), Value::Bool(completed));
                incoming_values.insert(
                    "assignees".to_string(),
                    serde_json::to_value(assignees).unwrap_or(Value::Array(vec![])),
                );

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_crdt_state.as_deref(),
                    crdt_state,
                    local_updated_at,
                    updated_at,
                    "local",
                    actor,
                );

                let merged_account_id: Option<String> = merged
                    .values
                    .get("account_id")
                    .and_then(|value| value.as_str().map(|s| s.to_string()))
                    .or_else(|| Some(account_id.clone()))
                    .filter(|value| !value.trim().is_empty());
                let merged_title = merged
                    .values
                    .get("title")
                    .and_then(|value| value.as_str())
                    .unwrap_or(title)
                    .to_string();
                let merged_details = merged.values.get("details").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_due_date = merged.values.get("due_date").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_status = merged
                    .values
                    .get("status")
                    .and_then(|value| value.as_str())
                    .unwrap_or(status)
                    .to_string();
                let merged_completed = merged
                    .values
                    .get("completed")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(completed);
                let merged_assignees = merged
                    .values
                    .get("assignees")
                    .cloned()
                    .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
                    .unwrap_or_else(|| assignees.to_vec());
                let merged_assignees_json = serde_json::to_string(&merged_assignees)
                    .unwrap_or_else(|_| assignees_json.clone());
                let merged_updated_at = merged.updated_at.max(updated_at).max(local_updated_at);

                conn.execute(
                    "UPDATE account_tasks
                     SET vault_id = ?1,
                         account_id = ?2,
                         title = ?3,
                         details = ?4,
                         due_date = ?5,
                         status = ?6,
                         completed = ?7,
                         assignees = ?8,
                         crdt_state = ?9,
                         updated_at = ?10,
                         cloud_sync_version = ?10
                     WHERE id = ?11",
                    params![
                        effective_vault_id,
                        merged_account_id,
                        merged_title,
                        merged_details,
                        merged_due_date,
                        merged_status,
                        if merged_completed { 1 } else { 0 },
                        merged_assignees_json,
                        merged.state_json,
                        merged_updated_at,
                        cloud_id
                    ],
                )?;
                id
            }
            None => {
                let completed_flag = if status == "done" || completed { 1 } else { 0 };
                let initial_crdt_state = crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &[
                            "account_id",
                            "title",
                            "details",
                            "due_date",
                            "status",
                            "completed",
                            "assignees",
                        ],
                        actor,
                        updated_at,
                    )
                });
                conn.execute(
                    "INSERT INTO account_tasks
                        (id, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
                    params![
                        cloud_id,
                        effective_vault_id,
                        account_id_for_db,
                        title,
                        details,
                        due_date,
                        status,
                        completed_flag,
                        assignees_json,
                        initial_crdt_state,
                        created_at,
                        updated_at
                    ],
                )?;
                cloud_id.to_string()
            }
        };

        Ok((local_id, account_id))
    }

    pub fn delete_account_task_by_cloud_id(&self, cloud_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();

        let account_id: Option<String> = conn
            .query_row(
                "SELECT account_id FROM account_tasks WHERE id = ?1",
                params![cloud_id],
                |row| row.get(0),
            )
            .optional()?;

        let _ = conn.execute("DELETE FROM account_tasks WHERE id = ?1", params![cloud_id])?;

        Ok(account_id)
    }

    /// Check if an image URL is still referenced by any note content.
    ///
    /// Optional exclusion ids are useful when evaluating references after updating/deleting
    /// a specific note.
    pub fn is_note_image_url_referenced(
        &self,
        image_url: &str,
        exclude_session_note_id: Option<&str>,
        exclude_account_note_id: Option<&str>,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();

        let session_ref: Option<String> = conn
            .query_row(
                "SELECT id FROM session_notes
                 WHERE (?1 IS NULL OR id != ?1)
                   AND instr(content, ?2) > 0
                 LIMIT 1",
                params![exclude_session_note_id, image_url],
                |row| row.get(0),
            )
            .optional()?;
        if session_ref.is_some() {
            return Ok(true);
        }

        let account_ref: Option<String> = conn
            .query_row(
                "SELECT id FROM account_notes
                 WHERE (?1 IS NULL OR id != ?1)
                   AND instr(content, ?2) > 0
                 LIMIT 1",
                params![exclude_account_note_id, image_url],
                |row| row.get(0),
            )
            .optional()?;

        Ok(account_ref.is_some())
    }

    /// Delete an account note
    pub fn delete_account_note(&self, note_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM account_notes WHERE id = ?1", params![note_id])?;
        debug!(note_id, "Deleted account note");
        Ok(())
    }

    /// Save or update an account note. Returns the note's UUID.
    pub fn save_account_note(
        &self,
        account_id: &str,
        title: Option<String>,
        content: String,
        note_id: Option<String>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();

        if let Some(id) = note_id {
            // Update existing note when possible. If the referenced ID no longer exists,
            // fall back to creating a new note so autosave remains resilient.
            let existing_crdt: Option<Option<String>> = conn
                .query_row(
                    "SELECT crdt_state FROM account_notes WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;

            if let Some(existing_crdt_state) = existing_crdt {
                let next_crdt_state = note_crdt::bump_fields(
                    existing_crdt_state.as_deref(),
                    &["account_id", "title", "content"],
                    &actor,
                    now,
                );

                conn.execute(
                    "UPDATE account_notes SET title = ?1, content = ?2, crdt_state = ?3, updated_at = ?4 WHERE id = ?5",
                    params![title, content, next_crdt_state, now, id],
                )?;
                debug!(note_id = %id, "Updated account note");
                Ok(id)
            } else {
                warn!(
                    note_id = %id,
                    account_id, "Account note update target missing; creating replacement note"
                );
                let new_id = Uuid::now_v7().to_string();
                let crdt_state =
                    note_crdt::bump_fields(None, &["account_id", "title", "content"], &actor, now);
                conn.execute(
                    "INSERT INTO account_notes (id, account_id, title, content, crdt_state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![new_id, account_id, title, content, crdt_state, now, now],
                )?;
                debug!(note_id = %new_id, "Created replacement account note");
                Ok(new_id)
            }
        } else {
            let new_id = Uuid::now_v7().to_string();
            let crdt_state =
                note_crdt::bump_fields(None, &["account_id", "title", "content"], &actor, now);
            conn.execute(
                "INSERT INTO account_notes (id, account_id, title, content, crdt_state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![new_id, account_id, title, content, crdt_state, now, now],
            )?;
            debug!(note_id = %new_id, "Created account note");
            Ok(new_id)
        }
    }

    // ==================== Cloud Sync Methods ====================

    /// Get all accounts for cloud sync (rows with unsynced updates)
    pub fn get_all_accounts_for_sync(&self) -> Result<Vec<Account>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at
             FROM accounts
             WHERE cloud_sync_version < updated_at
             ORDER BY updated_at DESC"
        )?;

        let accounts = stmt
            .query_map([], |row| {
                Ok(Account {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    slug: row.get(2)?,
                    domain: row.get(3)?,
                    industry: row.get(4)?,
                    stage: row.get(5)?,
                    stage_entered_at: row.get(6)?,
                    disqualified_reason: row.get(7)?,
                    estimated_deal_size: row.get(8)?,
                    priority: row.get(9)?,
                    people_overrides: row.get(10)?,
                    custom_properties: row.get(11)?,
                    vault_id: row.get(12)?,
                    assignees: SessionDB::parse_assignees(row.get(13)?),
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(accounts)
    }

    /// Get all account notes for cloud sync
    pub fn get_all_account_notes_for_sync(&self) -> Result<Vec<AccountNoteForSync>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT n.id, n.account_id, n.title, n.content, n.crdt_state, n.created_at, n.updated_at
             FROM account_notes n
             WHERE (n.cloud_sync_version IS NULL OR n.cloud_sync_version < n.updated_at)
             ORDER BY n.updated_at DESC"
        )?;

        let notes = stmt
            .query_map([], |row| {
                Ok(AccountNoteForSync {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    crdt_state: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(notes)
    }

    /// Get all account tasks for cloud sync
    pub fn get_all_account_tasks_for_sync(&self) -> Result<Vec<AccountTaskForSync>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT t.id,
                    COALESCE(NULLIF(TRIM(t.vault_id), ''), a.vault_id),
                    t.account_id,
                    t.title,
                    t.details,
                    t.due_date,
                    t.status,
                    t.completed,
                    t.assignees,
                    t.crdt_state,
                    t.created_at,
                    t.updated_at
             FROM account_tasks t
             LEFT JOIN accounts a ON a.id = t.account_id
             WHERE (t.cloud_sync_version IS NULL OR t.cloud_sync_version < t.updated_at)
             ORDER BY t.updated_at DESC",
        )?;

        let tasks = stmt
            .query_map([], |row| {
                let completed_flag: i64 = row.get(7)?;
                let assignees_raw: Option<String> = row.get(8)?;
                Ok(AccountTaskForSync {
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    title: row.get(3)?,
                    details: row.get(4)?,
                    due_date: row.get(5)?,
                    status: row.get(6)?,
                    completed: completed_flag != 0,
                    assignees: SessionDB::parse_assignees(assignees_raw),
                    crdt_state: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(tasks)
    }

    /// Upsert an account from cloud sync data
    /// Returns the local account ID
    pub fn upsert_account_from_cloud(
        &self,
        id: &str,
        name: &str,
        slug: Option<&str>,
        domain: Option<&str>,
        industry: Option<&str>,
        stage: Option<&str>,
        disqualified_reason: Option<&str>,
        estimated_deal_size: Option<i64>,
        priority: Option<&str>,
        people_overrides: Option<&str>,
        custom_properties: Option<&str>,
        vault_id: &str,
        assignees: Option<&[String]>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        if vault_id.trim().is_empty() {
            anyhow::bail!("vault_id is required for cloud account upsert");
        }
        if let Some(target) = conn
            .query_row(
                "SELECT target_id FROM account_merge_aliases WHERE vault_id=?1 AND source_id=?2",
                params![vault_id, id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(target);
        }
        let assignees_json = assignees
            .and_then(|value| serde_json::to_string(value).ok())
            .unwrap_or_else(|| "[]".to_string());

        // Use cloud slug if provided, otherwise derive from name
        let effective_slug = slug
            .map(|s| s.to_string())
            .or_else(|| slugify_account_name(name));

        // Check if account exists by id (UUID) first, then fall back to slug+vault_id
        // to catch duplicates when the same logical account arrives with a new id.
        let existing: Option<(String, i64, Option<String>, Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT id, updated_at, stage, stage_entered_at, custom_properties FROM accounts WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .ok()
            .or_else(|| {
                effective_slug.as_deref().and_then(|s| {
                    conn.query_row(
                        "SELECT id, updated_at, stage, stage_entered_at, custom_properties FROM accounts WHERE slug = ?1 AND vault_id = ?2",
                        params![s, vault_id],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                            ))
                        },
                    )
                    .ok()
                })
            });

        match existing {
            Some((
                existing_id,
                local_updated_at,
                local_stage,
                local_stage_entered_at,
                local_custom_properties,
            )) => {
                if updated_at >= local_updated_at {
                    let stage_changed = stage.map(|value| value.to_string()) != local_stage;
                    let next_stage_entered_at = if stage_changed {
                        stage.map(|_| updated_at)
                    } else {
                        local_stage_entered_at
                    };
                    let next_custom_properties =
                        custom_properties.or(local_custom_properties.as_deref());

                    conn.execute(
                        "UPDATE accounts SET name = ?1, slug = ?2, domain = ?3, industry = ?4, stage = ?5,
                         stage_entered_at = ?6, disqualified_reason = ?7, estimated_deal_size = ?8, priority = ?9, people_overrides = ?10, custom_properties = ?11, vault_id = ?12, assignees = ?13, updated_at = ?14, cloud_sync_version = ?14 WHERE id = ?15",
                        params![
                            name,
                            effective_slug,
                            domain,
                            industry,
                            stage,
                            next_stage_entered_at,
                            disqualified_reason,
                            estimated_deal_size,
                            priority,
                            people_overrides,
                            next_custom_properties,
                            vault_id,
                            assignees_json,
                            updated_at,
                            existing_id
                        ],
                    )?;

                    // Transition audit rows are authored by the server and
                    // delivered via AccountStageTransition sync messages, so we
                    // don't insert them here.

                    debug!(id = %existing_id, stage_changed, "Updated account from cloud");
                }
                Ok(existing_id)
            }
            None => {
                conn.execute(
                    "INSERT INTO accounts (id, name, slug, domain, industry, stage, stage_entered_at, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees, created_at, updated_at, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16)",
                    params![id, name, effective_slug, domain, industry, stage, stage.map(|_| created_at), disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, vault_id, assignees_json, created_at, updated_at],
                )?;
                debug!(id, "Inserted account from cloud");
                Ok(id.to_string())
            }
        }
    }

    /// Upsert an account note from cloud sync data
    /// Returns the local note ID
    pub fn upsert_account_note_from_cloud(
        &self,
        cloud_id: &str,
        account_cloud_id: &str,
        title: Option<&str>,
        content: &str,
        crdt_state: Option<&str>,
        created_at: i64,
        updated_at: i64,
        incoming_actor: Option<&str>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let actor = incoming_actor.unwrap_or("cloud");

        // Account IDs are canonical UUID strings in the unified schema.
        let account_id: Option<String> = conn
            .query_row(
                "SELECT id FROM accounts WHERE id = ?1",
                params![account_cloud_id],
                |row| row.get(0),
            )
            .ok();

        let account_id = match account_id {
            Some(id) => id,
            None => {
                debug!(account_cloud_id, "Account not found for note, skipping");
                return Err(anyhow::anyhow!("Account not found for note"));
            }
        };

        // Check if note exists by canonical id (formerly cloud_id)
        let existing: Option<(String, i64, Option<String>, Option<String>, String, Option<String>)> = conn
            .query_row(
                "SELECT id, updated_at, account_id, title, content, crdt_state FROM account_notes WHERE id = ?1",
                params![cloud_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            )
            .ok();

        match existing {
            Some((
                id,
                local_updated_at,
                local_account_id,
                local_title,
                local_content,
                local_crdt_state,
            )) => {
                let mut local_values = BTreeMap::new();
                local_values.insert(
                    "account_id".to_string(),
                    local_account_id.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "title".to_string(),
                    local_title.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("content".to_string(), Value::String(local_content));

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert("account_id".to_string(), Value::String(account_id.clone()));
                incoming_values.insert(
                    "title".to_string(),
                    title
                        .map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert("content".to_string(), Value::String(content.to_string()));

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_crdt_state.as_deref(),
                    crdt_state,
                    local_updated_at,
                    updated_at,
                    "local",
                    actor,
                );

                let merged_account_id = merged
                    .values
                    .get("account_id")
                    .and_then(|value| value.as_str().map(|text| text.to_string()))
                    .unwrap_or(account_id);
                let merged_title = merged.values.get("title").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_content = merged
                    .values
                    .get("content")
                    .and_then(|value| value.as_str().map(|text| text.to_string()))
                    .unwrap_or_else(|| content.to_string());
                let merged_updated_at = merged.updated_at.max(updated_at).max(local_updated_at);

                conn.execute(
                    "UPDATE account_notes SET account_id = ?1, title = ?2, content = ?3, crdt_state = ?4, updated_at = ?5
                     , cloud_sync_version = ?5 WHERE id = ?6",
                    params![merged_account_id, merged_title, merged_content, merged.state_json, merged_updated_at, cloud_id],
                )?;

                debug!(cloud_id, id, "Merged account note from cloud via CRDT");
                Ok(id)
            }
            None => {
                // Insert new note
                let initial_crdt_state = crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["account_id", "title", "content"],
                        actor,
                        updated_at,
                    )
                });
                conn.execute(
                    "INSERT INTO account_notes (id, account_id, title, content, crdt_state, created_at, updated_at, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                    params![cloud_id, account_id, title, content, initial_crdt_state, created_at, updated_at],
                )?;
                debug!(cloud_id, "Inserted account note from cloud");
                Ok(cloud_id.to_string())
            }
        }
    }

    /// Delete an account by cloud_id (for cloud sync)
    pub fn delete_account_by_cloud_id(&self, cloud_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();

        // Get the account id first
        let account_id: Option<String> = conn
            .query_row(
                "SELECT id FROM accounts WHERE id = ?1",
                params![cloud_id],
                |row| row.get(0),
            )
            .ok();

        if let Some(aid) = account_id {
            // Unlink sessions from this account (set account_id to NULL) and update updated_at for sync
            let now = chrono::Utc::now().timestamp();
            conn.execute(
                "UPDATE sessions SET account_id = NULL, updated_at = ?1 WHERE account_id = ?2",
                params![now, aid],
            )?;

            // Delete associated notes
            conn.execute(
                "DELETE FROM account_notes WHERE account_id = ?1",
                params![aid],
            )?;

            // Delete pinned resources associated with this account
            conn.execute(
                "DELETE FROM pinned_resources WHERE account_id = ?1",
                params![aid],
            )?;
        }

        // Delete the account
        let deleted = conn.execute("DELETE FROM accounts WHERE id = ?1", params![cloud_id])?;

        if deleted > 0 {
            debug!(cloud_id, "Deleted account by cloud_id");
        }
        Ok(deleted > 0)
    }

    pub fn merged_account_target(&self, id: &str, vault: Option<&str>) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT min(target_id) FROM account_merge_aliases WHERE (source_id=?1 OR source_slug=?1)
            AND (?2 IS NULL OR vault_id=?2) HAVING count(*)=1", params![id,vault], |r| r.get(0)).optional()?)
    }

    pub fn install_account_merges(
        &self,
        redirects: &[ida_sync::AccountMerge],
        account: &ida_sync::AccountData,
    ) -> Result<()> {
        let first = redirects
            .first()
            .ok_or_else(|| anyhow::anyhow!("Missing merge redirects"))?;
        for redirect in redirects {
            self.prepare_account_merge(redirect)?;
        }
        self.upsert_account_from_cloud(
            &first.target_id,
            &account.name,
            Some(&account.slug),
            account.domain.as_deref(),
            account.industry.as_deref(),
            account.stage.as_deref(),
            account.disqualified_reason.as_deref(),
            account.estimated_deal_size,
            account.priority.as_deref(),
            account.people_overrides.as_deref(),
            account.custom_properties.as_deref(),
            &first.vault_id,
            Some(&account.assignees),
            account.created_at,
            account.updated_at,
        )?;
        for redirect in redirects {
            self.apply_account_merge(redirect)?;
        }
        Ok(())
    }

    pub fn prepare_account_merge(&self, redirect: &ida_sync::AccountMerge) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE accounts SET slug=NULL WHERE id=?1 AND vault_id=?2",
            params![redirect.source_id, redirect.vault_id],
        )?;
        Ok(())
    }

    pub fn apply_account_merge(&self, redirect: &ida_sync::AccountMerge) -> Result<()> {
        let applied = self.conn.lock().unwrap().execute(
            include_str!("../../shared/sql/apply_account_merge.sql"),
            params![
                redirect.vault_id,
                redirect.source_id,
                redirect.target_id,
                redirect.source_slug
            ],
        )?;
        anyhow::ensure!(applied == 1, "Missing target for account merge");
        Ok(())
    }

    /// Delete an account note by cloud_id (for cloud sync)
    pub fn delete_account_note_by_cloud_id(&self, cloud_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM account_notes WHERE id = ?1", params![cloud_id])?;

        if deleted > 0 {
            debug!(cloud_id, "Deleted account note by cloud_id");
        }
        Ok(deleted > 0)
    }

    /// Get the cloud sync version (timestamp of last sync)
    pub fn get_user_data_sync_version(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();

        // Prefer sync_meta cursor (generic across all user data tables).
        // If missing, fall back to legacy cursor from accounts.cloud_sync_version and persist it.
        //
        // Note: schema v2 replaced the legacy `sync_metadata (key, value)` key/value store
        // with `sync_meta (entity, last_sync_at, cursor)`. We store the numeric version as
        // a string in `cursor` keyed by entity.
        let key = "user_data_sync_version";
        let existing: Option<i64> = conn
            .query_row(
                "SELECT cursor FROM sync_meta WHERE entity = ?1",
                params![key],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .and_then(|s| s.parse::<i64>().ok());

        if let Some(v) = existing {
            let normalized = Self::normalize_unix_seconds(v);
            if normalized != v {
                let now = chrono::Utc::now().timestamp();
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor) VALUES (?1, ?2, ?3)",
                    params![key, now, normalized.to_string()],
                );
            }
            return Ok(normalized);
        }

        let legacy: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(cloud_sync_version), 0) FROM accounts",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let legacy = Self::normalize_unix_seconds(legacy);

        let now = chrono::Utc::now().timestamp();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor) VALUES (?1, ?2, ?3)",
            params![key, now, legacy.to_string()],
        );

        Ok(legacy)
    }

    /// Set the cloud sync version (timestamp of last sync)
    pub fn set_user_data_sync_version(&self, version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let version = Self::normalize_unix_seconds(version);

        // Persist generic user-data cursor only.
        // Per-row cloud_sync_version values are advanced by mark_*_synced methods
        // after successful pushes and by *_from_cloud upserts for pulled rows.
        // Updating every account row here can incorrectly mark unsynced local rows
        // as synced (e.g., local-only auto-created accounts during bootstrap).
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor) VALUES (?1, ?2, ?3)",
            params!["user_data_sync_version", now, version.to_string()],
        )?;

        Ok(())
    }

    fn sync_cloud_version_to_column_text(
        conn: &Connection,
        table: &str,
        id_column: &str,
        version_column: &str,
        ids: &[String],
    ) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }

        let mut sql = format!(
            "UPDATE {} SET cloud_sync_version = {} WHERE {} IN (",
            table, version_column, id_column
        );
        for (idx, _) in ids.iter().enumerate() {
            if idx > 0 {
                sql.push(',');
            }
            sql.push_str(&format!("?{}", idx + 1));
        }
        sql.push(')');

        let values = ids.iter().cloned().map(rusqlite::types::Value::from);
        conn.execute(&sql, rusqlite::params_from_iter(values))?;
        Ok(())
    }

    pub fn mark_accounts_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "accounts", "id", "updated_at", ids)
    }

    /// Make locally-present accounts eligible for the next acknowledged HTTP
    /// push after a full snapshot proves they are absent from the server.
    pub fn mark_accounts_unsynced(&self, ids: &[String]) -> Result<usize> {
        if ids.is_empty() {
            return Ok(0);
        }

        let conn = self.conn.lock().unwrap();
        let mut sql = "UPDATE accounts SET cloud_sync_version = 0 WHERE id IN (".to_string();
        for index in 0..ids.len() {
            if index > 0 {
                sql.push(',');
            }
            sql.push_str(&format!("?{}", index + 1));
        }
        sql.push(')');

        let values = ids.iter().cloned().map(rusqlite::types::Value::from);
        Ok(conn.execute(&sql, rusqlite::params_from_iter(values))?)
    }

    pub fn mark_account_notes_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "account_notes", "id", "updated_at", ids)
    }

    pub fn mark_account_comments_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "account_comments", "id", "updated_at", ids)
    }

    pub fn mark_account_tasks_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "account_tasks", "id", "updated_at", ids)
    }

    pub fn mark_sessions_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "sessions", "id", "updated_at", ids)
    }

    pub fn mark_session_notes_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "session_notes", "id", "updated_at", ids)
    }

    pub fn mark_transcriptions_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "transcriptions", "id", "timestamp", ids)
    }

    pub fn mark_pinned_resources_synced(&self, ids: &[String], version: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let _ = version;
        Self::sync_cloud_version_to_column_text(&conn, "pinned_resources", "id", "timestamp", ids)
    }

    pub fn mark_people_synced_to_updated_at(&self, ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        Self::sync_cloud_version_to_column_text(&conn, "people", "id", "updated_at", ids)
    }

    pub fn mark_account_people_synced_to_updated_at(&self, ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        Self::sync_cloud_version_to_column_text(&conn, "account_people", "id", "updated_at", ids)
    }

    pub fn mark_session_people_synced_to_updated_at(&self, ids: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        Self::sync_cloud_version_to_column_text(&conn, "session_people", "id", "updated_at", ids)
    }

    // ==================== Realtime Catch-up Cursor ====================

    /// Last applied server sequence for realtime catch-up (durable across app restarts).
    pub fn get_realtime_last_server_seq(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let seq: i64 = conn
            .query_row(
                "SELECT cursor FROM sync_meta WHERE entity = ?1",
                params!["realtime_last_server_seq"],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        Ok(seq)
    }

    /// Persist last applied server sequence for realtime catch-up.
    pub fn set_realtime_last_server_seq(&self, seq: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor) VALUES (?1, ?2, ?3)",
            params!["realtime_last_server_seq", now, seq.to_string()],
        )?;
        Ok(())
    }

    // ==================== Tombstone Methods for Sync ====================

    /// Record a deletion for sync
    pub fn add_tombstone(&self, entity_type: &str, cloud_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT OR REPLACE INTO sync_tombstones (entity_type, id, deleted_at, synced) VALUES (?1, ?2, ?3, 0)",
            params![entity_type, cloud_id, now],
        )?;
        debug!(entity_type, cloud_id, "Added tombstone for sync");
        Ok(())
    }

    /// Get unsynced tombstones by entity type
    pub fn get_unsynced_tombstones(&self, entity_type: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT id FROM sync_tombstones WHERE entity_type = ?1 AND synced = 0")?;

        let ids = stmt
            .query_map(params![entity_type], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()?;

        Ok(ids)
    }

    /// Mark tombstones as synced
    pub fn mark_tombstones_synced(&self, entity_type: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sync_tombstones SET synced = 1 WHERE entity_type = ?1 AND synced = 0",
            params![entity_type],
        )?;
        Ok(())
    }

    // ==================== Sessions Cloud Sync Methods ====================

    /// Get all sessions for cloud sync
    pub fn get_all_sessions_for_sync(&self, owner_email: Option<&str>) -> Result<Vec<Session>> {
        let conn = self.conn.lock().unwrap();
        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Session> {
            Ok(Session {
                id: row.get(0)?,
                account_id: row.get(1)?,
                vault_id: row.get(2)?,
                title: row.get(3)?,
                created_at: row.get(4)?,
                ended_at: row.get(5)?,
                total_duration: row.get(6)?,
                metadata: row.get(7)?,
                calendar_event_id: row.get(8)?,
                calendar_event_status: row.get(9)?,
                calendar_event_summary: row.get(10)?,
                calendar_event_start: row.get(11)?,
                calendar_event_end: row.get(12)?,
                meeting_class: row.get(13)?,
                owner_email: row.get(14)?,
                updated_at: row.get(15)?,
                slug: None,
                account_name: None,
            })
        };
        let sessions: Vec<Session> = if let Some(owner_email) = owner_email {
            let mut stmt = conn.prepare(
                "SELECT s.id, s.account_id, s.vault_id, s.title, s.created_at,
                        s.ended_at, s.total_duration, s.metadata, s.calendar_event_id,
                        s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.owner_email, s.updated_at
                 FROM sessions s
                 WHERE (
                        LOWER(TRIM(COALESCE(s.owner_email, ''))) = LOWER(TRIM(?1))
                        OR (
                            TRIM(COALESCE(s.owner_email, '')) = ''
                            AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')
                        )
                   )
                   AND (s.cloud_sync_version IS NULL OR s.cloud_sync_version < s.updated_at)
                 ORDER BY s.updated_at DESC"
            )?;
            let rows = stmt
                .query_map(params![owner_email], map_row)?
                .collect::<rusqlite::Result<Vec<Session>>>()?;
            rows
        } else {
            let mut stmt = conn.prepare(
                "SELECT s.id, s.account_id, s.vault_id, s.title, s.created_at,
                        s.ended_at, s.total_duration, s.metadata, s.calendar_event_id,
                        s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.owner_email, s.updated_at
                 FROM sessions s
                 WHERE (s.cloud_sync_version IS NULL OR s.cloud_sync_version < s.updated_at)
                 ORDER BY s.updated_at DESC"
            )?;
            let rows = stmt
                .query_map([], map_row)?
                .collect::<rusqlite::Result<Vec<Session>>>()?;
            rows
        };

        Ok(sessions)
    }

    /// Upsert a session from cloud sync data
    pub fn upsert_session_from_cloud(
        &self,
        id: &str,
        account_id: Option<&str>,
        vault_id: Option<&str>,
        title: Option<&str>,
        created_at: i64,
        ended_at: Option<i64>,
        total_duration: Option<i64>,
        metadata: Option<&str>,
        calendar_event_id: Option<&str>,
        calendar_event_status: Option<&str>,
        calendar_event_summary: Option<&str>,
        calendar_event_start: Option<&str>,
        calendar_event_end: Option<&str>,
        meeting_class: Option<&str>,
        updated_at: i64,
        owner_email: Option<&str>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let meeting_class = normalize_meeting_class(meeting_class);

        // Realtime/session mutations can arrive before account upserts.
        // Avoid FK failures by deferring the link until the account exists locally.
        let resolved_account_id: Option<String> = match account_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(incoming_account_id) => {
                let account_exists = conn
                    .query_row(
                        "SELECT 1 FROM accounts WHERE id = ?1 LIMIT 1",
                        params![incoming_account_id],
                        |_row| Ok(true),
                    )
                    .optional()?
                    .is_some();

                if account_exists {
                    Some(incoming_account_id.to_string())
                } else {
                    debug!(
                        session_id = %id,
                        account_id = %incoming_account_id,
                        "Deferring session-account link from cloud because account is not present locally"
                    );
                    None
                }
            }
            None => None,
        };

        // Check if session exists by id
        let existing: Option<i64> = conn
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .ok();

        match existing {
            Some(local_updated_at) => {
                if updated_at >= local_updated_at {
                    conn.execute(
                        "UPDATE sessions SET account_id = ?1, vault_id = ?2, title = ?3, ended_at = ?4, total_duration = ?5,
                         metadata = ?6, calendar_event_id = ?7, calendar_event_summary = ?8,
                         calendar_event_start = ?9, calendar_event_end = ?10, calendar_event_status = ?11, meeting_class = ?12, created_at = ?13, updated_at = ?14, cloud_sync_version = ?14, owner_email = COALESCE(?15, owner_email)
                         WHERE id = ?16",
                        params![resolved_account_id.as_deref(), vault_id, title, ended_at, total_duration, metadata,
                            calendar_event_id, calendar_event_summary, calendar_event_start, calendar_event_end,
                            calendar_event_status, meeting_class, created_at, updated_at, owner_email, id],
                    )?;
                    debug!(
                        id,
                        incoming_updated_at = updated_at,
                        local_updated_at,
                        "Updated session from cloud"
                    );
                } else {
                    debug!(
                        id,
                        incoming_updated_at = updated_at,
                        local_updated_at,
                        "Skipped session update - local is newer"
                    );
                }
                Ok(id.to_string())
            }
            None => {
                // Before inserting, check if a local session already exists for the
                // same owner/event pair (different id). Calendar event ids are only
                // authoritative within a user's calendar copy.
                let existing_by_calendar: Option<(String, i64)> = calendar_event_id
                    .filter(|eid| !eid.trim().is_empty())
                    .and_then(|eid| match owner_email {
                        Some(owner) if !owner.trim().is_empty() => conn
                            .query_row(
                                "SELECT id, updated_at FROM sessions
                                 WHERE calendar_event_id = ?1
                                   AND LOWER(owner_email) = LOWER(?2)",
                                params![eid, owner],
                                |row| Ok((row.get(0)?, row.get(1)?)),
                            )
                            .ok(),
                        _ => conn
                            .query_row(
                                "SELECT id, updated_at FROM sessions
                                 WHERE calendar_event_id = ?1
                                   AND owner_email IS NULL",
                                params![eid],
                                |row| Ok((row.get(0)?, row.get(1)?)),
                            )
                            .ok(),
                    });

                if let Some((local_id, local_updated_at)) = existing_by_calendar {
                    if updated_at >= local_updated_at {
                        conn.execute(
                            "UPDATE sessions SET id = ?1, account_id = ?2, vault_id = ?3, title = ?4,
                             created_at = ?5, ended_at = ?6, total_duration = ?7, metadata = ?8,
                             calendar_event_summary = ?9, calendar_event_start = ?10, calendar_event_end = ?11,
                             calendar_event_status = ?12, meeting_class = ?13, updated_at = ?14, cloud_sync_version = ?14, owner_email = COALESCE(?15, owner_email)
                             WHERE id = ?16",
                            params![id, resolved_account_id.as_deref(), vault_id, title, created_at, ended_at, total_duration, metadata,
                                calendar_event_summary, calendar_event_start, calendar_event_end,
                                calendar_event_status, meeting_class, updated_at, owner_email, local_id],
                        )?;
                        debug!(id, %local_id, calendar_event_id, "Merged cloud session into existing local session by calendar_event_id");
                        Ok(id.to_string())
                    } else {
                        conn.execute(
                            "UPDATE sessions SET id = ?1, cloud_sync_version = ?2 WHERE id = ?3",
                            params![id, updated_at, local_id],
                        )?;
                        debug!(id, %local_id, calendar_event_id, "Adopted cloud id for existing local session (local is newer)");
                        Ok(id.to_string())
                    }
                } else {
                    conn.execute(
                        "INSERT INTO sessions (id, account_id, vault_id, title, created_at, ended_at, total_duration,
                         metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at, cloud_sync_version, owner_email)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15, ?16)",
                        params![id, resolved_account_id.as_deref(), vault_id, title, created_at, ended_at, total_duration,
                            metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at, owner_email],
                    )?;
                    debug!(id, "Inserted session from cloud");
                    Ok(id.to_string())
                }
            }
        }
    }

    /// Delete a session by id (for cloud sync)
    pub fn delete_session_by_cloud_id(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();

        // Check if session exists
        let session_exists: bool = conn
            .query_row(
                "SELECT 1 FROM sessions WHERE id = ?1",
                params![id],
                |_row| Ok(true),
            )
            .unwrap_or(false);

        if session_exists {
            let sid = id;
            // Delete associated data
            conn.execute(
                "DELETE FROM transcriptions WHERE session_id = ?1",
                params![sid],
            )?;
            conn.execute(
                "DELETE FROM chat_messages WHERE session_id = ?1",
                params![sid],
            )?;
            conn.execute(
                "DELETE FROM recommendations WHERE session_id = ?1",
                params![sid],
            )?;
            conn.execute(
                "DELETE FROM session_notes WHERE session_id = ?1",
                params![sid],
            )?;
            conn.execute(
                "DELETE FROM pinned_resources WHERE session_id = ?1",
                params![sid],
            )?;
        }

        let deleted = conn.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;

        if deleted > 0 {
            debug!(id, "Deleted session by id");
        }
        Ok(deleted > 0)
    }

    // ==================== Session Notes Cloud Sync Methods ====================

    /// Get all session notes for cloud sync
    pub fn get_all_session_notes_for_sync(&self) -> Result<Vec<SessionNoteForSync>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT n.id, n.session_id, n.title, n.content, n.crdt_state, n.created_at, n.updated_at
             FROM session_notes n
             WHERE (n.cloud_sync_version IS NULL OR n.cloud_sync_version < n.updated_at)
             ORDER BY n.updated_at DESC"
        )?;

        let notes = stmt
            .query_map([], |row| {
                Ok(SessionNoteForSync {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    crdt_state: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(notes)
    }

    /// Upsert a session note from cloud sync data
    pub fn upsert_session_note_from_cloud(
        &self,
        cloud_id: &str,
        session_cloud_id: Option<&str>,
        title: Option<&str>,
        content: &str,
        crdt_state: Option<&str>,
        created_at: i64,
        updated_at: i64,
        incoming_actor: Option<&str>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let actor = incoming_actor.unwrap_or("cloud");

        // Session IDs are canonical UUID strings in the unified schema.
        let session_id: Option<String> = session_cloud_id.and_then(|cid| {
            conn.query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                params![cid],
                |row| row.get(0),
            )
            .ok()
        });

        // The cloud ID is canonical, but legacy/offline clients may already
        // have an alias row for the same session. Merge by session identity so
        // the alias is re-keyed instead of creating a second note.
        let existing: Option<(
            String,
            i64,
            Option<String>,
            Option<String>,
            String,
            Option<String>,
        )> = conn
            .query_row(
                "SELECT id, updated_at, session_id, title, content, crdt_state
                 FROM session_notes
                 WHERE id = ?1 OR (?2 IS NOT NULL AND session_id = ?2)
                 ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END, updated_at DESC
                 LIMIT 1",
                params![cloud_id, session_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .ok();

        match existing {
            Some((
                id,
                local_updated_at,
                local_session_id,
                local_title,
                local_content,
                local_crdt_state,
            )) => {
                let mut local_values = BTreeMap::new();
                local_values.insert(
                    "session_id".to_string(),
                    local_session_id.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "title".to_string(),
                    local_title.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("content".to_string(), Value::String(local_content.clone()));

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert(
                    "session_id".to_string(),
                    session_id.clone().map(Value::String).unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "title".to_string(),
                    title
                        .map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert("content".to_string(), Value::String(content.to_string()));

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_crdt_state.as_deref(),
                    crdt_state,
                    local_updated_at,
                    updated_at,
                    "local",
                    actor,
                );

                let merged_session_id = merged
                    .values
                    .get("session_id")
                    .and_then(|value| value.as_str().map(|text| text.to_string()));
                let merged_title = merged.values.get("title").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_content = if id != cloud_id
                    && is_effectively_empty_note_content(&local_content)
                    && !is_effectively_empty_note_content(content)
                {
                    content.to_string()
                } else {
                    merged
                        .values
                        .get("content")
                        .and_then(|value| value.as_str().map(|text| text.to_string()))
                        .unwrap_or_else(|| content.to_string())
                };
                let merged_updated_at = merged.updated_at.max(updated_at).max(local_updated_at);

                conn.execute(
                    "UPDATE session_notes SET id = ?1, session_id = ?2, title = ?3, content = ?4, crdt_state = ?5, updated_at = ?6
                     , cloud_sync_version = ?6 WHERE id = ?7",
                    params![cloud_id, merged_session_id, merged_title, merged_content, merged.state_json, merged_updated_at, id],
                )?;
                if let Some(ref canonical_session_id) = session_id {
                    conn.execute(
                        "DELETE FROM session_notes WHERE session_id = ?1 AND id <> ?2",
                        params![canonical_session_id, cloud_id],
                    )?;
                }
                debug!(cloud_id, previous_id = %id, "Merged canonical session note from cloud via CRDT");
                Ok(cloud_id.to_string())
            }
            None => {
                let initial_crdt_state = crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["session_id", "title", "content"],
                        actor,
                        updated_at,
                    )
                });
                conn.execute(
                    "INSERT INTO session_notes (id, session_id, title, content, crdt_state, created_at, updated_at, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                    params![cloud_id, session_id, title, content, initial_crdt_state, created_at, updated_at],
                )?;
                debug!(cloud_id, "Inserted session note from cloud");
                Ok(cloud_id.to_string())
            }
        }
    }

    /// Delete a session note by cloud_id (for cloud sync)
    pub fn delete_session_note_by_cloud_id(&self, cloud_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM session_notes WHERE id = ?1", params![cloud_id])?;

        if deleted > 0 {
            debug!(cloud_id, "Deleted session note by cloud_id");
        }
        Ok(deleted > 0)
    }

    // ==================== Transcriptions Cloud Sync Methods ====================

    /// Get all transcriptions for cloud sync
    pub fn get_all_transcriptions_for_sync(&self) -> Result<Vec<Transcription>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.session_id, t.speaker, t.content, t.timestamp
             FROM transcriptions t
             WHERE (t.cloud_sync_version IS NULL OR t.cloud_sync_version < t.timestamp)
             ORDER BY t.timestamp ASC",
        )?;

        let transcriptions = stmt
            .query_map([], |row| {
                Ok(Transcription {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    speaker: row.get(2)?,
                    content: row.get(3)?,
                    timestamp: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(transcriptions)
    }

    /// Upsert a transcription from cloud sync data
    pub fn upsert_transcription_from_cloud(
        &self,
        cloud_id: &str,
        session_cloud_id: &str,
        speaker: &str,
        content: &str,
        timestamp: i64,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();

        // Find session_id from cloud_id
        let session_id: Option<String> = conn
            .query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                params![session_cloud_id],
                |row| row.get(0),
            )
            .ok();

        let session_id = match session_id {
            Some(id) => id,
            None => {
                debug!(
                    session_cloud_id,
                    "Session not found for transcription, skipping"
                );
                return Err(anyhow::anyhow!("Session not found for transcription"));
            }
        };

        // Check if transcription exists by cloud_id
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM transcriptions WHERE id = ?1",
                params![cloud_id],
                |row| row.get(0),
            )
            .ok();

        match existing_id {
            Some(id) => {
                conn.execute(
                    "UPDATE transcriptions SET session_id = ?1, speaker = ?2, content = ?3, timestamp = ?4, cloud_sync_version = ?4
                     WHERE id = ?5",
                    params![session_id, speaker, content, timestamp, cloud_id],
                )?;
                debug!(cloud_id, id, "Updated transcription from cloud");
                Ok(id)
            }
            None => {
                conn.execute(
                    "INSERT INTO transcriptions (id, session_id, speaker, content, timestamp, cloud_sync_version)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                    params![cloud_id, session_id, speaker, content, timestamp],
                )?;
                let id = cloud_id.to_string();
                debug!(cloud_id, id, "Inserted transcription from cloud");
                Ok(id)
            }
        }
    }

    /// Delete a transcription by cloud_id (for cloud sync)
    pub fn delete_transcription_by_cloud_id(&self, cloud_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute(
            "DELETE FROM transcriptions WHERE id = ?1",
            params![cloud_id],
        )?;

        if deleted > 0 {
            debug!(cloud_id, "Deleted transcription by cloud_id");
        }
        Ok(deleted > 0)
    }

    // ==================== Pinned Resources Cloud Sync Methods ====================

    /// Get all pinned resources for cloud sync
    pub fn get_all_pinned_resources_for_sync(&self) -> Result<Vec<PinnedResourceForSync>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.session_id, p.account_id,
                    p.resource_type, p.title, p.content, p.url, p.timestamp
             FROM pinned_resources p
             WHERE p.cloud_sync_version IS NULL OR p.cloud_sync_version < p.timestamp
             ORDER BY p.timestamp DESC",
        )?;

        let resources = stmt
            .query_map([], |row| {
                Ok(PinnedResourceForSync {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    account_id: row.get(2)?,
                    resource_type: row.get(3)?,
                    title: row.get(4)?,
                    content: row.get(5)?,
                    url: row.get(6)?,
                    timestamp: row.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(resources)
    }

    /// Upsert a pinned resource from cloud sync data
    pub fn upsert_pinned_resource_from_cloud(
        &self,
        id: &str,
        session_cloud_id: Option<&str>,
        account_cloud_id: Option<&str>,
        resource_type: &str,
        title: &str,
        content: &str,
        url: Option<&str>,
        timestamp: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Find session_id from cloud_id if provided
        let session_id: Option<String> = session_cloud_id.and_then(|cid| {
            conn.query_row(
                "SELECT id FROM sessions WHERE id = ?1",
                params![cid],
                |row| row.get(0),
            )
            .ok()
        });

        // Find account_id from cloud_id if provided
        let account_id: Option<String> = account_cloud_id.and_then(|cid| {
            conn.query_row(
                "SELECT id FROM accounts WHERE id = ?1",
                params![cid],
                |row| row.get(0),
            )
            .ok()
        });

        conn.execute(
            "INSERT OR REPLACE INTO pinned_resources (id, session_id, account_id, resource_type, title, content, url, timestamp, cloud_sync_version, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?8)",
            params![id, session_id, account_id, resource_type, title, content, url, timestamp],
        )?;

        debug!(id, "Upserted pinned resource from cloud");
        Ok(())
    }

    /// Delete a pinned resource by id (for cloud sync)
    pub fn delete_pinned_resource_by_id(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM pinned_resources WHERE id = ?1", params![id])?;

        if deleted > 0 {
            debug!(id, "Deleted pinned resource by id");
        }
        Ok(deleted > 0)
    }

    // ==================== Pinned Resources Methods ====================

    /// Save a pinned resource
    pub fn save_pinned_resource(
        &self,
        id: &str,
        session_id: &str,
        resource_type: &str,
        title: &str,
        content: &str,
        url: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT OR REPLACE INTO pinned_resources (id, session_id, resource_type, title, content, url, timestamp, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![id, session_id, resource_type, title, content, url, now],
        )?;

        debug!(id, session_id, resource_type, "Saved pinned resource");
        Ok(())
    }

    /// Get pinned resources for a session
    pub fn get_session_pinned_resources(&self, session_id: &str) -> Result<Vec<PinnedResource>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, resource_type, title, content, url, timestamp
             FROM pinned_resources
             WHERE session_id = ?1
             ORDER BY timestamp DESC",
        )?;

        let resources = stmt
            .query_map(params![session_id], |row| {
                Ok(PinnedResource {
                    id: row.get(0)?,
                    resource_type: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    url: row.get(4)?,
                    timestamp: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(resources)
    }

    pub fn get_session_pinned_resources_for_sessions(
        &self,
        session_ids: &[String],
        active_vault_ids: &[String],
        limit: usize,
    ) -> Result<Vec<SessionPinnedResourceTimelineRecord>> {
        if session_ids.is_empty() || active_vault_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap();
        let session_placeholders = vec!["?"; session_ids.len()].join(", ");
        let vault_placeholders = vec!["?"; active_vault_ids.len()].join(", ");
        let sql = format!(
            "SELECT pr.id, pr.resource_type, pr.title, pr.timestamp, pr.session_id
             FROM pinned_resources pr
             JOIN sessions s ON s.id = pr.session_id
             WHERE pr.session_id IN ({}) AND s.vault_id IN ({})
             ORDER BY pr.timestamp DESC
             LIMIT ?",
            session_placeholders, vault_placeholders
        );

        let mut query_params: Vec<SqlValue> =
            session_ids.iter().cloned().map(SqlValue::from).collect();
        query_params.extend(active_vault_ids.iter().cloned().map(SqlValue::from));
        query_params.push(SqlValue::from(limit as i64));

        let mut stmt = conn.prepare(&sql)?;
        let resources = stmt
            .query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
                Ok(SessionPinnedResourceTimelineRecord {
                    id: row.get(0)?,
                    resource_type: row.get(1)?,
                    title: row.get(2)?,
                    timestamp: row.get(3)?,
                    session_id: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(resources)
    }

    /// Delete a pinned resource
    pub fn delete_pinned_resource(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM pinned_resources WHERE id = ?1", params![id])?;
        debug!(id, "Deleted pinned resource");
        Ok(())
    }

    /// Get the complete persisted resource, including its parent scope, for sync.
    pub fn get_pinned_resource_for_sync(&self, id: &str) -> Result<ida_sync::PinnedResourceData> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT session_id, account_id, resource_type, title, content, url, timestamp,
                    COALESCE(updated_at, timestamp)
             FROM pinned_resources WHERE id = ?1",
            params![id],
            |row| {
                Ok(ida_sync::PinnedResourceData {
                    session_id: row.get(0)?,
                    account_id: row.get(1)?,
                    resource_type: row.get(2)?,
                    title: row.get(3)?,
                    content: row.get(4)?,
                    url: row.get(5)?,
                    timestamp: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            },
        )
        .map_err(|e| anyhow::anyhow!("Pinned resource not found: {}", e))
    }

    /// Update a pinned resource title
    pub fn update_pinned_resource_title(&self, id: &str, title: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        conn.execute(
            "UPDATE pinned_resources SET title = ?1,
                timestamp = MAX(?2, COALESCE(updated_at, timestamp, 0) + 1),
                updated_at = MAX(?2, COALESCE(updated_at, timestamp, 0) + 1)
             WHERE id = ?3",
            params![title, now, id],
        )?;
        debug!(id, title, "Updated pinned resource title");
        Ok(())
    }

    /// Save an account-level pinned resource (not tied to a session)
    pub fn save_account_pinned_resource(
        &self,
        id: &str,
        account_id: &str,
        resource_type: &str,
        title: &str,
        content: &str,
        url: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT OR REPLACE INTO pinned_resources (id, session_id, account_id, resource_type, title, content, url, timestamp, updated_at)
             VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![id, account_id, resource_type, title, content, url, now],
        )?;

        debug!(
            id,
            account_id, resource_type, "Saved account pinned resource"
        );
        Ok(())
    }

    /// Get all pinned resources for an account (session pins + account-level pins)
    pub fn get_account_pinned_resources(
        &self,
        account_id: &str,
    ) -> Result<Vec<PinnedResourceWithSession>> {
        let conn = self.conn.lock().unwrap();

        // Query for session-linked pins
        let mut stmt = conn.prepare(
            "SELECT pr.id, pr.resource_type, pr.title, pr.content, pr.url, pr.timestamp,
                    s.id as session_id, s.title as session_title, s.calendar_event_summary, s.created_at
             FROM pinned_resources pr
             JOIN sessions s ON pr.session_id = s.id
             WHERE s.account_id = ?1

             UNION ALL

             SELECT pr.id, pr.resource_type, pr.title, pr.content, pr.url, pr.timestamp,
                    NULL as session_id, NULL as session_title, NULL as calendar_event_summary, pr.timestamp as created_at
             FROM pinned_resources pr
             WHERE pr.account_id = ?1 AND pr.session_id IS NULL

             ORDER BY timestamp DESC"
        )?;

        let resources = stmt
            .query_map(params![account_id], |row| {
                Ok(PinnedResourceWithSession {
                    id: row.get(0)?,
                    resource_type: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    url: row.get(4)?,
                    timestamp: row.get(5)?,
                    session_id: row.get::<_, Option<String>>(6)?,
                    session_title: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    session_created_at: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(resources)
    }

    pub fn get_recent_account_pinned_resources(
        &self,
        active_vault_ids: &[String],
        limit: usize,
    ) -> Result<Vec<PinnedResourceWithSession>> {
        if active_vault_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap();
        let vault_placeholders = vec!["?"; active_vault_ids.len()].join(", ");
        let sql = format!(
            "SELECT id, resource_type, title, content, url, timestamp,
                    session_id, session_title, calendar_event_summary, session_created_at
             FROM (
               SELECT pr.id, pr.resource_type, pr.title, pr.content, pr.url, pr.timestamp,
                      s.id as session_id, s.title as session_title, s.calendar_event_summary,
                      s.created_at as session_created_at
               FROM pinned_resources pr
               JOIN sessions s ON pr.session_id = s.id
               JOIN accounts a ON s.account_id = a.id
               WHERE a.vault_id IN ({})

               UNION ALL

               SELECT pr.id, pr.resource_type, pr.title, pr.content, pr.url, pr.timestamp,
                      NULL as session_id, NULL as session_title, NULL as calendar_event_summary,
                      pr.timestamp as session_created_at
               FROM pinned_resources pr
               JOIN accounts a ON pr.account_id = a.id
               WHERE pr.session_id IS NULL AND a.vault_id IN ({})
             )
             ORDER BY timestamp DESC
             LIMIT ?",
            vault_placeholders, vault_placeholders
        );

        let mut query_params: Vec<SqlValue> = active_vault_ids
            .iter()
            .cloned()
            .map(SqlValue::from)
            .collect();
        query_params.extend(active_vault_ids.iter().cloned().map(SqlValue::from));
        query_params.push(SqlValue::from(limit as i64));

        let mut stmt = conn.prepare(&sql)?;
        let resources = stmt
            .query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
                Ok(PinnedResourceWithSession {
                    id: row.get(0)?,
                    resource_type: row.get(1)?,
                    title: row.get(2)?,
                    content: row.get(3)?,
                    url: row.get(4)?,
                    timestamp: row.get(5)?,
                    session_id: row.get(6)?,
                    session_title: row.get(7)?,
                    calendar_event_summary: row.get(8)?,
                    session_created_at: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(resources)
    }

    // ==================== Global Search Methods ====================

    /// Extract plain text from Lexical JSON format
    fn extract_text_from_lexical(content: &str) -> String {
        fn extract_recursive(value: &serde_json::Value) -> String {
            match value {
                serde_json::Value::Object(obj) => {
                    // If it's a text node, return the text
                    if obj.get("type").and_then(|t| t.as_str()) == Some("text") {
                        if let Some(text) = obj.get("text").and_then(|t| t.as_str()) {
                            return text.to_string();
                        }
                    }

                    // Recursively extract from children
                    if let Some(children) = obj.get("children").and_then(|c| c.as_array()) {
                        return children
                            .iter()
                            .map(extract_recursive)
                            .collect::<Vec<_>>()
                            .join("");
                    }

                    // Handle root node
                    if let Some(root) = obj.get("root") {
                        return extract_recursive(root);
                    }

                    String::new()
                }
                _ => String::new(),
            }
        }

        match serde_json::from_str::<serde_json::Value>(content) {
            Ok(parsed) => {
                let text = extract_recursive(&parsed);
                // Normalize whitespace and trim
                text.split_whitespace().collect::<Vec<_>>().join(" ")
            }
            Err(_) => content.to_string(), // Return as-is if not valid JSON
        }
    }

    /// Keep the matching passage visible even when it occurs deep in a document.
    fn build_search_snippet(content: &str, query: &str) -> String {
        let normalized = content.split_whitespace().collect::<Vec<_>>().join(" ");
        let query = query.split_whitespace().collect::<Vec<_>>().join(" ");
        let fallback = || Self::truncate_with_ellipsis(&normalized, 150);
        if query.is_empty() {
            return fallback();
        }

        // Match against the original text so Unicode case folding cannot shift
        // the offsets used to select the preview.
        let pattern = match regex::RegexBuilder::new(&regex::escape(&query))
            .case_insensitive(true)
            .build()
        {
            Ok(pattern) => pattern,
            Err(_) => return fallback(),
        };
        let Some(found) = pattern.find(&normalized) else {
            return fallback();
        };
        let chars: Vec<char> = normalized.chars().collect();
        let match_start = normalized[..found.start()].chars().count();
        let match_end = match_start + found.as_str().chars().count();
        let start = match_start.saturating_sub(50);
        let start = if start > 0 {
            chars[start..match_start]
                .iter()
                .position(|&c| c == ' ')
                .map(|offset| start + offset + 1)
                .unwrap_or(start)
        } else {
            start
        };
        let end = (match_end + 100).min(chars.len());
        let end = if end < chars.len() {
            chars[match_end..end]
                .iter()
                .rposition(|&c| c == ' ')
                .map(|offset| match_end + offset)
                .unwrap_or(end)
        } else {
            end
        };
        let passage: String = chars[start..end].iter().collect();
        format!(
            "{}{}{}",
            if start > 0 { "..." } else { "" },
            passage.trim(),
            if end < chars.len() { "..." } else { "" },
        )
    }

    /// Global search across data belonging to the active workspace vaults.
    pub fn global_search(
        &self,
        query: &str,
        limit: usize,
        active_vault_ids: &[String],
    ) -> Result<GlobalSearchResults> {
        if active_vault_ids.is_empty() || limit == 0 {
            return Ok(GlobalSearchResults::default());
        }

        let conn = match self.conn.lock() {
            Ok(conn) => conn,
            Err(poisoned) => {
                warn!("SessionDB lock poisoned during global_search; recovering");
                poisoned.into_inner()
            }
        };
        let search_pattern = format!("%{}%", query.to_lowercase());
        let active_vaults_cte = format!(
            "WITH active_vaults(vault_id) AS (VALUES {})",
            vec!["(?)"; active_vault_ids.len()].join(", ")
        );
        let search_params = || {
            let mut values: Vec<SqlValue> = active_vault_ids
                .iter()
                .cloned()
                .map(SqlValue::from)
                .collect();
            values.push(SqlValue::from(search_pattern.clone()));
            values.push(SqlValue::from(limit as i64));
            values
        };

        // Search sessions
        let sessions_sql = format!(
            "{}
             SELECT s.id, s.title, s.created_at, s.calendar_event_summary, s.account_id
             FROM sessions s
             WHERE s.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(s.title) LIKE ? OR LOWER(s.calendar_event_summary) LIKE ?)
             ORDER BY s.created_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut sessions_stmt = conn.prepare(&sessions_sql)?;
        let mut sessions_params = search_params();
        sessions_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );

        let sessions: Vec<SearchResult> = sessions_stmt
            .query_map(rusqlite::params_from_iter(sessions_params.iter()), |row| {
                let id: String = row.get(0)?;
                let title: Option<String> = row.get(1)?;
                let created_at: i64 = row.get(2)?;
                let calendar_summary: Option<String> = row.get(3)?;
                let account_id: Option<String> = row.get(4)?;

                let display_title = title
                    .clone()
                    .or(calendar_summary.clone())
                    .unwrap_or_else(|| format!("Session {}", id));

                Ok(SearchResult {
                    result_type: "session".to_string(),
                    id: id.clone(),
                    title: display_title,
                    subtitle: calendar_summary.unwrap_or_default(),
                    content_preview: title.unwrap_or_default(),
                    timestamp: created_at,
                    session_id: Some(id),
                    account_id,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Search accounts
        let accounts_sql = format!(
            "{}
             SELECT a.id, a.name, a.domain, a.industry, a.stage, a.updated_at
             FROM accounts a
             WHERE a.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(a.name) LIKE ? OR LOWER(a.domain) LIKE ? OR LOWER(a.industry) LIKE ?)
             ORDER BY a.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut accounts_stmt = conn.prepare(&accounts_sql)?;
        let mut accounts_params = search_params();
        accounts_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );
        accounts_params.insert(
            active_vault_ids.len() + 2,
            SqlValue::from(search_pattern.clone()),
        );

        let accounts: Vec<SearchResult> = accounts_stmt
            .query_map(rusqlite::params_from_iter(accounts_params.iter()), |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let domain: Option<String> = row.get(2)?;
                let industry: Option<String> = row.get(3)?;
                let stage: Option<String> = row.get(4)?;
                let updated_at: i64 = row.get(5)?;

                let subtitle_parts: Vec<String> = vec![domain, industry, stage]
                    .into_iter()
                    .flatten()
                    .collect();

                Ok(SearchResult {
                    result_type: "account".to_string(),
                    id: id.clone(),
                    title: name.clone(),
                    subtitle: subtitle_parts.join(" • "),
                    content_preview: name,
                    timestamp: updated_at,
                    session_id: None,
                    account_id: Some(id),
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        let mut people_stmt =
            conn.prepare(include_str!("../../shared/sql/search_account_people.sql"))?;
        let account_people = people_stmt
            .query_map(
                params![
                    serde_json::to_string(active_vault_ids)?,
                    query.trim(),
                    limit as i64
                ],
                |row| {
                    Ok(SearchResult {
                        result_type: row.get("result_type")?,
                        id: row.get("id")?,
                        title: row.get("title")?,
                        subtitle: row.get("subtitle")?,
                        content_preview: row.get("content_preview")?,
                        timestamp: row.get("timestamp")?,
                        session_id: None,
                        account_id: Some(row.get("account_id")?),
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        // Search transcripts
        let transcripts_sql = format!(
            "{}
             SELECT t.id, t.session_id, t.speaker, t.content, t.timestamp, s.title, s.calendar_event_summary, s.account_id
             FROM transcriptions t
             JOIN sessions s ON t.session_id = s.id
             WHERE s.vault_id IN (SELECT vault_id FROM active_vaults)
               AND LOWER(t.content) LIKE ?
             ORDER BY t.timestamp DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut transcripts_stmt = conn.prepare(&transcripts_sql)?;

        let transcripts: Vec<SearchResult> = transcripts_stmt
            .query_map(rusqlite::params_from_iter(search_params().iter()), |row| {
                let id: String = row.get(0)?;
                let session_id: String = row.get(1)?;
                let speaker: String = row.get(2)?;
                let content: String = row.get(3)?;
                let timestamp: i64 = row.get(4)?;
                let session_title: Option<String> = row.get(5)?;
                let calendar_summary: Option<String> = row.get(6)?;
                let account_id: Option<String> = row.get(7)?;

                let session_name = session_title
                    .or(calendar_summary)
                    .unwrap_or_else(|| format!("Session {}", &session_id));

                let preview = Self::build_search_snippet(&content, query);

                Ok(SearchResult {
                    result_type: "transcript".to_string(),
                    id,
                    title: format!("[{}]", speaker),
                    subtitle: session_name,
                    content_preview: preview,
                    timestamp,
                    session_id: Some(session_id.clone().clone()),
                    account_id,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Search session notes
        let notes_sql = format!(
            "{}
             SELECT n.id, n.session_id, n.title, n.content, n.updated_at, s.title as session_title, s.calendar_event_summary, s.account_id
             FROM session_notes n
             JOIN sessions s ON n.session_id = s.id
             WHERE s.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(n.content) LIKE ? OR LOWER(n.title) LIKE ?)
             ORDER BY n.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut notes_stmt = conn.prepare(&notes_sql)?;
        let mut notes_params = search_params();
        notes_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );

        let notes: Vec<SearchResult> = notes_stmt
            .query_map(rusqlite::params_from_iter(notes_params.iter()), |row| {
                let id: String = row.get(0)?;
                let session_id: Option<String> = row.get(1)?;
                let title: Option<String> = row.get(2)?;
                let content: String = row.get(3)?;
                let updated_at: i64 = row.get(4)?;
                let session_title: Option<String> = row.get(5)?;
                let calendar_summary: Option<String> = row.get(6)?;
                let account_id: Option<String> = row.get(7)?;

                let session_name = session_title
                    .or(calendar_summary)
                    .or(session_id.as_ref().map(|id| format!("Session {}", id)))
                    .unwrap_or_else(|| "Unlinked note".to_string());

                // Extract plain text before selecting context around the match
                let plain_text = Self::extract_text_from_lexical(&content);
                let preview = Self::build_search_snippet(&plain_text, query);

                Ok(SearchResult {
                    result_type: "note".to_string(),
                    id,
                    title: title.unwrap_or_else(|| "Untitled Note".to_string()),
                    subtitle: session_name,
                    content_preview: preview,
                    timestamp: updated_at,
                    session_id,
                    account_id,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Search account notes
        let account_notes_sql = format!(
            "{}
             SELECT an.id, an.account_id, an.title, an.content, an.updated_at, a.name
             FROM account_notes an
             JOIN accounts a ON an.account_id = a.id
             WHERE a.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(an.content) LIKE ? OR LOWER(an.title) LIKE ?)
             ORDER BY an.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut account_notes_stmt = conn.prepare(&account_notes_sql)?;
        let mut account_notes_params = search_params();
        account_notes_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );

        let account_notes: Vec<SearchResult> = account_notes_stmt
            .query_map(
                rusqlite::params_from_iter(account_notes_params.iter()),
                |row| {
                    let id: String = row.get(0)?;
                    let account_id: String = row.get(1)?;
                    let title: Option<String> = row.get(2)?;
                    let content: String = row.get(3)?;
                    let updated_at: i64 = row.get(4)?;
                    let account_name: String = row.get(5)?;

                    // Extract plain text before selecting context around the match
                    let plain_text = Self::extract_text_from_lexical(&content);
                    let preview = Self::build_search_snippet(&plain_text, query);

                    // For untitled notes, show (AccountName Account Notes)
                    let display_title =
                        title.unwrap_or_else(|| format!("({} Account Notes)", account_name));

                    Ok(SearchResult {
                        result_type: "account_note".to_string(),
                        id,
                        title: display_title,
                        subtitle: account_name,
                        content_preview: preview,
                        timestamp: updated_at,
                        session_id: None,
                        account_id: Some(account_id),
                    })
                },
            )?
            .filter_map(|r| r.ok())
            .collect();

        // Search account tasks
        let tasks_sql = format!(
            "{}
             SELECT t.id, t.account_id, t.title, t.details, t.due_date, t.status, t.updated_at, a.name
             FROM account_tasks t
             JOIN accounts a ON t.account_id = a.id
             WHERE t.vault_id IN (SELECT vault_id FROM active_vaults)
               AND a.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(t.title) LIKE ?
                    OR LOWER(COALESCE(t.details, '')) LIKE ?
                    OR LOWER(a.name) LIKE ?)
             ORDER BY t.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut tasks_stmt = conn.prepare(&tasks_sql)?;
        let mut tasks_params = search_params();
        tasks_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );
        tasks_params.insert(
            active_vault_ids.len() + 2,
            SqlValue::from(search_pattern.clone()),
        );

        let tasks: Vec<SearchResult> = tasks_stmt
            .query_map(rusqlite::params_from_iter(tasks_params.iter()), |row| {
                let id: String = row.get(0)?;
                let account_id: String = row.get(1)?;
                let title: String = row.get(2)?;
                let details: Option<String> = row.get(3)?;
                let due_date: Option<String> = row.get(4)?;
                let status: String = row.get(5)?;
                let updated_at: i64 = row.get(6)?;
                let account_name: String = row.get(7)?;

                let status_label = match status.as_str() {
                    "backlog" => "Backlog",
                    "todo" => "Todo",
                    "in_progress" => "In Progress",
                    "done" => "Done",
                    "canceled" => "Canceled",
                    _ => "Todo",
                };
                let due_text = due_date
                    .map(|d| format!("Due {}", d))
                    .unwrap_or_else(|| "No due date".to_string());

                Ok(SearchResult {
                    result_type: "task".to_string(),
                    id,
                    title,
                    subtitle: format!("{} • {} • {}", account_name, status_label, due_text),
                    content_preview: Self::build_search_snippet(
                        &details.unwrap_or_default(),
                        query,
                    ),
                    timestamp: updated_at,
                    session_id: None,
                    account_id: Some(account_id),
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Search pinned resources
        let pinned_sql = format!(
            "{}
             SELECT pr.id, pr.session_id, pr.account_id, pr.resource_type, pr.title, pr.content, pr.timestamp,
                    s.title as session_title, s.calendar_event_summary
             FROM pinned_resources pr
             LEFT JOIN sessions s ON pr.session_id = s.id
             LEFT JOIN accounts a ON pr.account_id = a.id
             WHERE (LOWER(pr.title) LIKE ? OR LOWER(pr.content) LIKE ?)
               AND (pr.session_id IS NOT NULL OR pr.account_id IS NOT NULL)
               AND (pr.session_id IS NULL OR s.vault_id IN (SELECT vault_id FROM active_vaults))
               AND (pr.account_id IS NULL OR a.vault_id IN (SELECT vault_id FROM active_vaults))
             ORDER BY pr.timestamp DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut pinned_stmt = conn.prepare(&pinned_sql)?;
        let mut pinned_params = search_params();
        pinned_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );

        let pinned_resources: Vec<SearchResult> = pinned_stmt
            .query_map(rusqlite::params_from_iter(pinned_params.iter()), |row| {
                let id_str: String = row.get(0)?;
                let session_id: Option<String> = row.get(1)?;
                let account_id: Option<String> = row.get(2)?;
                let resource_type: String = row.get(3)?;
                let title: String = row.get(4)?;
                let content: String = row.get(5)?;
                let timestamp: i64 = row.get(6)?;
                let session_title: Option<String> = row.get(7)?;
                let calendar_summary: Option<String> = row.get(8)?;

                let session_name = session_title
                    .or(calendar_summary)
                    .or(session_id.as_ref().map(|id| format!("Session {}", id)))
                    .unwrap_or_else(|| "Account pin".to_string());

                // Show context around the matching text
                let preview = Self::build_search_snippet(&content, query);

                Ok(SearchResult {
                    result_type: "pinned_resource".to_string(),
                    id: id_str,
                    title: format!("[{}] {}", resource_type, title),
                    subtitle: session_name,
                    content_preview: preview,
                    timestamp,
                    session_id,
                    account_id,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Search talk tracks
        let talk_tracks_sql = format!(
            "{}
             SELECT tt.id, tt.title, tt.content, tt.updated_at
             FROM talk_tracks tt
             WHERE tt.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(tt.title) LIKE ? OR LOWER(tt.content) LIKE ?)
             ORDER BY tt.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut talk_tracks_stmt = conn.prepare(&talk_tracks_sql)?;
        let mut talk_tracks_params = search_params();
        talk_tracks_params.insert(
            active_vault_ids.len() + 1,
            SqlValue::from(search_pattern.clone()),
        );

        let talk_tracks: Vec<SearchResult> = talk_tracks_stmt
            .query_map(
                rusqlite::params_from_iter(talk_tracks_params.iter()),
                |row| {
                    let id: String = row.get(0)?;
                    let title: String = row.get(1)?;
                    let content: String = row.get(2)?;
                    let updated_at: i64 = row.get(3)?;

                    // Extract plain text before selecting context around the match
                    let plain_text = Self::extract_text_from_lexical(&content);
                    let preview = Self::build_search_snippet(&plain_text, query);

                    Ok(SearchResult {
                        result_type: "talk_track".to_string(),
                        id,
                        title,
                        subtitle: "Talk Track".to_string(),
                        content_preview: preview,
                        timestamp: updated_at,
                        session_id: None,
                        account_id: None,
                    })
                },
            )?
            .filter_map(|r| r.ok())
            .collect();

        // Search research threads (doc_chat_threads) - search title and message content
        let research_threads_sql = format!(
            "{}
             SELECT DISTINCT t.id, t.title, t.updated_at,
                    (SELECT m.content FROM doc_chat_messages m
                     WHERE m.thread_id = t.id AND LOWER(m.content) LIKE ?
                     ORDER BY m.timestamp DESC LIMIT 1) as matching_content
             FROM doc_chat_threads t
             LEFT JOIN doc_chat_messages m ON m.thread_id = t.id
             WHERE t.vault_id IN (SELECT vault_id FROM active_vaults)
               AND (LOWER(t.title) LIKE ? OR LOWER(m.content) LIKE ?)
             ORDER BY t.updated_at DESC
             LIMIT ?",
            active_vaults_cte
        );
        let mut research_threads_stmt = conn.prepare(&research_threads_sql)?;
        let mut research_threads_params: Vec<SqlValue> = active_vault_ids
            .iter()
            .cloned()
            .map(SqlValue::from)
            .collect();
        research_threads_params.extend([
            SqlValue::from(search_pattern.clone()),
            SqlValue::from(search_pattern.clone()),
            SqlValue::from(search_pattern.clone()),
            SqlValue::from(limit as i64),
        ]);

        let research_threads: Vec<SearchResult> = research_threads_stmt
            .query_map(
                rusqlite::params_from_iter(research_threads_params.iter()),
                |row| {
                    let id = row.get::<_, i64>(0)?.to_string();
                    let title: String = row.get(1)?;
                    let updated_at: i64 = row.get(2)?;
                    let matching_content: Option<String> = row.get(3)?;

                    // Show matching content preview if available
                    let preview = matching_content
                        .map(|c| Self::build_search_snippet(&c, query))
                        .unwrap_or_default();

                    Ok(SearchResult {
                        result_type: "research_thread".to_string(),
                        id,
                        title,
                        subtitle: "Research".to_string(),
                        content_preview: preview,
                        timestamp: updated_at,
                        session_id: None,
                        account_id: None,
                    })
                },
            )?
            .filter_map(|r| r.ok())
            .collect();

        let total_count = sessions.len()
            + accounts.len()
            + account_people.len()
            + transcripts.len()
            + notes.len()
            + account_notes.len()
            + tasks.len()
            + pinned_resources.len()
            + talk_tracks.len()
            + research_threads.len();

        Ok(GlobalSearchResults {
            sessions,
            accounts,
            account_people,
            transcripts,
            notes,
            account_notes,
            tasks,
            pinned_resources,
            talk_tracks,
            research_threads,
            total_count,
        })
    }

    // ============================================================
    // Doc Chat Thread Methods
    // ============================================================

    /// Create a new doc chat thread
    pub fn create_doc_chat_thread(&self, title: String, vault_id: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT INTO doc_chat_threads (vault_id, title, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![vault_id, title, now, now],
        )?;

        let thread_id = conn.last_insert_rowid();
        debug!(thread_id, "Created doc chat thread");
        Ok(thread_id)
    }

    /// Get all doc chat threads, ordered by updated_at desc
    pub fn get_doc_chat_threads(&self) -> Result<Vec<DocChatThread>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, created_at, updated_at FROM doc_chat_threads ORDER BY updated_at DESC"
        )?;

        let threads = stmt
            .query_map([], |row| {
                Ok(DocChatThread {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    created_at: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        Ok(threads)
    }

    /// Get a specific doc chat thread
    pub fn get_doc_chat_thread(&self, thread_id: i64) -> Result<DocChatThread> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, title, created_at, updated_at FROM doc_chat_threads WHERE id = ?1",
            params![thread_id],
            |row| {
                Ok(DocChatThread {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    created_at: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            },
        )
        .context("Thread not found")
    }

    /// Update a doc chat thread's title
    pub fn update_doc_chat_thread_title(&self, thread_id: i64, title: String) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "UPDATE doc_chat_threads SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, thread_id],
        )?;

        Ok(())
    }

    /// Delete a doc chat thread and all its messages
    pub fn delete_doc_chat_thread(&self, thread_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Messages are deleted via CASCADE
        conn.execute(
            "DELETE FROM doc_chat_threads WHERE id = ?1",
            params![thread_id],
        )?;

        debug!(thread_id, "Deleted doc chat thread");
        Ok(())
    }

    /// Add a message to a doc chat thread
    pub fn add_doc_chat_message(
        &self,
        thread_id: i64,
        role: String,
        content: String,
    ) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        conn.execute(
            "INSERT INTO doc_chat_messages (thread_id, role, content, timestamp) VALUES (?1, ?2, ?3, ?4)",
            params![thread_id, role, content, now],
        )?;

        let message_id = conn.last_insert_rowid();

        // Update thread's updated_at
        conn.execute(
            "UPDATE doc_chat_threads SET updated_at = ?1 WHERE id = ?2",
            params![now, thread_id],
        )?;

        Ok(message_id)
    }

    /// Get all messages for a doc chat thread
    pub fn get_doc_chat_messages(&self, thread_id: i64) -> Result<Vec<DocChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, role, content, timestamp FROM doc_chat_messages WHERE thread_id = ?1 ORDER BY timestamp ASC"
        )?;

        let messages = stmt
            .query_map(params![thread_id], |row| {
                Ok(DocChatMessage {
                    id: row.get(0)?,
                    thread_id: row.get(1)?,
                    role: row.get(2)?,
                    content: row.get(3)?,
                    timestamp: row.get(4)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        Ok(messages)
    }

    /// Update the content of a doc chat message (for streaming updates)
    pub fn update_doc_chat_message(&self, message_id: i64, content: String) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        conn.execute(
            "UPDATE doc_chat_messages SET content = ?1 WHERE id = ?2",
            params![content, message_id],
        )?;

        Ok(())
    }

    // ===== Talk Tracks =====

    /// Create a new talk track scoped to a vault
    pub fn create_talk_track_for_vault(
        &self,
        title: String,
        vault_id: Option<&str>,
    ) -> Result<String> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();
        let id = Uuid::new_v4().to_string();

        let max_order: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order), -1) FROM talk_tracks WHERE vault_id = ?1",
                params![vault_id],
                |row| row.get(0),
            )
            .unwrap_or(-1);
        let sort_order = max_order + 1;

        let crdt_state = note_crdt::bump_fields(
            None,
            &["title", "content", "sort_order", "vault_id"],
            &actor,
            now,
        );
        conn.execute(
            "INSERT INTO talk_tracks (id, title, content, sort_order, vault_id, crdt_state, created_at, updated_at) VALUES (?1, ?2, '', ?3, ?4, ?5, ?6, ?7)",
            params![id, title, sort_order, vault_id, crdt_state, now, now],
        )?;

        debug!(talk_track_id = %id, title = %title, vault_id = ?vault_id, "Created talk track");
        Ok(id)
    }

    /// List talk tracks scoped to a vault
    pub fn list_talk_tracks_for_vault(&self, vault_id: Option<&str>) -> Result<Vec<TalkTrack>> {
        let conn = self.conn.lock().unwrap();
        let Some(vault_id) = vault_id.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Vec::new());
        };

        let mut stmt = conn.prepare(
            "SELECT id, title, content, icon, sort_order, vault_id, created_at, updated_at FROM talk_tracks WHERE vault_id = ?1 ORDER BY sort_order ASC"
        )?;

        let rows = stmt.query_map(params![vault_id], |row| {
            Ok(TalkTrack {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                icon: row.get(3)?,
                sort_order: row.get(4)?,
                vault_id: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;

        let mut tracks = Vec::new();
        for track in rows {
            tracks.push(track?);
        }

        Ok(tracks)
    }

    /// Get a talk track by ID scoped to a vault
    pub fn get_talk_track_for_vault(&self, id: &str, vault_id: Option<&str>) -> Result<TalkTrack> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();

        conn.query_row(
            "SELECT id, title, content, icon, sort_order, vault_id, created_at, updated_at FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
            params![id, vault_id],
            |row| {
                Ok(TalkTrack {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    content: row.get(2)?,
                    icon: row.get(3)?,
                    sort_order: row.get(4)?,
                    vault_id: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            },
        ).map_err(|e| anyhow::anyhow!("Talk track not found in active vault: {}", e))
    }

    /// Update talk track title scoped to a vault
    pub fn update_talk_track_title_for_vault(
        &self,
        id: &str,
        title: String,
        vault_id: Option<&str>,
    ) -> Result<bool> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();

        let existing_title: Option<String> = conn
            .query_row(
                "SELECT title FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(existing_title) = existing_title else {
            return Err(anyhow::anyhow!("Talk track not found"));
        };
        if existing_title == title {
            return Ok(false);
        }

        let existing_crdt: Option<String> = conn
            .query_row(
                "SELECT crdt_state FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .ok();
        let next_crdt_state =
            note_crdt::bump_fields(existing_crdt.as_deref(), &["title"], &actor, now);

        let affected = conn.execute(
            "UPDATE talk_tracks SET title = ?1, crdt_state = ?2, updated_at = ?3 WHERE id = ?4 AND vault_id = ?5",
            params![title, next_crdt_state, now, id, vault_id],
        )?;

        if affected == 0 {
            return Err(anyhow::anyhow!("Talk track not found"));
        }

        debug!(talk_track_id = %id, title = %title, "Updated talk track title");
        Ok(true)
    }

    /// Update talk track icon scoped to a vault
    pub fn update_talk_track_icon_for_vault(
        &self,
        id: &str,
        icon: Option<String>,
        vault_id: Option<&str>,
    ) -> Result<bool> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();

        let existing_icon: Option<Option<String>> = conn
            .query_row(
                "SELECT icon FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(existing_icon) = existing_icon else {
            return Err(anyhow::anyhow!("Talk track not found"));
        };
        if existing_icon == icon {
            return Ok(false);
        }

        let existing_crdt: Option<String> = conn
            .query_row(
                "SELECT crdt_state FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .ok();
        let next_crdt_state =
            note_crdt::bump_fields(existing_crdt.as_deref(), &["icon"], &actor, now);

        let affected = conn.execute(
            "UPDATE talk_tracks SET icon = ?1, crdt_state = ?2, updated_at = ?3 WHERE id = ?4 AND vault_id = ?5",
            params![icon, next_crdt_state, now, id, vault_id],
        )?;

        if affected == 0 {
            return Err(anyhow::anyhow!("Talk track not found"));
        }

        debug!(talk_track_id = %id, icon = ?icon, "Updated talk track icon");
        Ok(true)
    }

    /// Update talk track content scoped to a vault
    pub fn update_talk_track_content_for_vault(
        &self,
        id: &str,
        content: String,
        vault_id: Option<&str>,
    ) -> Result<bool> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let actor = Self::sync_actor_id();

        let existing_content: Option<String> = conn
            .query_row(
                "SELECT content FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(existing_content) = existing_content else {
            return Err(anyhow::anyhow!("Talk track not found"));
        };
        if existing_content == content {
            debug!(
                talk_track_id = %id,
                existing_len = existing_content.len(),
                incoming_len = content.len(),
                "[talk-track-trace] content update skipped because payload matches existing content"
            );
            return Ok(false);
        }

        debug!(
            talk_track_id = %id,
            existing_len = existing_content.len(),
            incoming_len = content.len(),
            "[talk-track-trace] applying talk-track content update"
        );

        let existing_crdt: Option<String> = conn
            .query_row(
                "SELECT crdt_state FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
                params![id, vault_id],
                |row| row.get(0),
            )
            .ok();
        let next_crdt_state =
            note_crdt::bump_fields(existing_crdt.as_deref(), &["content"], &actor, now);

        let affected = conn.execute(
            "UPDATE talk_tracks SET content = ?1, crdt_state = ?2, updated_at = ?3 WHERE id = ?4 AND vault_id = ?5",
            params![content, next_crdt_state, now, id, vault_id],
        )?;

        if affected == 0 {
            return Err(anyhow::anyhow!("Talk track not found"));
        }

        trace!(
            talk_track_id = %id,
            content_len = content.len(),
            "Updated talk track content"
        );
        debug!(
            talk_track_id = %id,
            content_len = content.len(),
            updated_at = now,
            "[talk-track-trace] content update committed to local sqlite"
        );
        Ok(true)
    }

    pub fn get_talk_track_sync_record_for_vault(
        &self,
        id: &str,
        vault_id: Option<&str>,
    ) -> Result<TalkTrackSyncRecord> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();

        let record = conn.query_row(
            "SELECT id, title, content, icon, sort_order, vault_id, crdt_state, created_at, updated_at
             FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
            params![id, vault_id],
            |row| {
                Ok(TalkTrackSyncRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    content: row.get(2)?,
                    icon: row.get(3)?,
                    sort_order: row.get(4)?,
                    vault_id: row.get(5)?,
                    crdt_state: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            },
        )
        .map_err(|e| anyhow::anyhow!("Talk track not found in active vault: {}", e))?;

        Ok(record)
    }

    pub fn upsert_talk_track_from_cloud(
        &self,
        cloud_id: &str,
        title: &str,
        content: &str,
        icon: Option<&str>,
        sort_order: i32,
        vault_id: Option<&str>,
        crdt_state: Option<&str>,
        created_at: i64,
        updated_at: i64,
        incoming_actor: Option<&str>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let actor = incoming_actor.unwrap_or("cloud");

        let existing: Option<(String, i64, String, String, Option<String>, i64, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT id, updated_at, title, content, icon, sort_order, vault_id, crdt_state FROM talk_tracks WHERE id = ?1",
                params![cloud_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
            )
            .ok();

        match existing {
            Some((
                id,
                local_updated_at,
                local_title,
                local_content,
                local_icon,
                local_sort_order,
                local_vault_id,
                local_crdt_state,
            )) => {
                let mut local_values = BTreeMap::new();
                local_values.insert("title".to_string(), Value::String(local_title));
                local_values.insert("content".to_string(), Value::String(local_content));
                local_values.insert(
                    "icon".to_string(),
                    local_icon.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "sort_order".to_string(),
                    Value::Number(serde_json::Number::from(local_sort_order)),
                );
                local_values.insert(
                    "vault_id".to_string(),
                    local_vault_id.map(Value::String).unwrap_or(Value::Null),
                );

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert("title".to_string(), Value::String(title.to_string()));
                incoming_values.insert("content".to_string(), Value::String(content.to_string()));
                incoming_values.insert(
                    "icon".to_string(),
                    icon.map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "sort_order".to_string(),
                    Value::Number(serde_json::Number::from(sort_order)),
                );
                incoming_values.insert(
                    "vault_id".to_string(),
                    vault_id
                        .map(|value| Value::String(value.to_string()))
                        .unwrap_or(Value::Null),
                );

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_crdt_state.as_deref(),
                    crdt_state,
                    local_updated_at,
                    updated_at,
                    "local",
                    actor,
                );

                let merged_title = merged
                    .values
                    .get("title")
                    .and_then(|value| value.as_str().map(|text| text.to_string()))
                    .unwrap_or_else(|| title.to_string());
                let merged_content = merged
                    .values
                    .get("content")
                    .and_then(|value| value.as_str().map(|text| text.to_string()))
                    .unwrap_or_else(|| content.to_string());
                let merged_icon = merged.values.get("icon").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_sort_order = merged
                    .values
                    .get("sort_order")
                    .and_then(|value| value.as_i64())
                    .unwrap_or(sort_order as i64);
                let merged_vault_id = merged.values.get("vault_id").and_then(|value| match value {
                    Value::Null => None,
                    Value::String(text) => Some(text.clone()),
                    _ => Some(value.to_string()),
                });
                let merged_updated_at = merged.updated_at.max(updated_at).max(local_updated_at);

                conn.execute(
                    "UPDATE talk_tracks
                     SET title = ?1, content = ?2, icon = ?3, sort_order = ?4, vault_id = ?5, crdt_state = ?6, updated_at = ?7
                     WHERE id = ?8",
                    params![merged_title, merged_content, merged_icon, merged_sort_order, merged_vault_id, merged.state_json, merged_updated_at, cloud_id],
                )?;
                Ok(id)
            }
            None => {
                let initial_crdt_state = crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["title", "content", "icon", "sort_order", "vault_id"],
                        actor,
                        updated_at,
                    )
                });
                conn.execute(
                    "INSERT INTO talk_tracks (id, title, content, icon, sort_order, vault_id, crdt_state, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![cloud_id, title, content, icon, sort_order as i64, vault_id, initial_crdt_state, created_at, updated_at],
                )?;
                Ok(cloud_id.to_string())
            }
        }
    }

    pub fn delete_talk_track_by_cloud_id(&self, cloud_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM talk_tracks WHERE id = ?1", params![cloud_id])?;
        Ok(deleted > 0)
    }

    /// Delete a talk track by ID
    pub fn delete_talk_track_for_vault(&self, id: &str, vault_id: Option<&str>) -> Result<()> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();

        let affected = conn.execute(
            "DELETE FROM talk_tracks WHERE id = ?1 AND vault_id = ?2",
            params![id, vault_id],
        )?;

        if affected == 0 {
            return Err(anyhow::anyhow!("Talk track not found"));
        }

        debug!(talk_track_id = %id, "Deleted talk track");
        Ok(())
    }

    /// Reorder talk tracks - takes a list of IDs in the new order
    pub fn reorder_talk_tracks_for_vault(
        &self,
        ids: Vec<String>,
        vault_id: Option<&str>,
    ) -> Result<()> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Active vault is required for talk tracks"))?;
        let conn = self.conn.lock().unwrap();

        for (index, id) in ids.iter().enumerate() {
            let affected = conn.execute(
                "UPDATE talk_tracks SET sort_order = ?1 WHERE id = ?2 AND vault_id = ?3",
                params![index as i64, id, vault_id],
            )?;

            if affected == 0 {
                return Err(anyhow::anyhow!("Talk track not found"));
            }
        }

        debug!(count = ids.len(), "Reordered talk tracks");
        Ok(())
    }

    // ========================================================================
    // People — vault-scoped identity CRUD
    // ========================================================================

    /// Upsert a Person record. Normalizes email, last-write-wins.
    pub fn upsert_person(
        &self,
        id: &str,
        vault_id: &str,
        canonical_email: &str,
        name: Option<&str>,
        title: Option<&str>,
        is_internal: bool,
        internal_user_email: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let created_at = Self::normalize_unix_seconds(created_at);
        let updated_at = Self::normalize_unix_seconds(updated_at);
        let email_norm = canonical_email.trim().to_lowercase();
        conn.execute(
            "INSERT INTO people (id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, deleted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,0)
             ON CONFLICT(id) DO UPDATE SET
               canonical_email = excluded.canonical_email,
               name = COALESCE(excluded.name, people.name),
               title = COALESCE(excluded.title, people.title),
               is_internal = MAX(excluded.is_internal, people.is_internal),
               internal_user_email = COALESCE(excluded.internal_user_email, people.internal_user_email),
               updated_at = MAX(excluded.updated_at, people.updated_at),
               deleted = 0
             WHERE excluded.updated_at >= people.updated_at",
            params![id, vault_id, email_norm, name, title, is_internal as i64, internal_user_email, created_at, updated_at],
        )?;
        Ok(())
    }

    /// Preserve server-confirmed aliases separately from ordinary profile edits.
    pub fn set_person_identity_from_cloud(
        &self,
        id: &str,
        identity: Option<&str>,
        updated_at: i64,
    ) -> Result<()> {
        if let Some(identity) = identity {
            let _: serde_json::Value = serde_json::from_str(identity)?;
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE people SET person_identity = ?2 WHERE id = ?1 AND updated_at <= ?3",
                params![id, identity, Self::normalize_unix_seconds(updated_at)],
            )?;
        }
        Ok(())
    }

    /// Soft-delete a Person.
    pub fn delete_person(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        tx.execute("UPDATE people SET deleted = 1 WHERE id = ?1", params![id])?;

        // Soft-cascade person removal to account/session link tables.
        tx.execute(
            "UPDATE account_people SET deleted = 1 WHERE person_id = ?1",
            params![id],
        )?;
        tx.execute(
            "UPDATE session_people SET deleted = 1 WHERE person_id = ?1",
            params![id],
        )?;

        tx.commit()?;
        Ok(())
    }

    /// Get a person by normalized email within a vault.
    pub fn get_person_id_by_email(&self, vault_id: &str, email: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let email_norm = email.trim().to_lowercase();
        let id: Option<String> = conn
            .query_row(
                "SELECT id
             FROM people
             WHERE vault_id = ?1 AND deleted = 0 AND (lower(canonical_email) = ?2 OR EXISTS (SELECT 1 FROM json_each(COALESCE(person_identity, '{}'), '$.emails') WHERE json_extract(value, '$.email') = ?2))
             ORDER BY updated_at DESC, created_at DESC, id ASC
             LIMIT 1",
                params![vault_id, email_norm],
                |row| row.get(0),
            )
            .optional()?;
        Ok(id)
    }

    pub fn get_person_by_email(&self, vault_id: &str, email: &str) -> Result<Option<PersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let email_norm = email.trim().to_lowercase();
        conn.query_row(
            "SELECT id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, person_identity

             FROM people
             WHERE vault_id = ?1 AND deleted = 0 AND (lower(canonical_email) = ?2 OR EXISTS (SELECT 1 FROM json_each(COALESCE(person_identity, '{}'), '$.emails') WHERE json_extract(value, '$.email') = ?2))
             ORDER BY updated_at DESC, created_at DESC, id ASC
             LIMIT 1",
            params![vault_id, email_norm],
            |row| {
                Ok(PersonRecord {
                    person_identity: row.get(9)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    canonical_email: row.get(2)?,
                    name: row.get(3)?,
                    title: row.get(4)?,
                    is_internal: row.get::<_, i64>(5)? != 0,
                    internal_user_email: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn get_all_people_for_sync(&self) -> Result<Vec<PersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, person_identity

             FROM people
             WHERE deleted = 0
               AND (cloud_sync_version IS NULL OR cloud_sync_version < updated_at)
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PersonRecord {
                    person_identity: row.get(9)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    canonical_email: row.get(2)?,
                    name: row.get(3)?,
                    title: row.get(4)?,
                    is_internal: row.get::<_, i64>(5)? != 0,
                    internal_user_email: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_people_by_ids(&self, ids: &[String]) -> Result<Vec<PersonRecord>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let conn = self.conn.lock().unwrap();
        let mut sql = String::from(
            "SELECT id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, person_identity

             FROM people
             WHERE deleted = 0 AND id IN (",
        );
        for (idx, _) in ids.iter().enumerate() {
            if idx > 0 {
                sql.push(',');
            }
            sql.push_str(&format!("?{}", idx + 1));
        }
        sql.push(')');

        let params = ids.iter().cloned().map(rusqlite::types::Value::from);
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params), |row| {
                Ok(PersonRecord {
                    person_identity: row.get(9)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    canonical_email: row.get(2)?,
                    name: row.get(3)?,
                    title: row.get(4)?,
                    is_internal: row.get::<_, i64>(5)? != 0,
                    internal_user_email: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ── AccountPerson ─────────────────────────────────────────────────────

    /// Upsert an AccountPerson link (account-context override).
    pub fn upsert_account_person(
        &self,
        id: &str,
        vault_id: &str,
        account_id: &str,
        person_id: &str,
        override_role: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let created_at = Self::normalize_unix_seconds(created_at);
        let updated_at = Self::normalize_unix_seconds(updated_at);
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM account_people WHERE vault_id = ?1 AND account_id = ?2 AND person_id = ?3 LIMIT 1",
                params![vault_id, account_id, person_id],
                |row| row.get(0),
            )
            .optional()?;

        let final_id = existing_id.as_deref().unwrap_or(id);
        conn.execute(
            "INSERT INTO account_people (id, vault_id, account_id, person_id, override_role, created_at, updated_at, deleted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,0)
             ON CONFLICT(id) DO UPDATE SET
               person_id = excluded.person_id,
               override_role = excluded.override_role,
               updated_at = MAX(excluded.updated_at, account_people.updated_at),
               deleted = 0
             WHERE excluded.updated_at >= account_people.updated_at",
            params![final_id, vault_id, account_id, person_id, override_role, created_at, updated_at],
        )?;
        Ok(())
    }

    pub fn delete_account_person(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE account_people SET deleted = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn delete_account_person_for_vault(&self, id: &str, vault_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();
        let changed = conn.execute(
            "UPDATE account_people
             SET deleted = 1,
                 updated_at = MAX(updated_at, ?3)
             WHERE id = ?1 AND vault_id = ?2",
            params![id, vault_id, now],
        )?;
        Ok(changed > 0)
    }

    /// Get all AccountPerson links for an account, joined with person email.
    pub fn list_account_people(
        &self,
        vault_id: &str,
        account_id: &str,
    ) -> Result<Vec<AccountPersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ap.id, ap.vault_id, ap.account_id, ap.person_id, p.canonical_email, p.name, p.title, p.is_internal, p.internal_user_email,
                    ap.override_role, ap.created_at, ap.updated_at, p.person_identity

             FROM account_people ap
             JOIN people p ON p.id = ap.person_id AND p.deleted = 0
             WHERE ap.vault_id = ?1 AND ap.account_id = ?2 AND ap.deleted = 0
             ORDER BY ap.updated_at DESC",
        )?;
        let rows = stmt
            .query_map(params![vault_id, account_id], |row| {
                Ok(AccountPersonRecord {
                    person_identity: row.get(12)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    person_id: row.get(3)?,
                    canonical_email: row.get(4)?,
                    person_name: row.get(5)?,
                    person_title: row.get(6)?,
                    is_internal: row.get::<_, i64>(7)? != 0,
                    internal_user_email: row.get(8)?,
                    override_role: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_all_account_people_for_sync(&self) -> Result<Vec<AccountPersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ap.id, ap.vault_id, ap.account_id, ap.person_id, p.canonical_email, p.name, p.title, p.is_internal, p.internal_user_email,
                    ap.override_role, ap.created_at, ap.updated_at, p.person_identity

             FROM account_people ap
             JOIN people p ON p.id = ap.person_id AND p.deleted = 0
             WHERE ap.deleted = 0
               AND (ap.cloud_sync_version IS NULL OR ap.cloud_sync_version < ap.updated_at)
             ORDER BY ap.updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AccountPersonRecord {
                    person_identity: row.get(12)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    account_id: row.get(2)?,
                    person_id: row.get(3)?,
                    canonical_email: row.get(4)?,
                    person_name: row.get(5)?,
                    person_title: row.get(6)?,
                    is_internal: row.get::<_, i64>(7)? != 0,
                    internal_user_email: row.get(8)?,
                    override_role: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Repair account_people links that still point at legacy duplicate person ids for the
    /// same canonical email. This keeps account-detail edits targeting the same person row
    /// that reads and sync use.
    pub fn canonicalize_account_people_for_account(
        &self,
        vault_id: &str,
        account_id: &str,
        updated_at: i64,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        let rows: Vec<(String, String, String, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT ap.id, ap.person_id, p.canonical_email, ap.override_role
                 FROM account_people ap
                 JOIN people p ON p.id = ap.person_id AND p.deleted = 0
                 WHERE ap.vault_id = ?1 AND ap.account_id = ?2 AND ap.deleted = 0",
            )?;
            let mapped_rows = stmt.query_map(params![vault_id, account_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })?;
            mapped_rows.collect::<std::result::Result<Vec<_>, _>>()?
        };

        for (link_id, person_id, canonical_email, override_role) in rows {
            let canonical_person_id: Option<String> = tx
                .query_row(
                    "SELECT id
                     FROM people
                     WHERE vault_id = ?1 AND lower(canonical_email) = ?2 AND deleted = 0
                     ORDER BY updated_at DESC, created_at DESC, id ASC
                     LIMIT 1",
                    params![vault_id, canonical_email.trim().to_lowercase()],
                    |row| row.get(0),
                )
                .optional()?;

            let Some(canonical_person_id) = canonical_person_id else {
                continue;
            };

            if canonical_person_id == person_id {
                continue;
            }

            let existing_link_id: Option<String> = tx
                .query_row(
                    "SELECT id
                     FROM account_people
                     WHERE vault_id = ?1 AND account_id = ?2 AND person_id = ?3 AND deleted = 0
                     LIMIT 1",
                    params![vault_id, account_id, canonical_person_id],
                    |row| row.get(0),
                )
                .optional()?;

            if let Some(existing_link_id) = existing_link_id {
                tx.execute(
                    "UPDATE account_people
                     SET override_role = COALESCE(override_role, ?2),
                         updated_at = MAX(updated_at, ?3),
                         deleted = 0
                     WHERE id = ?1",
                    params![existing_link_id, override_role, updated_at],
                )?;
                tx.execute(
                    "UPDATE account_people
                     SET deleted = 1,
                         updated_at = MAX(updated_at, ?2)
                     WHERE id = ?1",
                    params![link_id, updated_at],
                )?;
            } else {
                tx.execute(
                    "UPDATE account_people
                     SET person_id = ?1,
                         updated_at = MAX(updated_at, ?2)
                     WHERE id = ?3",
                    params![canonical_person_id, updated_at, link_id],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    /// Backfill account_people for an account from all locally-known session_people
    /// rows on sessions currently linked to that account.
    pub fn backfill_account_people_from_account_sessions(
        &self,
        vault_id: &str,
        account_id: &str,
        updated_at: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT sp.person_id
             FROM session_people sp
             JOIN sessions s ON s.id = sp.session_id
             WHERE sp.vault_id = ?1
               AND s.account_id = ?2
               AND sp.deleted = 0",
        )?;

        let person_ids = stmt
            .query_map(params![vault_id, account_id], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);

        for person_id in person_ids {
            let link_exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM account_people
                     WHERE vault_id = ?1 AND account_id = ?2 AND person_id = ?3
                     LIMIT 1",
                    params![vault_id, account_id, person_id],
                    |row| row.get(0),
                )
                .optional()?;
            if link_exists.is_some() {
                continue;
            }

            let final_id = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "INSERT INTO account_people
                     (id, vault_id, account_id, person_id, override_role, created_at, updated_at, deleted)
                 VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, 0)
                 ON CONFLICT(id) DO UPDATE SET
                     updated_at = MAX(excluded.updated_at, account_people.updated_at),
                     deleted = 0
                 WHERE excluded.updated_at >= account_people.updated_at",
                params![final_id, vault_id, account_id, person_id, updated_at, updated_at],
            )?;
        }

        Ok(())
    }

    // ── SessionPerson ──────────────────────────────────────────────────────

    pub fn upsert_session_person(
        &self,
        id: &str,
        vault_id: &str,
        session_id: &str,
        person_id: &str,
        response_status: Option<&str>,
        is_self: bool,
        attendees_omitted: bool,
        source_event_id: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let created_at = Self::normalize_unix_seconds(created_at);
        let updated_at = Self::normalize_unix_seconds(updated_at);
        let existing_row: Option<(String, Option<String>, i64, i64, Option<String>, i64)> = conn
            .query_row(
                "SELECT id, response_status, is_self, attendees_omitted, source_event_id, deleted
                 FROM session_people
                 WHERE vault_id = ?1 AND session_id = ?2 AND person_id = ?3
                 LIMIT 1",
                params![vault_id, session_id, person_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()?;

        if let Some((
            existing_id,
            existing_response_status,
            existing_is_self,
            existing_attendees_omitted,
            existing_source_event_id,
            existing_deleted,
        )) = existing_row.as_ref()
        {
            let same_payload = *existing_deleted == 0
                && existing_response_status.as_deref() == response_status
                && (*existing_is_self != 0) == is_self
                && (*existing_attendees_omitted != 0) == attendees_omitted
                && existing_source_event_id.as_deref() == source_event_id;
            if same_payload {
                return Ok(false);
            }
            conn.execute(
                "INSERT INTO session_people (id, vault_id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, deleted)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0)
                 ON CONFLICT(id) DO UPDATE SET
                   response_status = excluded.response_status,
                   is_self = excluded.is_self,
                   attendees_omitted = excluded.attendees_omitted,
                   source_event_id = COALESCE(excluded.source_event_id, session_people.source_event_id),
                   updated_at = MAX(excluded.updated_at, session_people.updated_at),
                   deleted = 0
                 WHERE excluded.updated_at >= session_people.updated_at",
                params![existing_id, vault_id, session_id, person_id, response_status, is_self as i64, attendees_omitted as i64, source_event_id, created_at, updated_at],
            )?;
            return Ok(true);
        }

        conn.execute(
            "INSERT INTO session_people (id, vault_id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, deleted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0)
             ON CONFLICT(id) DO UPDATE SET
               person_id = excluded.person_id,
               response_status = excluded.response_status,
               is_self = excluded.is_self,
               attendees_omitted = excluded.attendees_omitted,
               source_event_id = COALESCE(excluded.source_event_id, session_people.source_event_id),
               updated_at = MAX(excluded.updated_at, session_people.updated_at),
               deleted = 0
             WHERE excluded.updated_at >= session_people.updated_at",
            params![id, vault_id, session_id, person_id, response_status, is_self as i64, attendees_omitted as i64, source_event_id, created_at, updated_at],
        )?;
        Ok(true)
    }

    pub fn delete_session_person(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE session_people SET deleted = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn list_session_people(
        &self,
        vault_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionPersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT sp.id, sp.vault_id, sp.session_id, sp.person_id, p.canonical_email, p.name, p.title, p.is_internal,
                    sp.response_status, sp.is_self, sp.attendees_omitted, sp.source_event_id, sp.created_at, sp.updated_at, p.person_identity

             FROM session_people sp
             JOIN people p ON p.id = sp.person_id AND p.deleted = 0
             WHERE sp.vault_id = ?1 AND sp.session_id = ?2 AND sp.deleted = 0
             ORDER BY sp.created_at ASC",
        )?;
        let rows = stmt
            .query_map(params![vault_id, session_id], |row| {
                Ok(SessionPersonRecord {
                    person_identity: row.get(14)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    session_id: row.get(2)?,
                    person_id: row.get(3)?,
                    canonical_email: row.get(4)?,
                    person_name: row.get(5)?,
                    person_title: row.get(6)?,
                    is_internal: row.get::<_, i64>(7)? != 0,
                    response_status: row.get(8)?,
                    is_self: row.get::<_, i64>(9)? != 0,
                    attendees_omitted: row.get::<_, i64>(10)? != 0,
                    source_event_id: row.get(11)?,
                    created_at: row.get(12)?,
                    updated_at: row.get(13)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_all_session_people_for_sync(&self) -> Result<Vec<SessionPersonRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT sp.id, sp.vault_id, sp.session_id, sp.person_id, p.canonical_email, p.name, p.title, p.is_internal,
                    sp.response_status, sp.is_self, sp.attendees_omitted, sp.source_event_id, sp.created_at, sp.updated_at, p.person_identity

             FROM session_people sp
             JOIN people p ON p.id = sp.person_id AND p.deleted = 0
             WHERE sp.deleted = 0
               AND (sp.cloud_sync_version IS NULL OR sp.cloud_sync_version < sp.updated_at)
             ORDER BY sp.updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(SessionPersonRecord {
                    person_identity: row.get(14)?,
                    id: row.get(0)?,
                    vault_id: row.get(1)?,
                    session_id: row.get(2)?,
                    person_id: row.get(3)?,
                    canonical_email: row.get(4)?,
                    person_name: row.get(5)?,
                    person_title: row.get(6)?,
                    is_internal: row.get::<_, i64>(7)? != 0,
                    response_status: row.get(8)?,
                    is_self: row.get::<_, i64>(9)? != 0,
                    attendees_omitted: row.get::<_, i64>(10)? != 0,
                    source_event_id: row.get(11)?,
                    created_at: row.get(12)?,
                    updated_at: row.get(13)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

/// First-class Person record from local SQLite
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PersonRecord {
    pub id: String,
    pub vault_id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub is_internal: bool,
    pub internal_user_email: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account-context person link with overrides
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AccountPersonRecord {
    pub id: String,
    pub vault_id: String,
    pub account_id: String,
    pub person_id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    pub person_name: Option<String>,
    pub person_title: Option<String>,
    pub is_internal: bool,
    pub internal_user_email: Option<String>,
    pub override_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Session participant record
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SessionPersonRecord {
    pub id: String,
    pub vault_id: String,
    pub session_id: String,
    pub person_id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    pub person_name: Option<String>,
    pub person_title: Option<String>,
    pub is_internal: bool,
    pub response_status: Option<String>,
    pub is_self: bool,
    pub attendees_omitted: bool,
    pub source_event_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Talk track struct for serialization
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TalkTrack {
    pub id: String,
    pub title: String,
    pub content: String,
    pub icon: Option<String>,
    pub sort_order: i64,
    pub vault_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct TalkTrackSyncRecord {
    pub id: String,
    pub title: String,
    pub content: String,
    pub icon: Option<String>,
    pub sort_order: i64,
    pub vault_id: Option<String>,
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Pinned resource struct for serialization
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PinnedResource {
    pub id: String,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    pub url: Option<String>,
    pub timestamp: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SessionPinnedResourceTimelineRecord {
    pub id: String,
    pub resource_type: String,
    pub title: String,
    pub timestamp: i64,
    pub session_id: String,
}

/// Pinned resource with session info for account view
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PinnedResourceWithSession {
    pub id: String,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    pub url: Option<String>,
    pub timestamp: i64,
    pub session_id: Option<String>, // None for account-level pins
    pub session_title: Option<String>,
    pub calendar_event_summary: Option<String>,
    pub session_created_at: i64,
}

/// Search result item for global search
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SearchResult {
    pub result_type: String,
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub content_preview: String,
    pub timestamp: i64,
    pub session_id: Option<String>,
    pub account_id: Option<String>,
}

/// Global search results grouped by type
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct GlobalSearchResults {
    pub sessions: Vec<SearchResult>,
    pub accounts: Vec<SearchResult>,
    pub account_people: Vec<SearchResult>,
    pub transcripts: Vec<SearchResult>,
    pub notes: Vec<SearchResult>,
    pub account_notes: Vec<SearchResult>,
    pub tasks: Vec<SearchResult>,
    pub pinned_resources: Vec<SearchResult>,
    pub talk_tracks: Vec<SearchResult>,
    pub research_threads: Vec<SearchResult>,
    pub total_count: usize,
}

#[cfg(test)]
mod schema_migration_tests {
    #[test]
    fn synced_comment_accepts_corrected_creation_time() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("comments.db")).unwrap();
        let account = db
            .create_account(
                "vault",
                "Example".into(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        for (created, updated) in [(200, 200), (100, 201), (200, 200)] {
            db.upsert_account_comment_from_cloud(
                "comment",
                &account.id,
                None,
                None,
                "Example",
                created,
                updated,
            )
            .unwrap();
        }
        let comments = db.get_account_comments(&account.id).unwrap();
        assert_eq!(comments.len(), 1);
        assert_eq!((comments[0].created_at, comments[0].updated_at), (100, 201));
    }

    #[test]
    fn session_note_presence_handles_empty_editors_and_embeds() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../__tests__/fixtures/sessionNoteContent.json"
        ))
        .unwrap();
        for case in cases.as_array().unwrap() {
            assert_eq!(
                super::has_session_note_content(case["content"].as_str().unwrap()),
                case["expected"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn session_page_notes_presence_is_scoped_to_the_fetched_page() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("notes-presence.db")).unwrap();
        let mut ids = Vec::new();
        for title in ["A empty", "B notes", "C other workspace", "D notes"] {
            let vault = if title.starts_with('C') {
                "other"
            } else {
                "vault"
            };
            ids.push(
                db.create_session_with_cloud_id(Some(title.into()), None, None, vault)
                    .unwrap()
                    .0,
            );
        }
        {
            let conn = db.conn.lock().unwrap();
            for (index, content) in [
                r#"{"root":{"children":[{"type":"paragraph","children":[]}]}}"#,
                "Useful notes",
                "Other workspace notes",
                r#"{"root":{"children":[{"type":"image","src":"example"}]}}"#,
            ]
            .iter()
            .enumerate()
            {
                conn.execute("INSERT INTO session_notes (id, session_id, content, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 1)",
                    rusqlite::params![format!("note-{}", index), ids[index], content]).unwrap();
            }
        }
        let page = |offset| {
            db.get_sessions_page(
                None,
                true,
                &["vault".into()],
                None,
                None,
                None,
                Some("all"),
                Some("title-asc"),
                1,
                offset,
            )
            .unwrap()
        };
        assert!(page(0).session_ids_with_notes.is_empty());
        assert_eq!(page(1).session_ids_with_notes, vec![ids[1].clone()]);
        assert_eq!(page(2).session_ids_with_notes, vec![ids[3].clone()]);
        assert!(page(3).session_ids_with_notes.is_empty());

        // Filter before pagination so an empty first meeting cannot hide later matches.
        let filtered = |offset, search| {
            db.get_sessions_page(
                None,
                true,
                &["vault".into()],
                search,
                None,
                Some("has-notes"),
                Some("all"),
                Some("title-asc"),
                1,
                offset,
            )
            .unwrap()
        };
        let first = filtered(0, None);
        assert_eq!(first.sessions[0].id, ids[1]);
        assert_eq!(first.total_count, 2);
        assert_eq!(first.unfiltered_count, 3);
        assert!(first.has_more);
        let second = filtered(1, None);
        assert_eq!(second.sessions[0].id, ids[3]);
        assert!(!second.has_more);
        assert_eq!(filtered(0, Some("B notes")).total_count, 1);
        assert_eq!(filtered(0, Some("A empty")).total_count, 0);
        // Multiple notes must not duplicate meetings or inflate the count.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO session_notes (id, session_id, content, created_at, updated_at) VALUES ('duplicate-note', ?1, 'More notes', 1, 1)", [&ids[1]]).unwrap();
        }
        assert_eq!(filtered(0, None).total_count, 2);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE session_notes SET content = '   ' WHERE session_id = ?1",
                [&ids[1]],
            )
            .unwrap();
        }
        let cleared = filtered(0, None);
        assert_eq!(cleared.total_count, 1);
        assert_eq!(cleared.sessions[0].id, ids[3]);
    }

    #[test]
    fn pinned_resource_rename_preserves_scope_and_advances_sync_version() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("pins.db")).unwrap();
        let session = db
            .create_session_with_cloud_id(Some("Meeting".into()), None, None, "vault")
            .unwrap()
            .0;
        db.save_pinned_resource(
            "session-pin",
            &session,
            "source",
            "Old",
            "body",
            Some("https://example.com"),
        )
        .unwrap();
        let before = db.get_pinned_resource_for_sync("session-pin").unwrap();
        db.update_pinned_resource_title("session-pin", "New")
            .unwrap();
        let after = db.get_pinned_resource_for_sync("session-pin").unwrap();
        assert_eq!(after.session_id.as_deref(), Some(session.as_str()));
        assert_eq!(after.account_id, None);
        assert_eq!(after.title, "New");
        assert_eq!(after.content, before.content);
        assert_eq!(after.url, before.url);
        assert!(after.updated_at > before.updated_at);
        assert_eq!(after.timestamp, after.updated_at);
        db.update_pinned_resource_title("session-pin", "Newest")
            .unwrap();
        assert!(
            db.get_pinned_resource_for_sync("session-pin")
                .unwrap()
                .updated_at
                > after.updated_at
        );

        // Account pins must also retain their parent in the wire payload.
        let account = db
            .create_account(
                "vault",
                "Account".into(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE pinned_resources SET session_id = NULL, account_id = ?1 WHERE id = 'session-pin'", [&account.id]).unwrap();
        drop(conn);
        db.update_pinned_resource_title("session-pin", "Account pin")
            .unwrap();
        let account_pin = db.get_pinned_resource_for_sync("session-pin").unwrap();
        assert_eq!(account_pin.session_id, None);
        assert_eq!(account_pin.account_id.as_deref(), Some(account.id.as_str()));
        assert!(db.get_pinned_resource_for_sync("missing").is_err());
    }

    #[test]
    fn import_transcription_preserves_order_and_existing_text() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("import.db")).unwrap();
        let session = db
            .create_session_with_cloud_id(Some("Imported meeting".into()), None, None, "vault")
            .unwrap()
            .0;
        db.save_transcription(&session, "Existing".into(), "Earlier text".into())
            .unwrap();
        let turns = vec![
            ("Jane".into(), " First turn ".into()),
            ("Alex".into(), "Second turn".into()),
            ("Jane".into(), "Third turn".into()),
        ];
        assert_eq!(db.import_transcription_turns(&session, &turns).unwrap(), 3);
        let stored = db.get_session_transcriptions(&session).unwrap();
        assert_eq!(stored.len(), 4);
        assert_eq!(stored[0].content, "Earlier text");
        assert_eq!(stored[1].speaker, "Jane");
        assert_eq!(stored[1].content, "First turn");
        assert_eq!(stored[2].speaker, "Alex");
        assert_eq!(stored[3].content, "Third turn");
        assert!(stored
            .windows(2)
            .all(|pair| pair[0].timestamp < pair[1].timestamp));
    }

    #[test]
    fn import_transcription_rejects_invalid_batch_without_partial_writes() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("invalid-import.db")).unwrap();
        let session = db
            .create_session_with_cloud_id(Some("Imported meeting".into()), None, None, "vault")
            .unwrap()
            .0;
        assert!(db
            .import_transcription_turns(
                &session,
                &[("Jane".into(), "Valid".into()), ("Alex".into(), " ".into()),]
            )
            .is_err());
        assert!(db.get_session_transcriptions(&session).unwrap().is_empty());
    }

    #[test]
    fn import_transcription_rolls_back_on_storage_failure() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("rollback-import.db")).unwrap();
        let session = db
            .create_session_with_cloud_id(Some("Meeting".into()), None, None, "vault")
            .unwrap()
            .0;
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER reject_import BEFORE INSERT ON transcriptions
             WHEN NEW.content = 'Reject' BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
            )
            .unwrap();
        assert!(db
            .import_transcription_turns(
                &session,
                &[
                    ("Jane".into(), "Valid".into()),
                    ("Alex".into(), "Reject".into()),
                ]
            )
            .is_err());
        assert!(db.get_session_transcriptions(&session).unwrap().is_empty());
    }

    #[test]
    fn person_identity_survives_primary_changes_and_moved_links() {
        let dir = tempfile::tempdir().unwrap();
        let db = super::SessionDB::new(&dir.path().join("identity-test.db")).unwrap();
        db.upsert_person(
            "target",
            "vault",
            "old@customer.test",
            Some("Daniel"),
            None,
            false,
            None,
            1,
            1,
        )
        .unwrap();
        db.upsert_person(
            "source",
            "vault",
            "new@customer.test",
            Some("Daniel Rodriguez"),
            None,
            false,
            None,
            1,
            1,
        )
        .unwrap();
        db.upsert_account_person(
            "moved",
            "vault",
            "account",
            "source",
            Some("Champion"),
            1,
            1,
        )
        .unwrap();
        // Cloud merge tombstones are applied before the survivor's new primary.
        db.delete_person("source").unwrap();
        db.upsert_person(
            "target",
            "vault",
            "new@customer.test",
            Some("Daniel Rodriguez"),
            None,
            false,
            None,
            1,
            10,
        )
        .unwrap();
        let identity = r#"{"emails":[{"email":"old@customer.test","retired":true},{"email":"new@customer.test","retired":false}],"avatar_seed":"old@customer.test","merged_ids":["source"]}"#;
        db.set_person_identity_from_cloud("target", Some(identity), 10)
            .unwrap();
        db.upsert_account_person(
            "moved",
            "vault",
            "account",
            "target",
            Some("Champion"),
            1,
            10,
        )
        .unwrap();
        assert_eq!(
            db.get_person_id_by_email("vault", "OLD@CUSTOMER.TEST")
                .unwrap()
                .as_deref(),
            Some("target")
        );
        assert_eq!(
            db.get_person_id_by_email("vault", "new@customer.test")
                .unwrap()
                .as_deref(),
            Some("target")
        );
        assert!(db
            .get_person_id_by_email("other", "new@customer.test")
            .unwrap()
            .is_none());
        let links = db.list_account_people("vault", "account").unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].person_id, "target");
        assert_eq!(links[0].person_identity.as_deref(), Some(identity));
        // Old clients omitting identity metadata must not erase confirmed aliases.
        db.set_person_identity_from_cloud("target", None, 11)
            .unwrap();
        assert_eq!(
            db.get_person_by_email("vault", "new@customer.test")
                .unwrap()
                .unwrap()
                .person_identity
                .as_deref(),
            Some(identity)
        );
    }
    use super::{compare_prospect_custom_values, SessionDB};
    use rusqlite::{params, Connection};
    use std::cmp::Ordering;
    use std::collections::HashSet;

    #[test]
    fn prospect_custom_sort_uses_typed_values_and_keeps_blanks_last() {
        assert_eq!(
            compare_prospect_custom_values("2", "10", "number", true),
            Ordering::Less
        );
        assert_eq!(
            compare_prospect_custom_values("$1,200", "$950", "currency", false),
            Ordering::Less
        );
        assert_eq!(
            compare_prospect_custom_values("2026-02-15", "2026-10-01", "date", true),
            Ordering::Less
        );
        assert_eq!(
            compare_prospect_custom_values("Yes", "No", "boolean", false),
            Ordering::Less
        );
        assert_eq!(
            compare_prospect_custom_values("", "10", "number", false),
            Ordering::Greater
        );
    }

    #[test]
    fn account_sync_snapshot_preserves_priority() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");

        {
            let conn = db.conn.lock().expect("lock database");
            conn.execute(
                "INSERT INTO accounts
                    (id, name, domain, priority, vault_id, created_at, updated_at, cloud_sync_version)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    "account-with-priority",
                    "Sample Exchange",
                    "exchange.example.org",
                    "Urgent",
                    "vault-1",
                    1_i64,
                    2_i64,
                    1_i64,
                ],
            )
            .expect("insert unsynced account");
        }

        let accounts = db
            .get_all_accounts_for_sync()
            .expect("load account sync snapshot");

        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].priority.as_deref(), Some("Urgent"));

        let account_by_domain = db
            .find_account_by_domain("exchange.example.org")
            .expect("find account by domain")
            .expect("account should exist");
        assert_eq!(account_by_domain.priority.as_deref(), Some("Urgent"));
    }

    #[test]
    fn snapshot_audit_can_redirty_only_missing_accounts() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");

        {
            let conn = db.conn.lock().expect("lock database");
            conn.execute_batch(
                "INSERT INTO accounts
                    (id, name, vault_id, created_at, updated_at, cloud_sync_version)
                 VALUES
                    ('present-account', 'Present', 'vault-1', 1, 10, 10),
                    ('missing-account', 'Missing', 'vault-1', 1, 20, 20);",
            )
            .expect("insert acknowledged accounts");
        }

        let changed = db
            .mark_accounts_unsynced(&["missing-account".to_string()])
            .expect("redirty missing account");
        assert_eq!(changed, 1);

        let pending = db
            .get_all_accounts_for_sync()
            .expect("load pending accounts");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "missing-account");
    }

    #[test]
    fn session_note_clear_survives_reopen_and_stale_cloud_replay() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");
        let (session_id, _) = db
            .create_session_with_cloud_id(
                Some("Clear note test".to_string()),
                None,
                Some("owner@example.com"),
                "vault-1",
            )
            .expect("create session");
        let (note_id, _) = db
            .save_note_with_cloud_id(
                Some(session_id.clone()),
                None,
                "Original notes".to_string(),
                None,
            )
            .expect("save original note");
        let original = db.get_session_note(&session_id).unwrap().unwrap();
        let original_state: Option<String> = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT crdt_state FROM session_notes WHERE id = ?1",
                params![note_id],
                |row| row.get(0),
            )
            .unwrap();
        let empty = r#"{"root":{"children":[{"children":[],"type":"paragraph"}],"type":"root"}}"#;
        db.save_note_with_cloud_id(
            Some(session_id.clone()),
            None,
            empty.to_string(),
            Some(note_id.clone()),
        )
        .expect("save intentional clear");
        let cleared = db.get_session_note(&session_id).unwrap().unwrap();
        assert_eq!(cleared.content, empty);
        assert!(cleared.updated_at > original.updated_at);

        db.upsert_session_note_from_cloud(
            &note_id,
            Some(&session_id),
            None,
            &original.content,
            original_state.as_deref(),
            original.created_at,
            original.updated_at,
            Some("stale-device"),
        )
        .expect("replay stale content");
        drop(db);
        let reopened = SessionDB::new(&db_path).expect("reopen database");
        let note = reopened.get_session_note(&session_id).unwrap().unwrap();
        assert_eq!(note.id, note_id);
        assert_eq!(note.content, empty);
    }

    #[test]
    fn session_note_empty_bootstrap_still_preserves_existing_content() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db = SessionDB::new(&temp_dir.path().join("workspace.db")).unwrap();
        let (session_id, _) = db
            .create_session_with_cloud_id(
                Some("Bootstrap note test".to_string()),
                None,
                Some("owner@example.com"),
                "vault-1",
            )
            .unwrap();
        let (note_id, _) = db
            .save_note_with_cloud_id(
                Some(session_id.clone()),
                None,
                "Original notes".to_string(),
                None,
            )
            .unwrap();
        let empty = r#"{"root":{"children":[{"children":[],"type":"paragraph"}],"type":"root"}}"#;
        for incoming_id in [None, Some("unknown-alias".to_string())] {
            let (saved_id, _) = db
                .save_note_with_cloud_id(
                    Some(session_id.clone()),
                    None,
                    empty.to_string(),
                    incoming_id,
                )
                .unwrap();
            assert_eq!(saved_id, note_id);
            assert_eq!(
                db.get_session_note(&session_id).unwrap().unwrap().content,
                "Original notes"
            );
        }
    }

    #[test]
    fn cloud_session_note_rekeys_alias_and_recovers_meaningful_content() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");
        let (session_id, _) = db
            .create_session_with_cloud_id(
                Some("Canonical note test".to_string()),
                None,
                Some("owner@example.com"),
                "vault-1",
            )
            .expect("create session");
        let empty_lexical =
            r#"{"root":{"children":[{"children":[],"type":"paragraph"}],"type":"root"}}"#;
        let (alias_id, _) = db
            .save_note_with_cloud_id(
                Some(session_id.clone()),
                None,
                empty_lexical.to_string(),
                None,
            )
            .expect("create local alias");
        let canonical_id = "canonical-note-id";

        let resolved_id = db
            .upsert_session_note_from_cloud(
                canonical_id,
                Some(&session_id),
                None,
                "Weakness is ops and admin",
                None,
                1,
                1,
                Some("web-device"),
            )
            .expect("apply canonical cloud note");

        assert_ne!(alias_id, canonical_id);
        assert_eq!(resolved_id, canonical_id);
        let note = db
            .get_session_note(&session_id)
            .expect("read note")
            .expect("note exists");
        assert_eq!(note.id, canonical_id);
        assert_eq!(note.content, "Weakness is ops and admin");

        let conn = db.conn.lock().expect("lock database");
        let row_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM session_notes WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .expect("count session notes");
        assert_eq!(row_count, 1);
    }

    #[test]
    fn account_custom_properties_batch_is_atomic_and_workspace_scoped() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");
        let first = db
            .create_account(
                "vault-1",
                "First".to_string(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .expect("create first account");
        let second = db
            .create_account(
                "vault-1",
                "Second".to_string(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .expect("create second account");
        let outside_workspace = db
            .create_account(
                "vault-2",
                "Outside".to_string(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .expect("create outside account");
        let allowed_vaults = HashSet::from(["vault-1".to_string()]);

        let updated = db
            .batch_update_account_custom_properties(
                &[
                    (
                        first.id.clone(),
                        r#"[{"key":"Region","value":"West"}]"#.to_string(),
                    ),
                    (
                        second.id.clone(),
                        r#"[{"key":"Region","value":"East"}]"#.to_string(),
                    ),
                ],
                &allowed_vaults,
            )
            .expect("batch update active workspace accounts");
        assert_eq!(updated.len(), 2);
        assert!(db
            .get_account(&first.id)
            .expect("read first account")
            .custom_properties
            .expect("first custom properties")
            .contains("West"));

        let rollback_result = db.batch_update_account_custom_properties(
            &[
                (first.id.clone(), "rollback-value".to_string()),
                (outside_workspace.id, "outside-value".to_string()),
            ],
            &allowed_vaults,
        );
        assert!(rollback_result.is_err());
        assert!(db
            .get_account(&first.id)
            .expect("read rolled-back first account")
            .custom_properties
            .expect("rolled-back custom properties")
            .contains("West"));
    }

    #[test]
    fn doc_chat_uses_generated_integer_ids() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");

        let thread_id = db
            .create_doc_chat_thread("New conversation".to_string(), "vault-1")
            .expect("create doc chat thread");
        let message_id = db
            .add_doc_chat_message(thread_id, "user".to_string(), "Hello".to_string())
            .expect("create doc chat message");

        assert!(thread_id > 0);
        assert!(message_id > 0);
        assert_eq!(
            db.get_doc_chat_thread(thread_id)
                .expect("read doc chat thread")
                .id,
            thread_id
        );
        assert_eq!(
            db.get_doc_chat_messages(thread_id)
                .expect("read doc chat messages")[0]
                .id,
            message_id
        );
    }

    #[test]
    fn global_search_previews_include_deep_content_matches() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db = SessionDB::new(&temp_dir.path().join("workspace.db")).unwrap();
        let body = format!(
            "{}Specific NEEDLE passage. {}",
            "Intro text. ".repeat(60),
            "More context. ".repeat(30)
        );
        let lexical = serde_json::json!({"root": {"children": [
            {"type": "paragraph", "children": [{"type": "text", "text": body}]}
        ]}})
        .to_string();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO accounts (id, name, vault_id, created_at, updated_at)
                    VALUES ('account', 'Company', 'vault', 1, 1);
                 INSERT INTO sessions (id, title, vault_id, created_at, updated_at)
                    VALUES ('session', 'Meeting', 'vault', 1, 1);
                 INSERT INTO doc_chat_threads (id, title, vault_id, created_at, updated_at)
                    VALUES (101, 'Research', 'vault', 1, 1);",
            )
            .unwrap();
            conn.execute("INSERT INTO talk_tracks (id, title, content, vault_id, created_at, updated_at) VALUES ('track', 'Pitch', ?1, 'vault', 1, 1)", params![lexical]).unwrap();
            conn.execute("INSERT INTO session_notes (id, session_id, title, content, created_at, updated_at) VALUES ('note', 'session', 'Notes', ?1, 1, 1)", params![lexical]).unwrap();
            conn.execute("INSERT INTO account_notes (id, account_id, title, content, created_at, updated_at) VALUES ('account-note', 'account', 'Notes', ?1, 1, 1)", params![lexical]).unwrap();
            conn.execute("INSERT INTO account_tasks (id, vault_id, account_id, title, details, created_at, updated_at) VALUES ('task', 'vault', 'account', 'Follow up', ?1, 1, 1)", params![body]).unwrap();
            conn.execute("INSERT INTO pinned_resources (id, session_id, resource_type, title, content, timestamp, updated_at) VALUES ('pin', 'session', 'note', 'Reference', ?1, 1, 1)", params![body]).unwrap();
            conn.execute("INSERT INTO transcriptions (id, session_id, speaker, content, timestamp) VALUES ('transcript', 'session', 'User', ?1, 1)", params![body]).unwrap();
            conn.execute("INSERT INTO doc_chat_messages (thread_id, role, content, timestamp) VALUES (101, 'user', ?1, 1)", params![body]).unwrap();
        }
        let results = db
            .global_search("needle", 20, &["vault".to_string()])
            .unwrap();
        for group in [
            &results.talk_tracks,
            &results.notes,
            &results.account_notes,
            &results.tasks,
            &results.pinned_resources,
            &results.transcripts,
            &results.research_threads,
        ] {
            assert_eq!(group.len(), 1);
            let preview = &group[0].content_preview;
            assert!(preview.contains("Specific NEEDLE passage."), "{preview}");
            assert!(preview.starts_with("..."));
            assert!(preview.ends_with("..."));
            assert!(preview.chars().count() < 180);
        }
        let title_match = db
            .global_search("Pitch", 20, &["vault".to_string()])
            .unwrap();
        assert!(title_match.talk_tracks[0]
            .content_preview
            .starts_with("Intro text."));
    }

    #[test]
    fn global_search_finds_live_people_per_linked_account() {
        let dir = tempfile::tempdir().unwrap();
        let db = SessionDB::new(&dir.path().join("people.db")).unwrap();
        db.conn.lock().unwrap().execute_batch(
            r#"INSERT INTO accounts (id, name, vault_id, created_at, updated_at) VALUES
                 ('acme', 'Acme', 'v', 1, 1), ('beta', 'Beta', 'v', 1, 1),
                 ('outside', 'Outside', 'other', 1, 1);
               INSERT INTO people (id, vault_id, canonical_email, name, title, person_identity, created_at, updated_at, deleted) VALUES
                 ('p', 'v', 'taylor@example.com', 'Taylor Reed', 'Engineer', '{"emails":[{"email":"alternate@example.com"}]}', 1, 2, 0),
                 ('removed', 'v', 'deleted@example.com', 'Taylor Removed', NULL, NULL, 1, 1, 1),
                 ('unlinked', 'v', 'unlinked@example.com', 'Taylor Unlinked', NULL, NULL, 1, 1, 0),
                 ('other-p', 'other', 'taylor@outside.com', 'Taylor Outside', NULL, NULL, 1, 1, 0);
               INSERT INTO account_people (id, vault_id, account_id, person_id, override_role, created_at, updated_at, deleted) VALUES
                 ('a-p', 'v', 'acme', 'p', 'Champion', 1, 3, 0),
                 ('b-p', 'v', 'beta', 'p', NULL, 1, 1, 0),
                 ('a-del', 'v', 'acme', 'removed', NULL, 1, 1, 0),
                 ('a-unlinked', 'v', 'acme', 'unlinked', NULL, 1, 1, 1),
                 ('outside-p', 'other', 'outside', 'other-p', NULL, 1, 1, 0);"#,
        ).unwrap();

        let vaults = ["v".to_string()];
        for query in ["TAYLOR REED", "taylor@", "alternate@"] {
            let results = db.global_search(query, 20, &vaults).unwrap();
            assert_eq!(results.total_count, 2);
            let people = results.account_people;
            assert_eq!(people[0].result_type, "account_person");
            assert_eq!(people[0].title, "Taylor Reed");
            assert_eq!(people[0].subtitle, "Acme");
            assert_eq!(people[0].account_id.as_deref(), Some("acme"));
            assert_eq!(people[1].account_id.as_deref(), Some("beta"));
            if query == "alternate@" {
                assert!(people[0].content_preview.contains("alternate@example.com"));
            }
        }
        assert_eq!(
            db.global_search("Taylor", 20, &vaults)
                .unwrap()
                .account_people
                .len(),
            2
        );
        assert_eq!(
            db.global_search("Taylor", 1, &vaults)
                .unwrap()
                .account_people
                .len(),
            1
        );
        assert_eq!(
            db.global_search("champion", 20, &vaults)
                .unwrap()
                .account_people[0]
                .id,
            "a-p"
        );
    }

    #[test]
    fn global_search_snippet_handles_edges_and_unicode() {
        assert_eq!(
            SessionDB::build_search_snippet("Needle at start", "needle"),
            "Needle at start"
        );
        assert_eq!(
            SessionDB::build_search_snippet("Short body", "title only"),
            "Short body"
        );
        assert_eq!(
            SessionDB::build_search_snippet("Short body", ""),
            "Short body"
        );
        let content = format!("{} final C++ match", "İ🚀界 ".repeat(100));
        let preview = SessionDB::build_search_snippet(&content, "c++");
        assert!(preview.starts_with("..."));
        assert!(preview.ends_with("final C++ match"));
        assert!(preview.chars().count() < 80);
    }

    #[test]
    fn global_search_excludes_every_result_type_from_other_workspaces() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");

        {
            let conn = db.conn.lock().expect("lock database");
            conn.execute_batch(
                "INSERT INTO accounts (id, name, vault_id, created_at, updated_at) VALUES
                    ('account-in', 'Scope needle account in', 'vault-in', 1, 1),
                    ('account-out', 'Scope needle account out', 'vault-out', 1, 1);
                 INSERT INTO sessions (id, title, account_id, vault_id, created_at, updated_at) VALUES
                    ('session-in', 'Scope needle session in', 'account-in', 'vault-in', 1, 1),
                    ('session-out', 'Scope needle session out', 'account-out', 'vault-out', 1, 1);
                 INSERT INTO transcriptions (id, session_id, speaker, content, timestamp) VALUES
                    ('transcript-in', 'session-in', 'User', 'scope needle transcript in', 1),
                    ('transcript-out', 'session-out', 'User', 'scope needle transcript out', 1);
                 INSERT INTO session_notes (id, session_id, title, content, created_at, updated_at) VALUES
                    ('note-in', 'session-in', 'Scope needle note in', '', 1, 1),
                    ('note-out', 'session-out', 'Scope needle note out', '', 1, 1);
                 INSERT INTO account_notes (id, account_id, title, content, created_at, updated_at) VALUES
                    ('account-note-in', 'account-in', 'Scope needle account note in', '', 1, 1),
                    ('account-note-out', 'account-out', 'Scope needle account note out', '', 1, 1);
                 INSERT INTO account_tasks (id, vault_id, account_id, title, created_at, updated_at) VALUES
                    ('task-in', 'vault-in', 'account-in', 'Scope needle task in', 1, 1),
                    ('task-out', 'vault-out', 'account-out', 'Scope needle task out', 1, 1);
                 INSERT INTO pinned_resources
                    (id, session_id, resource_type, title, content, timestamp, updated_at) VALUES
                    ('pin-in', 'session-in', 'note', 'Scope needle pin in', '', 1, 1),
                    ('pin-out', 'session-out', 'note', 'Scope needle pin out', '', 1, 1);
                 INSERT INTO talk_tracks (id, title, vault_id, created_at, updated_at) VALUES
                    ('track-in', 'Scope needle track in', 'vault-in', 1, 1),
                    ('track-out', 'Scope needle track out', 'vault-out', 1, 1);
                 INSERT INTO doc_chat_threads (id, vault_id, title, created_at, updated_at) VALUES
                    (101, 'vault-in', 'Scope needle research in', 1, 1),
                    (102, 'vault-out', 'Scope needle research out', 1, 1),
                    (103, NULL, 'Scope needle legacy research', 1, 1);",
            )
            .expect("seed cross-workspace search data");
        }

        let results = db
            .global_search("scope needle", 20, &["vault-in".to_string()])
            .expect("search active workspace");

        assert_eq!(results.sessions[0].id, "session-in");
        assert_eq!(results.accounts[0].id, "account-in");
        assert_eq!(results.transcripts[0].id, "transcript-in");
        assert_eq!(results.notes[0].id, "note-in");
        assert_eq!(results.account_notes[0].id, "account-note-in");
        assert_eq!(results.tasks[0].id, "task-in");
        assert_eq!(results.pinned_resources[0].id, "pin-in");
        assert_eq!(results.talk_tracks[0].id, "track-in");
        assert_eq!(results.research_threads[0].id, "101");
        assert_eq!(results.total_count, 9);

        let no_workspace = db
            .global_search("scope needle", 20, &[])
            .expect("search without active workspace");
        assert_eq!(no_workspace.total_count, 0);
    }

    #[test]
    fn text_doc_chat_schema_is_migrated_without_losing_numeric_rows() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let broken_schema = include_str!("../../shared/sql/sqlite_schema_v2.sql")
            .replace(
                "CREATE TABLE IF NOT EXISTS doc_chat_threads (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,",
                "CREATE TABLE IF NOT EXISTS doc_chat_threads (\n    id TEXT PRIMARY KEY NOT NULL,",
            )
            .replace(
                "CREATE TABLE IF NOT EXISTS doc_chat_messages (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    thread_id INTEGER NOT NULL,",
                "CREATE TABLE IF NOT EXISTS doc_chat_messages (\n    id TEXT PRIMARY KEY NOT NULL,\n    thread_id TEXT NOT NULL,",
            );

        {
            let conn = Connection::open(&db_path).expect("open broken database");
            conn.execute_batch(&broken_schema)
                .expect("initialize broken doc chat schema");
            conn.execute(
                "INSERT INTO sync_meta (entity, last_sync_at, cursor)
                 VALUES ('__schema_version_v2__', 1, NULL)",
                [],
            )
            .expect("mark UUID schema");
            conn.execute(
                "INSERT INTO doc_chat_threads (id, title, created_at, updated_at)
                 VALUES ('41', 'Existing thread', 1, 1)",
                [],
            )
            .expect("insert existing thread");
            conn.execute(
                "INSERT INTO doc_chat_messages
                    (id, thread_id, role, content, timestamp)
                 VALUES ('42', '41', 'user', 'Existing message', 1)",
                [],
            )
            .expect("insert existing message");
        }

        let db = SessionDB::new(&db_path).expect("migrate broken database");
        assert_eq!(
            db.get_doc_chat_thread(41)
                .expect("read migrated thread")
                .title,
            "Existing thread"
        );
        assert_eq!(
            db.get_doc_chat_messages(41)
                .expect("read migrated messages")[0]
                .content,
            "Existing message"
        );
        assert_eq!(
            db.create_doc_chat_thread("Next thread".to_string(), "vault-1")
                .expect("create thread after migration"),
            42
        );

        let conn = db.conn.lock().expect("lock migrated database");
        let declared_type: String = conn
            .query_row(
                "SELECT type FROM pragma_table_info('doc_chat_threads') WHERE name = 'id'",
                [],
                |row| row.get(0),
            )
            .expect("read migrated id type");
        assert_eq!(declared_type, "INTEGER");
    }

    #[test]
    fn prospect_page_supports_independent_tracking_and_legacy_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let db = SessionDB::new(&dir.path().join("prospects.db")).unwrap();
        for (name, props) in [
            (
                "Expansion",
                r#"{"Lifecycle":"Account","Prospect tracking":"true"}"#,
            ),
            ("Legacy", r#"[{"key":"Lifecycle","value":"Prospect"}]"#),
            (
                "Stopped",
                r#"{"Lifecycle":"Prospect","Prospect tracking":"false"}"#,
            ),
            ("Regular", "{}"),
        ] {
            let saved = db
                .create_account(
                    "vault",
                    name.into(),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(props.into()),
                )
                .unwrap();
            assert_eq!(saved.custom_properties.as_deref(), Some(props));
        }
        let page = db
            .get_prospects_page(
                &["vault".into()],
                None,
                &[],
                &[],
                &[],
                &[],
                0.0,
                false,
                Some("name"),
                None,
                None,
                Some("asc"),
                100,
                0,
            )
            .unwrap();
        let names: Vec<_> = page
            .prospects
            .iter()
            .map(|row| row.account.name.as_str())
            .collect();
        assert_eq!(names, ["Expansion", "Legacy"]);
    }

    #[test]
    fn domain_account_creation_matches_calendar_identity() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");

        let account = db
            .create_account(
                "vault-1",
                "Example".to_string(),
                Some("https://www.Example.com/path".to_string()),
                None,
                None,
                None,
                None,
                None,
            )
            .expect("create domain account");

        assert_eq!(
            account.id,
            ida_sync::stable_domain_account_id("vault-1", "example.com")
                .expect("stable account id")
        );
    }

    #[test]
    fn recent_realtime_writes_are_redirtied_once_for_http_recovery() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("initialize database");
        let conn = db.conn.lock().expect("lock database");
        let now = 2_000_000_000_i64;
        let recent = now - 60;
        let old = now - (31 * 24 * 60 * 60);

        conn.execute(
            "DELETE FROM sync_meta WHERE entity = '__realtime_delivery_recovery_v1__'",
            [],
        )
        .expect("clear recovery marker");
        conn.execute(
            "INSERT INTO sessions
                (id, vault_id, created_at, updated_at, cloud_sync_version)
             VALUES ('recent-session', 'vault-1', ?1, ?1, ?1),
                    ('old-session', 'vault-1', ?2, ?2, ?2)",
            params![recent, old],
        )
        .expect("insert sessions");
        conn.execute(
            "INSERT INTO session_notes
                (id, session_id, content, created_at, updated_at, cloud_sync_version)
             VALUES ('recent-note', 'recent-session', 'note', ?1, ?1, ?1)",
            params![recent],
        )
        .expect("insert note");

        SessionDB::recover_recent_unacknowledged_realtime_writes(&conn, now).expect("run recovery");

        let recent_session_version: i64 = conn
            .query_row(
                "SELECT cloud_sync_version FROM sessions WHERE id = 'recent-session'",
                [],
                |row| row.get(0),
            )
            .expect("read recent session");
        let recent_note_version: i64 = conn
            .query_row(
                "SELECT cloud_sync_version FROM session_notes WHERE id = 'recent-note'",
                [],
                |row| row.get(0),
            )
            .expect("read recent note");
        let old_session_version: i64 = conn
            .query_row(
                "SELECT cloud_sync_version FROM sessions WHERE id = 'old-session'",
                [],
                |row| row.get(0),
            )
            .expect("read old session");

        assert_eq!(recent_session_version, 0);
        assert_eq!(recent_note_version, 0);
        assert_eq!(old_session_version, old);

        conn.execute(
            "UPDATE sessions SET cloud_sync_version = updated_at WHERE id = 'recent-session'",
            [],
        )
        .expect("restore synced marker");
        SessionDB::recover_recent_unacknowledged_realtime_writes(&conn, now + 1)
            .expect("rerun recovery");
        let rerun_version: i64 = conn
            .query_row(
                "SELECT cloud_sync_version FROM sessions WHERE id = 'recent-session'",
                [],
                |row| row.get(0),
            )
            .expect("read rerun session");
        assert_eq!(rerun_version, recent);
    }

    #[test]
    fn existing_account_tasks_gain_vault_id_before_indexes_are_created() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let legacy_schema = include_str!("../../shared/sql/sqlite_schema_v2.sql")
            .replace(
                "    id TEXT PRIMARY KEY NOT NULL,\n    vault_id TEXT,\n    account_id TEXT,\n    title TEXT NOT NULL,",
                "    id TEXT PRIMARY KEY NOT NULL,\n    account_id TEXT,\n    title TEXT NOT NULL,",
            )
            .replace(
                "CREATE INDEX IF NOT EXISTS idx_account_tasks_vault_id ON account_tasks(vault_id);\n",
                "",
            );

        {
            let conn = Connection::open(&db_path).expect("open legacy database");
            conn.execute_batch(&legacy_schema)
                .expect("initialize previous schema");
            conn.execute(
                "INSERT INTO sync_meta (entity, last_sync_at, cursor)
                 VALUES ('__schema_version_v2__', 1, NULL)",
                [],
            )
            .expect("mark UUID schema");
            conn.execute(
                "INSERT INTO accounts
                    (id, name, vault_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params!["account-1", "Test account", "vault-1", 1_i64],
            )
            .expect("insert legacy account");
            conn.execute(
                "INSERT INTO account_tasks
                    (id, account_id, title, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params!["task-1", "account-1", "Existing task", 1_i64],
            )
            .expect("insert legacy task");
        }

        let db = SessionDB::new(&db_path).expect("migrate existing database");
        let conn = db.conn.lock().expect("lock migrated database");
        let task: (String, Option<String>) = conn
            .query_row(
                "SELECT title, vault_id FROM account_tasks WHERE id = 'task-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("read migrated task");

        assert_eq!(task.0, "Existing task");
        assert_eq!(task.1.as_deref(), Some("vault-1"));
        let index_exists: bool = conn
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM sqlite_master
                    WHERE type = 'index' AND name = 'idx_account_tasks_vault_id'
                )",
                [],
                |row| row.get(0),
            )
            .expect("check vault index");
        assert!(index_exists);
        drop(conn);

        db.upsert_account_task_from_cloud(
            "task-2",
            "vault-2",
            "",
            "Other workspace task",
            None,
            None,
            "todo",
            false,
            &[],
            None,
            Some("test"),
            2,
            2,
        )
        .expect("upsert accountless task with explicit vault");

        let vault_one_tasks = db
            .get_tasks_page(
                &["vault-1".to_string()],
                None,
                None,
                None,
                None,
                &[],
                100,
                0,
            )
            .expect("query first vault tasks");
        assert_eq!(vault_one_tasks.total_count, 1);
        assert_eq!(vault_one_tasks.tasks[0].id, "task-1");

        let vault_two_tasks = db
            .get_tasks_page(
                &["vault-2".to_string()],
                None,
                None,
                None,
                None,
                &[],
                100,
                0,
            )
            .expect("query second vault tasks");
        assert_eq!(vault_two_tasks.total_count, 1);
        assert_eq!(vault_two_tasks.tasks[0].id, "task-2");
    }

    #[test]
    fn purging_admin_snapshot_preserves_actor_workspace_rows() {
        let temp_dir = tempfile::tempdir().expect("create temp directory");
        let db_path = temp_dir.path().join("workspace.db");
        let db = SessionDB::new(&db_path).expect("create database");

        {
            let conn = db.conn.lock().expect("lock database");
            for (account_id, vault_id) in [
                ("actor-account", "actor-vault"),
                ("admin-account", "customer-vault"),
            ] {
                conn.execute(
                    "INSERT INTO accounts (id, name, vault_id, created_at, updated_at)
                     VALUES (?1, ?1, ?2, 1, 1)",
                    params![account_id, vault_id],
                )
                .expect("insert account");
            }
            for (session_id, account_id, vault_id) in [
                ("actor-session", "actor-account", "actor-vault"),
                ("admin-session", "admin-account", "customer-vault"),
            ] {
                conn.execute(
                    "INSERT INTO sessions
                        (id, account_id, vault_id, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 1, 1)",
                    params![session_id, account_id, vault_id],
                )
                .expect("insert session");
            }
            conn.execute(
                "INSERT INTO session_notes
                    (id, session_id, content, created_at, updated_at)
                 VALUES ('admin-note', 'admin-session', 'customer data', 1, 1)",
                [],
            )
            .expect("insert admin note");
            conn.execute(
                "INSERT INTO account_tasks
                    (id, vault_id, account_id, title, created_at, updated_at)
                 VALUES ('admin-task', 'customer-vault', NULL, 'Customer task', 1, 1)",
                [],
            )
            .expect("insert accountless admin task");
        }

        db.purge_admin_workspace_snapshot("customer-vault")
            .expect("purge admin snapshot");

        let conn = db.conn.lock().expect("lock database");
        let actor_accounts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM accounts WHERE vault_id = 'actor-vault'",
                [],
                |row| row.get(0),
            )
            .expect("count actor accounts");
        let customer_rows: i64 = conn
            .query_row(
                "SELECT
                    (SELECT COUNT(*) FROM accounts WHERE vault_id = 'customer-vault') +
                    (SELECT COUNT(*) FROM sessions WHERE vault_id = 'customer-vault') +
                    (SELECT COUNT(*) FROM account_tasks WHERE vault_id = 'customer-vault') +
                    (SELECT COUNT(*) FROM session_notes WHERE id = 'admin-note')",
                [],
                |row| row.get(0),
            )
            .expect("count customer rows");

        assert_eq!(actor_accounts, 1, "actor data must survive admin cleanup");
        assert_eq!(customer_rows, 0, "admin snapshot must be fully removed");
    }
}
