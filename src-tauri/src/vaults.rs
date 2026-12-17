use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::vectordb::VectorDB;

/// Vault metadata stored in vault.json
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultMetadata {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub creator_domain: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Optional organization ID for cloud sync (personal vaults can sync without an org)
    #[serde(default)]
    pub org_id: Option<String>,
    /// Whether this vault syncs to cloud (opt-in for personal vaults, always true for org vaults)
    #[serde(default)]
    pub sync_enabled: bool,
    /// Vault-scoped fiscal year settings
    #[serde(default)]
    pub fiscal_year_config: FiscalYearConfig,
    /// Vault-scoped account stage configuration
    #[serde(default = "default_account_stages")]
    pub account_stages: Vec<StageConfig>,
    /// Vault-scoped shared calendar classification rules
    #[serde(default)]
    pub calendar_domain_rules: CalendarDomainRules,
    /// Vault-scoped account handoff defaults
    #[serde(default)]
    pub account_handoff_config: AccountHandoffConfig,
    /// Vault-scoped MCP server definitions (tokens are persisted separately)
    #[serde(default)]
    pub mcp_servers: HashMap<String, McpServerConfig>,
    #[serde(default)]
    pub settings: VaultSettings,
}

fn default_true() -> bool {
    true
}

/// Vault-specific settings
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultSettings {
    #[serde(default)]
    pub embedding_model: String,
    #[serde(default)]
    pub chunking_strategy: String,
    #[serde(default)]
    pub max_chunk_size: usize,
}

impl Default for VaultSettings {
    fn default() -> Self {
        Self {
            embedding_model: "text-embedding-3-small".to_string(),
            chunking_strategy: "semantic".to_string(),
            max_chunk_size: 1500,
        }
    }
}

/// Vault with computed statistics
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Vault {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub creator_domain: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    pub path: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// Optional organization ID for cloud sync
    #[serde(default)]
    pub org_id: Option<String>,
    /// Whether this vault syncs to cloud
    #[serde(default)]
    pub sync_enabled: bool,
    pub stats: VaultStats,
}

/// Statistics about a vault
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct VaultStats {
    pub source_count: i64,
    pub chunk_count: i64,
    pub total_size_bytes: u64,
}

/// Configuration for which vaults are active in the workspace
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConfig {
    pub active_vaults: Vec<ActiveVault>,
    /// Sync settings - persisted across app restarts
    #[serde(default)]
    pub sync_settings: SyncSettings,
    /// Analytics fiscal year settings persisted at workspace scope
    #[serde(default)]
    pub fiscal_year_config: FiscalYearConfig,
    /// Personal home page density preference
    #[serde(default = "default_home_coming_up_limit")]
    pub home_coming_up_limit: u16,
    /// User-provided MCP server definitions available to the agent
    #[serde(default)]
    pub mcp_servers: HashMap<String, McpServerConfig>,
    /// Workspace-specific account stages for pipeline and account stage pickers
    #[serde(
        default = "default_account_stages",
        deserialize_with = "deserialize_account_stages"
    )]
    pub account_stages: Vec<StageConfig>,
    /// Shared workspace calendar classification rules
    #[serde(default)]
    pub calendar_domain_rules: CalendarDomainRules,
    /// Workspace settings for account handoff export behavior and prompts
    #[serde(default)]
    pub account_handoff_config: AccountHandoffConfig,
    /// Personal workspace settings for calendar analytics filters
    #[serde(default = "default_calendar_metrics_config")]
    pub calendar_metrics_config: CalendarPreferenceConfig,
    /// Personal workspace settings for calendar lookahead filters
    #[serde(default = "default_calendar_lookahead_config")]
    pub calendar_lookahead_config: CalendarPreferenceConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalendarPreferenceConfig {
    #[serde(default = "default_calendar_include_internal")]
    pub include_internal_meetings: bool,
    #[serde(default = "default_calendar_include_partner")]
    pub include_partner_meetings: bool,
    #[serde(default = "default_calendar_include_external")]
    pub include_external_meetings: bool,
    #[serde(default)]
    pub include_unaccepted_internal_meetings: bool,
    #[serde(default)]
    pub include_unaccepted_partner_meetings: bool,
    #[serde(default)]
    pub include_unaccepted_external_meetings: bool,
}

fn default_calendar_include_internal() -> bool {
    true
}

fn default_home_coming_up_limit() -> u16 {
    5
}

fn default_calendar_include_external() -> bool {
    true
}

fn default_calendar_include_partner() -> bool {
    true
}

fn default_lookahead_include_internal() -> bool {
    false
}

fn default_lookahead_include_external() -> bool {
    true
}

fn default_calendar_metrics_config() -> CalendarPreferenceConfig {
    CalendarPreferenceConfig::metrics_default()
}

fn default_calendar_lookahead_config() -> CalendarPreferenceConfig {
    CalendarPreferenceConfig::lookahead_default()
}

impl CalendarPreferenceConfig {
    pub fn metrics_default() -> Self {
        Self {
            include_internal_meetings: default_calendar_include_internal(),
            include_partner_meetings: default_calendar_include_partner(),
            include_external_meetings: default_calendar_include_external(),
            include_unaccepted_internal_meetings: false,
            include_unaccepted_partner_meetings: false,
            include_unaccepted_external_meetings: false,
        }
    }

    pub fn lookahead_default() -> Self {
        Self {
            include_internal_meetings: default_lookahead_include_internal(),
            include_partner_meetings: default_calendar_include_partner(),
            include_external_meetings: default_lookahead_include_external(),
            include_unaccepted_internal_meetings: false,
            include_unaccepted_partner_meetings: true,
            include_unaccepted_external_meetings: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountHandoffConfig {
    #[serde(default = "default_handoff_include_ai_summary")]
    pub include_ai_summary: bool,
    #[serde(default = "default_handoff_max_recent_sessions")]
    pub max_recent_sessions: u16,
    #[serde(default = "default_handoff_max_session_notes")]
    pub max_session_notes: u16,
    #[serde(default = "default_handoff_max_pinned_resources")]
    pub max_pinned_resources: u16,
    #[serde(default = "default_handoff_max_comments")]
    pub max_comments: u16,
    #[serde(default)]
    pub summary_prompt_addendum: String,
    #[serde(default = "default_handoff_markdown_template")]
    pub markdown_template: String,
}

fn default_handoff_include_ai_summary() -> bool {
    true
}

fn default_handoff_max_recent_sessions() -> u16 {
    12
}

fn default_handoff_max_session_notes() -> u16 {
    10
}

fn default_handoff_max_pinned_resources() -> u16 {
    25
}

fn default_handoff_max_comments() -> u16 {
    25
}

fn default_handoff_markdown_template() -> String {
    r#"# Account Handoff: {{account_name}}

Generated: {{generated_at}}

## Account Snapshot
{{account_snapshot}}

## AI Executive Summary
{{ai_summary}}

## Suggested Next Steps
{{suggested_next_steps}}

## Recent Sessions
{{recent_sessions}}

## Account Notes
{{account_notes}}

## Session Note Highlights
{{session_note_highlights}}

## Pinned Resources
{{pinned_resources}}

## Team Comments
{{team_comments}}
"#
    .to_string()
}

/// Rich stage configuration with name, color key, and icon key
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StageConfig {
    pub name: String,
    #[serde(default = "default_stage_color")]
    pub color: String,
    #[serde(default = "default_stage_icon")]
    pub icon: String,
}

fn default_stage_color() -> String {
    "gray".to_string()
}

fn default_stage_icon() -> String {
    "circle".to_string()
}

/// Known default stages with their canonical colors/icons
pub fn default_config_for_stage_name(name: &str) -> StageConfig {
    match name.to_ascii_lowercase().as_str() {
        "discovery" => StageConfig {
            name: name.to_string(),
            color: "blue".to_string(),
            icon: "search".to_string(),
        },
        "demo" => StageConfig {
            name: name.to_string(),
            color: "purple".to_string(),
            icon: "play".to_string(),
        },
        "poc" => StageConfig {
            name: name.to_string(),
            color: "yellow".to_string(),
            icon: "beaker".to_string(),
        },
        "negotiation" => StageConfig {
            name: name.to_string(),
            color: "orange".to_string(),
            icon: "handshake".to_string(),
        },
        "stalled" => StageConfig {
            name: name.to_string(),
            color: "gray".to_string(),
            icon: "pause".to_string(),
        },
        "closed won" => StageConfig {
            name: name.to_string(),
            color: "green".to_string(),
            icon: "checkCircle".to_string(),
        },
        "closed lost" => StageConfig {
            name: name.to_string(),
            color: "red".to_string(),
            icon: "xCircle".to_string(),
        },
        "disqualified" => StageConfig {
            name: name.to_string(),
            color: "deep-orange".to_string(),
            icon: "disqualified".to_string(),
        },
        _ => StageConfig {
            name: name.to_string(),
            color: "gray".to_string(),
            icon: "circle".to_string(),
        },
    }
}

fn default_account_stages() -> Vec<StageConfig> {
    vec![
        default_config_for_stage_name("Discovery"),
        default_config_for_stage_name("Demo"),
        default_config_for_stage_name("POC"),
        default_config_for_stage_name("Negotiation"),
        default_config_for_stage_name("Stalled"),
        default_config_for_stage_name("Closed Won"),
        default_config_for_stage_name("Closed Lost"),
        default_config_for_stage_name("Disqualified"),
    ]
}

/// Deserialize account_stages supporting both legacy `["Discovery", ...]` and rich `[{name, color, icon}, ...]`
fn deserialize_account_stages<'de, D>(deserializer: D) -> Result<Vec<StageConfig>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de;

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StageItem {
        Plain(String),
        Rich(StageConfig),
    }

    let items: Vec<StageItem> = Vec::deserialize(deserializer).map_err(de::Error::custom)?;
    let configs: Vec<StageConfig> = items
        .into_iter()
        .map(|item| match item {
            StageItem::Plain(name) => default_config_for_stage_name(&name),
            StageItem::Rich(config) => config,
        })
        .collect();

    Ok(normalize_stage_configs(configs))
}

fn normalize_stage_configs(stages: Vec<StageConfig>) -> Vec<StageConfig> {
    let mut normalized = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for stage in stages {
        let trimmed = stage.name.trim();
        if trimmed.is_empty() {
            continue;
        }

        let bounded: String = trimmed.chars().take(64).collect();
        let dedupe_key = bounded.to_ascii_lowercase();
        if !seen.insert(dedupe_key) {
            continue;
        }

        let color = if stage.color.trim().is_empty() {
            "gray".to_string()
        } else {
            stage.color
        };
        let icon = if stage.icon.trim().is_empty() {
            "circle".to_string()
        } else {
            stage.icon
        };

        normalized.push(StageConfig {
            name: bounded,
            color,
            icon,
        });
    }

    if normalized.is_empty() {
        default_account_stages()
    } else {
        normalized
    }
}

/// MCP server connection settings persisted at workspace scope
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub url: String,
    #[serde(default)]
    pub bearer_token: Option<String>,
    #[serde(default)]
    pub token_server_url: Option<String>,
    #[serde(default)]
    pub api_token: Option<String>,
}

pub use ida_shared::types::{CalendarDomainRules, FiscalYearConfig};

impl Default for WorkspaceConfig {
    fn default() -> Self {
        Self {
            active_vaults: Vec::new(),
            sync_settings: SyncSettings::default(),
            fiscal_year_config: FiscalYearConfig {
                enabled: false,
                start_month: default_fiscal_start_month(),
                start_day: default_fiscal_start_day(),
            },
            home_coming_up_limit: default_home_coming_up_limit(),
            mcp_servers: HashMap::new(),
            account_stages: default_account_stages(),
            calendar_domain_rules: CalendarDomainRules::default(),
            account_handoff_config: AccountHandoffConfig::default(),
            calendar_metrics_config: CalendarPreferenceConfig::metrics_default(),
            calendar_lookahead_config: CalendarPreferenceConfig::lookahead_default(),
        }
    }
}

impl Default for AccountHandoffConfig {
    fn default() -> Self {
        Self {
            include_ai_summary: default_handoff_include_ai_summary(),
            max_recent_sessions: default_handoff_max_recent_sessions(),
            max_session_notes: default_handoff_max_session_notes(),
            max_pinned_resources: default_handoff_max_pinned_resources(),
            max_comments: default_handoff_max_comments(),
            summary_prompt_addendum: String::new(),
            markdown_template: default_handoff_markdown_template(),
        }
    }
}

fn default_fiscal_start_month() -> u8 {
    2
}

fn default_fiscal_start_day() -> u8 {
    1
}

fn default_calendar_sync_enabled() -> bool {
    crate::db_config::default_calendar_sync_enabled()
}

/// Persisted sync settings
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncSettings {
    /// Last successful sync timestamp (Unix seconds)
    #[serde(default)]
    pub last_synced_at: i64,
    /// Whether background sync is enabled
    #[serde(default = "default_true")]
    pub background_sync_enabled: bool,
    /// Whether calendar event sync is enabled for this workspace/profile
    #[serde(default = "default_calendar_sync_enabled")]
    pub calendar_sync_enabled: bool,
    /// Tracks whether the user has explicitly changed calendar sync.
    /// Legacy profiles won't have this field, allowing build-specific default migration.
    #[serde(default)]
    pub calendar_sync_explicitly_set: bool,
    /// Whether full vault content hydration (chunks/embeddings) runs locally
    #[serde(default)]
    pub vault_content_sync_enabled: bool,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            last_synced_at: 0,
            background_sync_enabled: true,
            calendar_sync_enabled: default_calendar_sync_enabled(),
            calendar_sync_explicitly_set: false,
            vault_content_sync_enabled: false,
        }
    }
}

/// An active vault in the workspace
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveVault {
    pub vault_id: String,
    #[serde(default = "default_true")]
    pub enabled_for_chat: bool,
    #[serde(default = "default_true")]
    pub enabled_for_recommendations: bool,
    #[serde(default = "default_priority")]
    pub priority: u32,
}

fn default_priority() -> u32 {
    1
}

fn normalize_active_vaults_single(active_vaults: Vec<ActiveVault>) -> Vec<ActiveVault> {
    if active_vaults.is_empty() {
        return Vec::new();
    }

    let selected = active_vaults
        .into_iter()
        .min_by_key(|v| v.priority)
        .map(|mut v| {
            v.priority = 1;
            v
        });

    selected.into_iter().collect()
}

fn normalize_domain(domain: &str) -> Option<String> {
    let trimmed = domain.trim();
    if trimmed.is_empty() {
        return None;
    }

    let without_protocol = trimmed
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let host = without_protocol
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn default_logo_url_from_domain(domain: Option<&str>) -> Option<String> {
    if std::env::var("ENABLE_REMOTE_FAVICONS").as_deref() != Ok("true") {
        return None;
    }
    let normalized = domain.and_then(normalize_domain)?;
    Some(format!(
        "https://www.google.com/s2/favicons?domain={}&sz=128",
        urlencoding::encode(&normalized)
    ))
}

/// A user-defined keyword trigger for instant FTS recommendations
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeywordTrigger {
    pub id: String,
    /// Keywords that trigger this rule (e.g., ["google calendar", "gcal"])
    pub keywords: Vec<String>,
    /// FTS query to run when triggered (e.g., "google calendar oauth sync")
    pub fts_query: String,
    /// Whether this trigger is enabled
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Updates to apply to a vault
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct VaultUpdate {
    pub name: Option<String>,
    pub description: Option<String>,
    /// Set to domain string to persist workspace creator domain logo fallback
    pub creator_domain: Option<String>,
    /// Set to URL to use a custom workspace logo, empty string or None to clear
    pub logo_url: Option<String>,
    /// Set to Some(org_id) to associate with an org, Some("") or None to clear
    pub org_id: Option<String>,
    /// Enable/disable cloud sync for this vault
    pub sync_enabled: Option<bool>,
}

/// Registry entry for a vault (stored in central registry)
#[derive(Debug, Clone)]
struct VaultRegistryEntry {
    id: String,
    name: String,
    path: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SoftDeleteManifest {
    vault_id: String,
    vault_name: String,
    deleted_at: i64,
    purge_after: i64,
    retention_days: i64,
    original_path: String,
}

/// Manages all vaults in the application
pub struct VaultManager {
    app_data_dir: PathBuf,
    registry_conn: Arc<Mutex<Connection>>,
    vault_dbs: Arc<Mutex<HashMap<String, Arc<Mutex<VectorDB>>>>>,
}

impl VaultManager {
    /// Initialize the vault manager
    pub fn new(app_data_dir: &Path) -> Result<Self> {
        debug!(path = %app_data_dir.display(), "Initializing vault manager");

        // Ensure vaults directory exists (uses dev/prod specific directory)
        let vaults_dir = crate::db_config::get_vaults_dir(app_data_dir);
        std::fs::create_dir_all(&vaults_dir).context("Failed to create vaults directory")?;

        // Phase 2 of local DB consolidation: store vault registry tables in the
        // main sessions DB file (namespaced as registry_* tables).
        let registry_path = crate::db_config::get_session_db_path(app_data_dir);
        let legacy_registry_path = crate::db_config::get_vault_registry_path(app_data_dir);
        let registry_conn =
            Connection::open(&registry_path).context("Failed to open vault registry database")?;

        registry_conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;",
        )?;

        let manager = Self {
            app_data_dir: app_data_dir.to_path_buf(),
            registry_conn: Arc::new(Mutex::new(registry_conn)),
            vault_dbs: Arc::new(Mutex::new(HashMap::new())),
        };

        manager.initialize_registry_schema()?;
        manager.run_migration()?;
        manager.import_legacy_registry_if_needed(&legacy_registry_path)?;
        manager.backfill_default_logo_urls()?;

        Ok(manager)
    }

    /// Backfill persisted default logo URLs for existing vaults that already have creator domains.
    fn backfill_default_logo_urls(&self) -> Result<()> {
        let entries: Vec<(String, String)>;
        {
            let conn = self.registry_conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT id, path FROM registry_vaults")?;
            let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let rows = mapped.collect::<Result<Vec<_>, _>>()?;
            entries = rows;
        }

        let mut updated_count = 0usize;

        for (vault_id, vault_path) in entries {
            let metadata_path = PathBuf::from(&vault_path).join("vault.json");
            if !metadata_path.exists() {
                continue;
            }

            let content = match std::fs::read_to_string(&metadata_path) {
                Ok(content) => content,
                Err(error) => {
                    warn!(vault_id = %vault_id, error = %error, "Failed to read vault metadata for logo backfill");
                    continue;
                }
            };

            let mut metadata: VaultMetadata = match serde_json::from_str(&content) {
                Ok(metadata) => metadata,
                Err(error) => {
                    warn!(vault_id = %vault_id, error = %error, "Failed to parse vault metadata for logo backfill");
                    continue;
                }
            };

            if metadata.logo_url.is_some() {
                continue;
            }

            let Some(default_logo_url) =
                default_logo_url_from_domain(metadata.creator_domain.as_deref())
            else {
                continue;
            };

            metadata.logo_url = Some(default_logo_url);

            match serde_json::to_string_pretty(&metadata)
                .ok()
                .and_then(|json| std::fs::write(&metadata_path, json).ok())
            {
                Some(_) => {
                    updated_count += 1;
                }
                None => {
                    warn!(vault_id = %vault_id, "Failed to persist vault metadata logo backfill");
                }
            }
        }

        if updated_count > 0 {
            info!(
                updated_count = updated_count,
                "Backfilled default workspace logo URLs"
            );
        }

        Ok(())
    }

    /// Get the vaults directory path (dev/prod aware)
    fn get_vaults_dir(&self) -> std::path::PathBuf {
        crate::db_config::get_vaults_dir(&self.app_data_dir)
    }

    /// Initialize the registry database schema
    fn initialize_registry_schema(&self) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();

        conn.execute(
            "CREATE TABLE IF NOT EXISTS registry_vaults (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )",
            [],
        )?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS registry_workspace_config (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        )?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS registry_mcp_server_secrets (
                server_name TEXT PRIMARY KEY,
                vault_id TEXT,
                bearer_token TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )",
            [],
        )?;

        // Migration: older databases created this table without vault_id.
        let _ = conn.execute(
            "ALTER TABLE registry_mcp_server_secrets ADD COLUMN vault_id TEXT",
            [],
        );

        // Keyword triggers table for instant FTS recommendations
        conn.execute(
            "CREATE TABLE IF NOT EXISTS keyword_triggers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                keywords TEXT NOT NULL,
                fts_query TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )",
            [],
        )?;

        // Marks one-time registry data migrations that have been applied.
        conn.execute(
            "CREATE TABLE IF NOT EXISTS registry_migrations (
                key TEXT PRIMARY KEY,
                applied_at INTEGER NOT NULL
            )",
            [],
        )?;

        // Ensure registry-driven deletes always clean up vault-scoped data.
        // SQLite allows creating this trigger before referenced tables exist.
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

        debug!("Vault registry schema initialized");
        Ok(())
    }

    /// Run initialization migrations.
    fn run_migration(&self) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        for (table, columns) in [
            ("registry_vaults", vec!["created_at", "updated_at"]),
            ("registry_mcp_server_secrets", vec!["updated_at"]),
            ("keyword_triggers", vec!["created_at", "updated_at"]),
        ] {
            for column in columns {
                conn.execute(
                    &format!(
                        "UPDATE {table}
                         SET {column} = {column} / 1000
                         WHERE {column} > 100000000000"
                    ),
                    [],
                )?;
            }
        }
        debug!("Vault manager migration complete (no implicit vault creation)");
        Ok(())
    }

    fn import_legacy_registry_if_needed(&self, legacy_registry_path: &Path) -> Result<()> {
        if !legacy_registry_path.exists() {
            return Ok(());
        }

        let conn = self.registry_conn.lock().unwrap();
        let current_db_path = conn
            .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
            .unwrap_or_default();
        if !current_db_path.is_empty() && Path::new(&current_db_path) == legacy_registry_path {
            return Ok(());
        }

        let migration_key = format!(
            "legacy-registry-import:{}",
            legacy_registry_path.to_string_lossy()
        );
        let already_imported = conn
            .query_row(
                "SELECT 1 FROM registry_migrations WHERE key = ?1 LIMIT 1",
                [migration_key.as_str()],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if already_imported {
            return Ok(());
        }

        let legacy_conn = Connection::open(legacy_registry_path).with_context(|| {
            format!(
                "Failed to open legacy vault registry database: {}",
                legacy_registry_path.display()
            )
        })?;

        let legacy_has_vaults = legacy_conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='vaults'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);

        let tx = conn.unchecked_transaction()?;
        let now = chrono::Utc::now().timestamp();

        if legacy_has_vaults {
            let mut imported_vaults = 0usize;
            let mut stmt = legacy_conn
                .prepare("SELECT id, name, path, created_at, updated_at FROM vaults ORDER BY id")?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })?;

            for row in rows {
                let (id, name, path, created_at, updated_at) = row?;
                tx.execute(
                    "INSERT OR IGNORE INTO registry_vaults (id, name, path, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, name, path, created_at, updated_at],
                )?;
                imported_vaults += 1;
            }

            let target_has_config: bool = tx
                .query_row(
                    "SELECT 1 FROM registry_workspace_config WHERE key = 'config' LIMIT 1",
                    [],
                    |_| Ok(true),
                )
                .optional()?
                .unwrap_or(false);

            if !target_has_config {
                if let Ok(config_json) = legacy_conn.query_row(
                    "SELECT value FROM workspace_config WHERE key = 'config'",
                    [],
                    |row| row.get::<_, String>(0),
                ) {
                    tx.execute(
                        "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
                        params![config_json],
                    )?;
                }
            }

            let mut imported_secrets = 0usize;
            let legacy_has_mcp_secrets = legacy_conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='mcp_server_secrets'",
                    [],
                    |row| row.get::<_, i64>(0).map(|n| n > 0),
                )
                .unwrap_or(false);

            if legacy_has_mcp_secrets {
                let mut mcp_stmt = legacy_conn.prepare(
                    "SELECT server_name, bearer_token, COALESCE(updated_at, 0) FROM mcp_server_secrets",
                )?;
                let mcp_rows = mcp_stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })?;

                for row in mcp_rows {
                    let (server_name, bearer_token, updated_at) = row?;
                    if bearer_token.trim().is_empty() {
                        continue;
                    }

                    tx.execute(
                        "INSERT OR REPLACE INTO registry_mcp_server_secrets (server_name, bearer_token, updated_at)
                         VALUES (?1, ?2, ?3)",
                        params![server_name, bearer_token, updated_at],
                    )?;
                    imported_secrets += 1;
                }
            }

            info!(
                imported_vaults,
                imported_secrets,
                source = %legacy_registry_path.display(),
                destination = %current_db_path,
                "Imported legacy vault registry into consolidated workspace DB"
            );
        }

        tx.execute(
            "INSERT OR REPLACE INTO registry_migrations (key, applied_at) VALUES (?1, ?2)",
            params![migration_key, now],
        )?;
        tx.commit()?;

        Ok(())
    }

    /// List all vaults
    pub fn list_vaults(&self) -> Result<Vec<Vault>> {
        let conn = self.registry_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, path, created_at, updated_at FROM registry_vaults ORDER BY name",
        )?;

        let entries: Vec<VaultRegistryEntry> = stmt
            .query_map([], |row| {
                Ok(VaultRegistryEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        // Drop statement and connection before loading metadata
        drop(stmt);
        drop(conn);

        let mut vaults = Vec::new();
        for entry in entries {
            match self.load_vault_with_stats(&entry) {
                Ok(vault) => vaults.push(vault),
                Err(e) => {
                    warn!(vault_id = %entry.id, error = %e, "Failed to load vault");
                }
            }
        }

        Ok(vaults)
    }

    /// Load a vault with its metadata and stats
    fn load_vault_with_stats(&self, entry: &VaultRegistryEntry) -> Result<Vault> {
        let vault_dir = PathBuf::from(&entry.path);
        let metadata_path = vault_dir.join("vault.json");

        // Load metadata if it exists
        let metadata: Option<VaultMetadata> = if metadata_path.exists() {
            let content = std::fs::read_to_string(&metadata_path)?;
            Some(serde_json::from_str(&content)?)
        } else {
            None
        };

        // Get stats from the vault database
        let stats = self.get_vault_stats_internal(&entry.id)?;

        // Get database file size
        let db_path = vault_dir.join("vault.db");
        let total_size_bytes = if db_path.exists() {
            std::fs::metadata(&db_path)?.len()
        } else {
            0
        };

        // Org vaults always sync, personal vaults use the sync_enabled flag
        let has_org = metadata.as_ref().and_then(|m| m.org_id.as_ref()).is_some();
        let sync_enabled = has_org || metadata.as_ref().map(|m| m.sync_enabled).unwrap_or(false);

        Ok(Vault {
            id: entry.id.clone(),
            name: metadata
                .as_ref()
                .map(|m| m.name.clone())
                .unwrap_or_else(|| entry.name.clone()),
            description: metadata.as_ref().and_then(|m| m.description.clone()),
            creator_domain: metadata.as_ref().and_then(|m| m.creator_domain.clone()),
            logo_url: metadata.as_ref().and_then(|m| m.logo_url.clone()),
            path: entry.path.clone(),
            created_at: entry.created_at,
            updated_at: entry.updated_at,
            org_id: metadata.and_then(|m| m.org_id),
            sync_enabled,
            stats: VaultStats {
                source_count: stats.0,
                chunk_count: stats.1,
                total_size_bytes,
            },
        })
    }

    /// Get stats for a vault
    fn get_vault_stats_internal(&self, vault_id: &str) -> Result<(i64, i64)> {
        let db = self.get_vault_db(vault_id)?;
        let db_guard = db.lock().unwrap();

        let stats = db_guard.get_stats()?;

        // Count sources from the vault's database
        let source_count = db_guard.count_sources().unwrap_or(0) as i64;

        Ok((source_count, stats.total_chunks as i64))
    }

    /// Create a new vault
    #[allow(dead_code)]
    pub fn create_vault(&self, name: &str, description: Option<&str>) -> Result<Vault> {
        self.create_vault_internal(name, description, None, None, None)
    }

    /// Create a new vault with creator domain metadata
    pub fn create_vault_with_creator_domain(
        &self,
        name: &str,
        description: Option<&str>,
        creator_domain: Option<&str>,
    ) -> Result<Vault> {
        self.create_vault_internal(name, description, None, None, creator_domain)
    }

    /// Create a vault with a specific ID (for cloud sync - preserves vault identity)
    pub fn create_vault_with_id(
        &self,
        vault_id: &str,
        name: &str,
        org_id: Option<&str>,
        creator_domain: Option<&str>,
    ) -> Result<Vault> {
        self.create_vault_internal(name, None, Some(vault_id), org_id, creator_domain)
    }

    fn create_vault_internal(
        &self,
        name: &str,
        description: Option<&str>,
        specific_id: Option<&str>,
        org_id: Option<&str>,
        creator_domain: Option<&str>,
    ) -> Result<Vault> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Use specific ID if provided (for cloud sync), otherwise generate new
        let vault_id = specific_id
            .map(|s| s.to_string())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        // Create a safe directory name from the vault name
        let safe_name: String = name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>()
            .to_lowercase();

        let vault_dir = self.get_vaults_dir().join(&safe_name);

        // Handle name collision
        let vault_dir = if vault_dir.exists() {
            self.get_vaults_dir()
                .join(format!("{}-{}", safe_name, &vault_id[..8]))
        } else {
            vault_dir
        };

        std::fs::create_dir_all(&vault_dir)?;

        // Create vault metadata
        let metadata = VaultMetadata {
            id: vault_id.clone(),
            name: name.to_string(),
            description: description.map(|s| s.to_string()),
            creator_domain: creator_domain.map(|s| s.to_string()),
            logo_url: default_logo_url_from_domain(creator_domain),
            created_at: now,
            updated_at: now,
            org_id: org_id.map(|s| s.to_string()),
            sync_enabled: org_id.is_some(), // Org vaults sync, personal vaults don't by default
            fiscal_year_config: FiscalYearConfig {
                enabled: false,
                start_month: default_fiscal_start_month(),
                start_day: default_fiscal_start_day(),
            },
            account_stages: default_account_stages(),
            calendar_domain_rules: CalendarDomainRules::default(),
            account_handoff_config: AccountHandoffConfig::default(),
            mcp_servers: HashMap::new(),
            settings: VaultSettings::default(),
        };

        let metadata_path = vault_dir.join("vault.json");
        let metadata_json = serde_json::to_string_pretty(&metadata)?;
        std::fs::write(&metadata_path, metadata_json)?;

        // Initialize the vault database
        let db_path = vault_dir.join("vault.db");
        let _db = VectorDB::new(&db_path)?;

        // Register in the registry
        let conn = self.registry_conn.lock().unwrap();
        conn.execute(
            "INSERT INTO registry_vaults (id, name, path, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                vault_id,
                name,
                vault_dir.to_string_lossy().to_string(),
                now,
                now
            ],
        )?;

        info!(vault_id = %vault_id, name = %name, org_id = ?org_id, "Created new vault");

        // Org vaults sync by default, personal vaults are local-only by default
        let sync_enabled = org_id.is_some();

        Ok(Vault {
            id: vault_id,
            name: name.to_string(),
            description: description.map(|s| s.to_string()),
            creator_domain: creator_domain.map(|s| s.to_string()),
            logo_url: default_logo_url_from_domain(creator_domain),
            path: vault_dir.to_string_lossy().to_string(),
            created_at: now,
            updated_at: now,
            org_id: org_id.map(|s| s.to_string()),
            sync_enabled,
            stats: VaultStats::default(),
        })
    }

    /// Delete a vault
    pub fn delete_vault(&self, vault_id: &str) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();

        // Get the vault path
        let vault_path: String = conn.query_row(
            "SELECT path FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| row.get(0),
        )?;

        // Remove from registry
        conn.execute(
            "DELETE FROM registry_vaults WHERE id = ?1",
            params![vault_id],
        )?;

        // Remove from workspace config
        let workspace = self.get_workspace_config_internal(&conn)?;
        let mut active_vaults: Vec<ActiveVault> = workspace
            .active_vaults
            .into_iter()
            .filter(|v| v.vault_id != vault_id)
            .collect();

        if active_vaults.is_empty() {
            let fallback_vault_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM registry_vaults ORDER BY updated_at DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .optional()?;

            if let Some(fallback_vault_id) = fallback_vault_id {
                active_vaults.push(ActiveVault {
                    vault_id: fallback_vault_id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                });
            }
        }

        let updated_workspace = WorkspaceConfig {
            active_vaults: normalize_active_vaults_single(active_vaults),
            sync_settings: workspace.sync_settings,
            fiscal_year_config: workspace.fiscal_year_config,
            home_coming_up_limit: workspace.home_coming_up_limit,
            mcp_servers: workspace.mcp_servers,
            account_stages: workspace.account_stages,
            calendar_domain_rules: workspace.calendar_domain_rules,
            account_handoff_config: workspace.account_handoff_config,
            calendar_metrics_config: workspace.calendar_metrics_config,
            calendar_lookahead_config: workspace.calendar_lookahead_config,
        };

        let workspace_json = serde_json::to_string(&updated_workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        drop(conn);

        // Remove from cached databases
        let mut dbs = self.vault_dbs.lock().unwrap();
        dbs.remove(vault_id);

        // Delete the vault directory
        let vault_dir = PathBuf::from(&vault_path);
        if vault_dir.exists() {
            std::fs::remove_dir_all(&vault_dir)?;
        }

        info!(vault_id = %vault_id, "Deleted vault");
        Ok(())
    }

    /// Soft-delete a vault by removing it from workspace and moving its data to trash.
    /// Data is retained for `retention_days` before purge.
    pub fn soft_delete_vault(&self, vault_id: &str, retention_days: i64) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();

        let entry: VaultRegistryEntry = conn.query_row(
            "SELECT id, name, path, created_at, updated_at FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| {
                Ok(VaultRegistryEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )?;

        conn.execute(
            "DELETE FROM registry_vaults WHERE id = ?1",
            params![vault_id],
        )?;

        let workspace = self.get_workspace_config_internal(&conn)?;
        let mut active_vaults: Vec<ActiveVault> = workspace
            .active_vaults
            .into_iter()
            .filter(|v| v.vault_id != vault_id)
            .collect();

        // Keep workspace config valid after soft delete by promoting another
        // local vault when one exists.
        if active_vaults.is_empty() {
            let fallback_vault_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM registry_vaults ORDER BY updated_at DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .optional()?;

            if let Some(fallback_vault_id) = fallback_vault_id {
                active_vaults.push(ActiveVault {
                    vault_id: fallback_vault_id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                });
            }
        }

        let updated_workspace = WorkspaceConfig {
            active_vaults: normalize_active_vaults_single(active_vaults),
            sync_settings: workspace.sync_settings,
            fiscal_year_config: workspace.fiscal_year_config,
            home_coming_up_limit: workspace.home_coming_up_limit,
            mcp_servers: workspace.mcp_servers,
            account_stages: workspace.account_stages,
            calendar_domain_rules: workspace.calendar_domain_rules,
            account_handoff_config: workspace.account_handoff_config,
            calendar_metrics_config: workspace.calendar_metrics_config,
            calendar_lookahead_config: workspace.calendar_lookahead_config,
        };

        let workspace_json = serde_json::to_string(&updated_workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        drop(conn);

        let mut dbs = self.vault_dbs.lock().unwrap();
        dbs.remove(vault_id);
        drop(dbs);

        let vault_dir = PathBuf::from(&entry.path);
        if vault_dir.exists() {
            let trash_root = self.app_data_dir.join("workspace_trash");
            std::fs::create_dir_all(&trash_root)?;

            let deleted_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            let purge_after = deleted_at + (retention_days * 24 * 60 * 60);
            let safe_name = entry
                .name
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect::<String>();
            let trash_dir = trash_root.join(format!(
                "{}-{}-{}",
                safe_name.trim_matches('-'),
                entry.id,
                deleted_at
            ));

            std::fs::rename(&vault_dir, &trash_dir)?;

            let manifest = SoftDeleteManifest {
                vault_id: entry.id.clone(),
                vault_name: entry.name,
                deleted_at,
                purge_after,
                retention_days,
                original_path: entry.path,
            };

            std::fs::write(
                trash_dir.join("soft-delete.json"),
                serde_json::to_string_pretty(&manifest)?,
            )?;
        }

        info!(vault_id = %vault_id, retention_days, "Soft-deleted vault");
        Ok(())
    }

    /// Restore a locally soft-deleted vault from workspace trash.
    ///
    /// Returns Ok(true) if the vault was found and restored, Ok(false) if no matching
    /// trash entry exists on this device.
    pub fn restore_soft_deleted_vault(&self, vault_id: &str) -> Result<bool> {
        let trash_root = self.app_data_dir.join("workspace_trash");
        if !trash_root.exists() {
            return Ok(false);
        }

        let mut matching_trash: Option<(std::path::PathBuf, SoftDeleteManifest)> = None;

        for entry in std::fs::read_dir(&trash_root)? {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let manifest_path = path.join("soft-delete.json");
            if !manifest_path.exists() {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<SoftDeleteManifest>(&raw) else {
                continue;
            };
            if manifest.vault_id == vault_id {
                matching_trash = Some((path, manifest));
                break;
            }
        }

        let Some((trash_dir, manifest)) = matching_trash else {
            return Ok(false);
        };

        let target_path = PathBuf::from(&manifest.original_path);
        if target_path.exists() {
            anyhow::bail!(
                "Cannot restore vault: destination already exists at {}",
                target_path.display()
            );
        }
        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        std::fs::rename(&trash_dir, &target_path)?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let conn = self.registry_conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO registry_vaults (id, name, path, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                manifest.vault_id,
                manifest.vault_name,
                target_path.to_string_lossy().to_string(),
                now,
                now
            ],
        )?;

        // Ensure it shows up in the workspace vault list.
        let workspace = self.get_workspace_config_internal(&conn)?;
        let mut active_vaults = workspace.active_vaults;
        if !active_vaults.iter().any(|v| v.vault_id == vault_id) {
            let next_priority = active_vaults.iter().map(|v| v.priority).max().unwrap_or(0) + 1;
            active_vaults.push(ActiveVault {
                vault_id: vault_id.to_string(),
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: next_priority,
            });
        }

        let updated_workspace = WorkspaceConfig {
            active_vaults: normalize_active_vaults_single(active_vaults),
            sync_settings: workspace.sync_settings,
            fiscal_year_config: workspace.fiscal_year_config,
            home_coming_up_limit: workspace.home_coming_up_limit,
            mcp_servers: workspace.mcp_servers,
            account_stages: workspace.account_stages,
            calendar_domain_rules: workspace.calendar_domain_rules,
            account_handoff_config: workspace.account_handoff_config,
            calendar_metrics_config: workspace.calendar_metrics_config,
            calendar_lookahead_config: workspace.calendar_lookahead_config,
        };

        let workspace_json = serde_json::to_string(&updated_workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        drop(conn);

        info!(vault_id = %vault_id, "Restored soft-deleted vault from trash");
        Ok(true)
    }

    /// Update a vault
    pub fn update_vault(&self, vault_id: &str, updates: VaultUpdate) -> Result<Vault> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let conn = self.registry_conn.lock().unwrap();

        // Get current vault info
        let entry: VaultRegistryEntry = conn.query_row(
            "SELECT id, name, path, created_at, updated_at FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| {
                Ok(VaultRegistryEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )?;

        // Load current metadata
        let vault_dir = PathBuf::from(&entry.path);
        let metadata_path = vault_dir.join("vault.json");
        let mut metadata: VaultMetadata = if metadata_path.exists() {
            let content = std::fs::read_to_string(&metadata_path)?;
            serde_json::from_str(&content)?
        } else {
            VaultMetadata {
                id: vault_id.to_string(),
                name: entry.name.clone(),
                description: None,
                creator_domain: None,
                logo_url: None,
                created_at: entry.created_at,
                updated_at: now,
                org_id: None,
                sync_enabled: false, // Default to no sync for legacy vaults
                fiscal_year_config: FiscalYearConfig {
                    enabled: false,
                    start_month: default_fiscal_start_month(),
                    start_day: default_fiscal_start_day(),
                },
                account_stages: default_account_stages(),
                calendar_domain_rules: CalendarDomainRules::default(),
                account_handoff_config: AccountHandoffConfig::default(),
                mcp_servers: HashMap::new(),
                settings: VaultSettings::default(),
            }
        };

        // Apply updates
        if let Some(name) = &updates.name {
            metadata.name = name.clone();
            conn.execute(
                "UPDATE registry_vaults SET name = ?1, updated_at = ?2 WHERE id = ?3",
                params![name, now, vault_id],
            )?;
        }

        if let Some(description) = &updates.description {
            metadata.description = Some(description.clone());
        }

        if let Some(creator_domain) = &updates.creator_domain {
            let normalized = creator_domain.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                metadata.creator_domain = None;
            } else {
                metadata.creator_domain = Some(normalized);
            }
        }

        if let Some(logo_url) = &updates.logo_url {
            if logo_url.trim().is_empty() {
                metadata.logo_url = None;
            } else {
                metadata.logo_url = Some(logo_url.clone());
            }
        }

        // Handle org_id update - empty string means clear, Some(id) means set
        if let Some(org_id) = &updates.org_id {
            if org_id.is_empty() {
                metadata.org_id = None;
            } else {
                metadata.org_id = Some(org_id.clone());
            }
        }

        // Handle sync_enabled update
        if let Some(sync_enabled) = updates.sync_enabled {
            metadata.sync_enabled = sync_enabled;
        }

        metadata.updated_at = now;

        // Save metadata
        let metadata_json = serde_json::to_string_pretty(&metadata)?;
        std::fs::write(&metadata_path, metadata_json)?;

        drop(conn);

        // Reload and return
        let updated_entry = VaultRegistryEntry {
            id: entry.id,
            name: updates.name.unwrap_or(entry.name),
            path: entry.path,
            created_at: entry.created_at,
            updated_at: now,
        };

        self.load_vault_with_stats(&updated_entry)
    }

    /// Get a vault by ID
    pub fn get_vault(&self, vault_id: &str) -> Result<Vault> {
        let conn = self.registry_conn.lock().unwrap();
        let entry: VaultRegistryEntry = conn.query_row(
            "SELECT id, name, path, created_at, updated_at FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| {
                Ok(VaultRegistryEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )?;
        drop(conn);

        self.load_vault_with_stats(&entry)
    }

    /// Get the first vault (for fallback purposes)
    pub fn get_first_vault(&self) -> Result<Vault> {
        let conn = self.registry_conn.lock().unwrap();
        let entry: VaultRegistryEntry = conn.query_row(
            "SELECT id, name, path, created_at, updated_at FROM registry_vaults ORDER BY created_at LIMIT 1",
            [],
            |row| {
                Ok(VaultRegistryEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    path: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )?;
        drop(conn);

        self.load_vault_with_stats(&entry)
    }

    /// Get the VectorDB for a vault
    pub fn get_vault_db(&self, vault_id: &str) -> Result<Arc<Mutex<VectorDB>>> {
        // Check cache first
        {
            let dbs = self.vault_dbs.lock().unwrap();
            if let Some(db) = dbs.get(vault_id) {
                return Ok(Arc::clone(db));
            }
        }

        // Load the database
        let conn = self.registry_conn.lock().unwrap();
        let vault_path: String = match conn.query_row(
            "SELECT path FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| row.get(0),
        ) {
            Ok(path) => path,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                anyhow::bail!(
                    "Vault not found: {}. The vault may have been deleted or moved.",
                    vault_id
                );
            }
            Err(e) => return Err(e.into()),
        };
        drop(conn);

        let db_path = PathBuf::from(&vault_path).join("vault.db");
        let db = VectorDB::new(&db_path)?;
        let db_arc = Arc::new(Mutex::new(db));

        // Cache it
        let mut dbs = self.vault_dbs.lock().unwrap();
        dbs.insert(vault_id.to_string(), Arc::clone(&db_arc));

        Ok(db_arc)
    }

    /// Get the workspace configuration
    pub fn get_workspace_config(&self) -> Result<WorkspaceConfig> {
        let conn = self.registry_conn.lock().unwrap();
        self.get_workspace_config_internal(&conn)
    }

    fn get_workspace_config_internal(&self, conn: &Connection) -> Result<WorkspaceConfig> {
        let result: Result<String, _> = conn.query_row(
            "SELECT value FROM registry_workspace_config WHERE key = 'config'",
            [],
            |row| row.get(0),
        );

        let mut workspace = match result {
            Ok(json) => serde_json::from_str::<WorkspaceConfig>(&json)?,
            Err(rusqlite::Error::QueryReturnedNoRows) => WorkspaceConfig::default(),
            Err(e) => return Err(e.into()),
        };

        workspace.active_vaults = normalize_active_vaults_single(workspace.active_vaults);
        let active_vault_id = workspace.active_vaults.first().map(|v| v.vault_id.clone());

        // Authoritative settings live on the active vault metadata.
        if let Some(vault_id) = active_vault_id.as_deref() {
            if let Some(metadata) = self.load_vault_metadata_for_id_internal(conn, vault_id)? {
                workspace.fiscal_year_config = metadata.fiscal_year_config;
                workspace.account_stages = normalize_stage_configs(metadata.account_stages);
                workspace.calendar_domain_rules = metadata.calendar_domain_rules;
                workspace.account_handoff_config = metadata.account_handoff_config;
                workspace.mcp_servers = metadata.mcp_servers;
            }
        }

        let secrets = self.get_mcp_server_secrets_internal(conn)?;
        for (server_name, server_config) in workspace.mcp_servers.iter_mut() {
            if server_config
                .bearer_token
                .as_deref()
                .map(|token| !token.trim().is_empty())
                .unwrap_or(false)
            {
                continue;
            }

            if let Some(secret) = secrets.get(server_name) {
                server_config.bearer_token = Some(secret.clone());
            }
        }

        Ok(workspace)
    }

    fn load_vault_metadata_for_id_internal(
        &self,
        conn: &Connection,
        vault_id: &str,
    ) -> Result<Option<VaultMetadata>> {
        let entry: Option<VaultRegistryEntry> = conn
            .query_row(
                "SELECT id, name, path, created_at, updated_at FROM registry_vaults WHERE id = ?1",
                params![vault_id],
                |row| {
                    Ok(VaultRegistryEntry {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        path: row.get(2)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()?;

        let Some(entry) = entry else {
            return Ok(None);
        };

        let metadata_path = PathBuf::from(&entry.path).join("vault.json");
        if metadata_path.exists() {
            let content = std::fs::read_to_string(&metadata_path)?;
            let metadata = serde_json::from_str::<VaultMetadata>(&content)?;
            return Ok(Some(metadata));
        }

        Ok(Some(VaultMetadata {
            id: entry.id,
            name: entry.name,
            description: None,
            creator_domain: None,
            logo_url: None,
            created_at: entry.created_at,
            updated_at: entry.updated_at,
            org_id: None,
            sync_enabled: false,
            fiscal_year_config: FiscalYearConfig {
                enabled: false,
                start_month: default_fiscal_start_month(),
                start_day: default_fiscal_start_day(),
            },
            account_stages: default_account_stages(),
            calendar_domain_rules: CalendarDomainRules::default(),
            account_handoff_config: AccountHandoffConfig::default(),
            mcp_servers: HashMap::new(),
            settings: VaultSettings::default(),
        }))
    }

    fn persist_vault_metadata_internal(
        &self,
        conn: &Connection,
        vault_id: &str,
        metadata: &VaultMetadata,
    ) -> Result<()> {
        let vault_path: String = conn.query_row(
            "SELECT path FROM registry_vaults WHERE id = ?1",
            params![vault_id],
            |row| row.get(0),
        )?;

        let metadata_path = PathBuf::from(vault_path).join("vault.json");
        let metadata_json = serde_json::to_string_pretty(metadata)?;
        std::fs::write(&metadata_path, metadata_json)?;
        Ok(())
    }

    fn get_mcp_server_secrets_internal(
        &self,
        conn: &Connection,
    ) -> Result<HashMap<String, String>> {
        let mut stmt =
            conn.prepare("SELECT server_name, bearer_token FROM registry_mcp_server_secrets")?;
        let rows = stmt.query_map([], |row| {
            let server_name: String = row.get(0)?;
            let bearer_token: String = row.get(1)?;
            Ok((server_name, bearer_token))
        })?;

        let mut secrets = HashMap::new();
        for row in rows {
            let (server_name, bearer_token) = row?;
            if !bearer_token.trim().is_empty() {
                secrets.insert(server_name, bearer_token);
            }
        }

        Ok(secrets)
    }

    fn persist_mcp_server_secrets_internal(
        &self,
        conn: &Connection,
        mcp_servers: &HashMap<String, McpServerConfig>,
    ) -> Result<()> {
        conn.execute("DELETE FROM registry_mcp_server_secrets", [])?;

        let now = chrono::Utc::now().timestamp();
        for (server_name, server_config) in mcp_servers.iter() {
            let Some(raw_token) = server_config.bearer_token.as_deref() else {
                continue;
            };

            let trimmed = raw_token.trim();
            if trimmed.is_empty() {
                continue;
            }

            conn.execute(
                "INSERT INTO registry_mcp_server_secrets (server_name, bearer_token, updated_at) VALUES (?1, ?2, ?3)",
                params![server_name, trimmed, now],
            )?;
        }

        Ok(())
    }

    /// Set the active vaults in the workspace
    pub fn set_active_vaults(&self, active_vaults: Vec<ActiveVault>) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut workspace = self.get_workspace_config_internal(&conn)?;
        workspace.active_vaults = normalize_active_vaults_single(active_vaults);

        let workspace_json = serde_json::to_string(&workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        Ok(())
    }

    /// Get sync settings from workspace config
    pub fn get_sync_settings(&self) -> Result<SyncSettings> {
        let config = self.get_workspace_config()?;
        Ok(config.sync_settings)
    }

    /// Update sync settings in workspace config
    pub fn update_sync_settings(&self, settings: SyncSettings) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut workspace = self.get_workspace_config_internal(&conn)?;
        workspace.sync_settings = settings;

        let workspace_json = serde_json::to_string(&workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        Ok(())
    }

    pub fn update_home_coming_up_limit(&self, limit: u16) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut workspace = self.get_workspace_config_internal(&conn)?;
        workspace.home_coming_up_limit = limit.clamp(1, 20);

        let workspace_json = serde_json::to_string(&workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        Ok(())
    }

    /// Update fiscal year settings in workspace config
    pub fn update_fiscal_year_config(&self, fiscal_year_config: FiscalYearConfig) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let workspace = self.get_workspace_config_internal(&conn)?;
        let vault_id = workspace
            .active_vaults
            .first()
            .map(|v| v.vault_id.clone())
            .ok_or_else(|| anyhow::anyhow!("No active workspace vault"))?;

        let mut metadata = self
            .load_vault_metadata_for_id_internal(&conn, &vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Active vault metadata not found"))?;
        metadata.fiscal_year_config = fiscal_year_config;
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(&conn, &vault_id, &metadata)?;

        Ok(())
    }

    /// Update MCP server settings in workspace config
    pub fn update_mcp_servers(&self, mcp_servers: HashMap<String, McpServerConfig>) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let workspace = self.get_workspace_config_internal(&conn)?;
        let vault_id = workspace
            .active_vaults
            .first()
            .map(|v| v.vault_id.clone())
            .ok_or_else(|| anyhow::anyhow!("No active workspace vault"))?;

        self.persist_mcp_server_secrets_internal(&conn, &mcp_servers)?;

        // Keep bearer tokens in local secrets table to avoid accidental loss when metadata is rewritten.
        let scoped_servers: HashMap<String, McpServerConfig> = mcp_servers
            .into_iter()
            .map(|(server_name, mut server_config)| {
                server_config.bearer_token = None;
                (server_name, server_config)
            })
            .collect();

        let mut metadata = self
            .load_vault_metadata_for_id_internal(&conn, &vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Active vault metadata not found"))?;
        metadata.mcp_servers = scoped_servers;
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(&conn, &vault_id, &metadata)?;

        Ok(())
    }

    /// Update account stage settings in workspace config
    pub fn update_account_stages(&self, account_stages: Vec<StageConfig>) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let workspace = self.get_workspace_config_internal(&conn)?;
        let vault_id = workspace
            .active_vaults
            .first()
            .map(|v| v.vault_id.clone())
            .ok_or_else(|| anyhow::anyhow!("No active workspace vault"))?;

        self.update_account_stages_for_vault_internal(&conn, &vault_id, account_stages)
    }

    /// Update account stages for a specific vault (used by realtime handler)
    pub fn update_account_stages_for_vault(
        &self,
        vault_id: &str,
        account_stages: Vec<StageConfig>,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        self.update_account_stages_for_vault_internal(&conn, vault_id, account_stages)
    }

    fn update_account_stages_for_vault_internal(
        &self,
        conn: &std::sync::MutexGuard<rusqlite::Connection>,
        vault_id: &str,
        account_stages: Vec<StageConfig>,
    ) -> Result<()> {
        let mut metadata = self
            .load_vault_metadata_for_id_internal(conn, vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Vault metadata not found"))?;
        metadata.account_stages = normalize_stage_configs(account_stages);
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(conn, vault_id, &metadata)?;

        Ok(())
    }

    /// Update account handoff settings in workspace config
    pub fn update_account_handoff_config(
        &self,
        account_handoff_config: AccountHandoffConfig,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let workspace = self.get_workspace_config_internal(&conn)?;
        let vault_id = workspace
            .active_vaults
            .first()
            .map(|v| v.vault_id.clone())
            .ok_or_else(|| anyhow::anyhow!("No active workspace vault"))?;

        let mut metadata = self
            .load_vault_metadata_for_id_internal(&conn, &vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Active vault metadata not found"))?;
        metadata.account_handoff_config = account_handoff_config;
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(&conn, &vault_id, &metadata)?;

        Ok(())
    }

    pub fn update_calendar_metrics_config(
        &self,
        calendar_metrics_config: CalendarPreferenceConfig,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut workspace = self.get_workspace_config_internal(&conn)?;
        workspace.calendar_metrics_config = calendar_metrics_config;

        let workspace_json = serde_json::to_string(&workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        Ok(())
    }

    pub fn update_calendar_lookahead_config(
        &self,
        calendar_lookahead_config: CalendarPreferenceConfig,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut workspace = self.get_workspace_config_internal(&conn)?;
        workspace.calendar_lookahead_config = calendar_lookahead_config;

        let workspace_json = serde_json::to_string(&workspace)?;
        conn.execute(
            "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
            params![workspace_json],
        )?;

        Ok(())
    }

    pub fn update_calendar_domain_rules(
        &self,
        calendar_domain_rules: CalendarDomainRules,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let workspace = self.get_workspace_config_internal(&conn)?;
        let vault_id = workspace
            .active_vaults
            .first()
            .map(|v| v.vault_id.clone())
            .ok_or_else(|| anyhow::anyhow!("No active workspace vault"))?;

        let mut metadata = self
            .load_vault_metadata_for_id_internal(&conn, &vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Active vault metadata not found"))?;
        metadata.calendar_domain_rules = calendar_domain_rules;
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(&conn, &vault_id, &metadata)?;

        Ok(())
    }

    pub fn update_calendar_domain_rules_for_vault(
        &self,
        vault_id: &str,
        calendar_domain_rules: CalendarDomainRules,
    ) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let mut metadata = self
            .load_vault_metadata_for_id_internal(&conn, vault_id)?
            .ok_or_else(|| anyhow::anyhow!("Vault metadata not found"))?;
        metadata.calendar_domain_rules = calendar_domain_rules;
        metadata.updated_at = chrono::Utc::now().timestamp();
        self.persist_vault_metadata_internal(&conn, vault_id, &metadata)?;

        Ok(())
    }

    /// Get the default vault ID for indexing (returns first vault)
    pub fn get_default_indexing_vault_id(&self) -> Result<String> {
        let vault = self.get_first_vault()?;
        Ok(vault.id)
    }

    fn get_primary_workspace_vault_id(
        &self,
        enabled_filter: impl Fn(&ActiveVault) -> bool,
    ) -> Result<Option<String>> {
        let workspace = self.get_workspace_config()?;

        let selected = workspace
            .active_vaults
            .iter()
            .filter(|v| enabled_filter(v))
            .min_by_key(|v| v.priority)
            .map(|v| v.vault_id.clone());

        if selected.is_some() {
            return Ok(selected);
        }

        Ok(workspace.active_vaults.first().map(|v| v.vault_id.clone()))
    }

    /// Get the single primary active vault ID for chat (workspace-scoped)
    pub fn get_active_vault_id_for_chat(&self) -> Result<Option<String>> {
        Ok(self
            .get_primary_workspace_vault_id(|v| v.enabled_for_chat)?
            .or_else(|| self.get_first_vault().ok().map(|v| v.id)))
    }

    /// Get the single primary active vault ID for recommendations (workspace-scoped)
    pub fn get_active_vault_id_for_recommendations(&self) -> Result<Option<String>> {
        Ok(self
            .get_primary_workspace_vault_id(|v| v.enabled_for_recommendations)?
            .or_else(|| self.get_first_vault().ok().map(|v| v.id)))
    }

    /// Get sample chunk info from active chat vault for generating suggestions
    /// Returns a list of (title, heading, content_preview) tuples
    /// Respects excluded paths configured per source
    pub fn get_sample_chunk_info_for_chat(
        &self,
        limit: usize,
    ) -> Result<Vec<(String, String, String)>> {
        let Some(vault_id) = self.get_active_vault_id_for_chat()? else {
            return Ok(vec![]);
        };

        let db = self.get_vault_db(&vault_id)?;
        let db_guard = db.lock().unwrap();

        let all_excluded: Vec<String> = db_guard
            .get_all_source_exclusions()
            .unwrap_or_default()
            .into_values()
            .flatten()
            .collect();

        db_guard.get_sample_chunk_info(limit, &all_excluded)
    }

    /// Create a new vault specifically for syncing with an organization
    /// This creates the vault, associates it with the org, and adds it to active vaults
    pub fn create_vault_for_org(
        &self,
        org_id: &str,
        org_name: &str,
        creator_domain: Option<&str>,
    ) -> Result<Vault> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let vault_id = Uuid::new_v4().to_string();

        // Create a safe directory name from the org name
        let safe_name: String = org_name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>()
            .to_lowercase();

        let vault_dir = self.get_vaults_dir().join(&safe_name);

        // Handle name collision
        let vault_dir = if vault_dir.exists() {
            self.get_vaults_dir()
                .join(format!("{}-{}", safe_name, &vault_id[..8]))
        } else {
            vault_dir
        };

        std::fs::create_dir_all(&vault_dir)?;

        // Create vault metadata WITH org_id set
        let metadata = VaultMetadata {
            id: vault_id.clone(),
            name: org_name.to_string(),
            description: Some(format!("Shared knowledge base for {}", org_name)),
            creator_domain: creator_domain.map(|s| s.to_string()),
            logo_url: default_logo_url_from_domain(creator_domain),
            created_at: now,
            updated_at: now,
            org_id: Some(org_id.to_string()),
            sync_enabled: true, // Org vaults always sync
            fiscal_year_config: FiscalYearConfig {
                enabled: false,
                start_month: default_fiscal_start_month(),
                start_day: default_fiscal_start_day(),
            },
            account_stages: default_account_stages(),
            calendar_domain_rules: CalendarDomainRules::default(),
            account_handoff_config: AccountHandoffConfig::default(),
            mcp_servers: HashMap::new(),
            settings: VaultSettings::default(),
        };

        let metadata_path = vault_dir.join("vault.json");
        let metadata_json = serde_json::to_string_pretty(&metadata)?;
        std::fs::write(&metadata_path, metadata_json)?;

        // Initialize the vault database
        let db_path = vault_dir.join("vault.db");
        let _db = VectorDB::new(&db_path)?;

        // Register in the registry
        {
            let conn = self.registry_conn.lock().unwrap();
            conn.execute(
                "INSERT INTO registry_vaults (id, name, path, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    vault_id,
                    org_name,
                    vault_dir.to_string_lossy().to_string(),
                    now,
                    now
                ],
            )?;

            // Add to active vaults with chat and recommendations enabled.
            // Make this newly created vault the active vault by placing it first.
            let mut workspace = self.get_workspace_config_internal(&conn)?;
            workspace.active_vaults.retain(|v| v.vault_id != vault_id);
            workspace.active_vaults.insert(
                0,
                ActiveVault {
                    vault_id: vault_id.clone(),
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                },
            );
            for (idx, v) in workspace.active_vaults.iter_mut().enumerate() {
                v.priority = (idx + 1) as u32;
            }

            let workspace_json = serde_json::to_string(&workspace)?;
            conn.execute(
                "INSERT OR REPLACE INTO registry_workspace_config (key, value) VALUES ('config', ?1)",
                params![workspace_json],
            )?;
        }

        info!(vault_id = %vault_id, org_id = %org_id, org_name = %org_name, "Created vault for organization");

        Ok(Vault {
            id: vault_id,
            name: org_name.to_string(),
            description: Some(format!("Shared knowledge base for {}", org_name)),
            creator_domain: creator_domain.map(|s| s.to_string()),
            logo_url: default_logo_url_from_domain(creator_domain),
            path: vault_dir.to_string_lossy().to_string(),
            created_at: now,
            updated_at: now,
            org_id: Some(org_id.to_string()),
            sync_enabled: true, // Org vaults always sync
            stats: VaultStats::default(),
        })
    }

    /// Check if a vault already exists for a given org_id
    pub fn get_vault_for_org(&self, org_id: &str) -> Result<Option<Vault>> {
        let vaults = self.list_vaults()?;
        Ok(vaults
            .into_iter()
            .find(|v| v.org_id.as_deref() == Some(org_id)))
    }

    /// Search within a single vault using hybrid search with source exclusion filtering
    pub fn search_single_vault_hybrid(
        &self,
        query: &str,
        query_embedding: Vec<f32>,
        vault_id: &str,
        limit: usize,
    ) -> Result<Vec<crate::vectordb::SearchResult>> {
        let db = self.get_vault_db(vault_id)?;
        let db_guard = db.lock().unwrap();

        let all_excluded: Vec<String> = db_guard
            .get_all_source_exclusions()
            .unwrap_or_default()
            .into_values()
            .flatten()
            .collect();

        db_guard.search_hybrid_with_exclusions(query, query_embedding, limit, &all_excluded)
    }

    /// Search within a single vault using FTS only (no embeddings)
    pub fn search_single_vault_fts(
        &self,
        query: &str,
        vault_id: &str,
        limit: usize,
    ) -> Result<Vec<crate::vectordb::SearchResult>> {
        if query.trim().is_empty() {
            return Ok(vec![]);
        }

        let query_lower = query.to_lowercase();
        let query_tokens: Vec<&str> = query_lower
            .split_whitespace()
            .filter(|t| t.len() > 2)
            .collect();

        let db = self.get_vault_db(vault_id)?;
        let db_guard = db.lock().unwrap();

        let all_excluded: Vec<String> = db_guard
            .get_all_source_exclusions()
            .unwrap_or_default()
            .into_values()
            .flatten()
            .collect();

        let results = db_guard.search_vault_chunks(vault_id, query, limit * 2)?;
        let mut final_results: Vec<crate::vectordb::SearchResult> = Vec::new();

        for result in results {
            let is_excluded = all_excluded.iter().any(|excluded| {
                let excluded_clean = excluded.strip_prefix("folder:").unwrap_or(excluded);
                result.file_path.starts_with(excluded_clean)
                    || result.file_path.contains(&format!("/{}", excluded_clean))
            });

            if is_excluded {
                continue;
            }

            let mut score = 1.0 / (1.0 + result.rank.max(0.0));

            let title_lower = result.title.to_lowercase();
            let heading_lower = result.heading.to_lowercase();
            if query_tokens
                .iter()
                .any(|token| title_lower.contains(token) || heading_lower.contains(token))
            {
                score *= 1.2;
            }

            final_results.push(crate::vectordb::SearchResult {
                chunk_id: result.chunk_id,
                file_path: result.file_path,
                title: result.title,
                heading: result.heading,
                content: result.content,
                url: result.url,
                score,
            });

            if final_results.len() >= limit {
                break;
            }
        }

        Ok(final_results)
    }

    // ========================================================================
    // Keyword Trigger Management
    // ========================================================================

    /// Get all keyword triggers
    pub fn get_keyword_triggers(&self) -> Result<Vec<KeywordTrigger>> {
        let conn = self.registry_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, keywords, fts_query, enabled, created_at, updated_at
             FROM keyword_triggers
             ORDER BY created_at",
        )?;

        let triggers = stmt
            .query_map([], |row| {
                let keywords_json: String = row.get(1)?;
                let keywords: Vec<String> =
                    serde_json::from_str(&keywords_json).unwrap_or_default();
                Ok(KeywordTrigger {
                    id: row.get(0)?,
                    keywords,
                    fts_query: row.get(2)?,
                    enabled: row.get::<_, i32>(3)? != 0,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(triggers)
    }

    /// Get only enabled keyword triggers (for use in recommendations)
    pub fn get_enabled_keyword_triggers(&self) -> Result<Vec<KeywordTrigger>> {
        let conn = self.registry_conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, keywords, fts_query, enabled, created_at, updated_at
             FROM keyword_triggers
             WHERE enabled = 1
             ORDER BY created_at",
        )?;

        let triggers = stmt
            .query_map([], |row| {
                let keywords_json: String = row.get(1)?;
                let keywords: Vec<String> =
                    serde_json::from_str(&keywords_json).unwrap_or_default();
                Ok(KeywordTrigger {
                    id: row.get(0)?,
                    keywords,
                    fts_query: row.get(2)?,
                    enabled: true,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(triggers)
    }

    /// Create a new keyword trigger
    pub fn create_keyword_trigger(
        &self,
        keywords: Vec<String>,
        fts_query: &str,
    ) -> Result<KeywordTrigger> {
        let conn = self.registry_conn.lock().unwrap();
        let id = Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp();
        let keywords_json = serde_json::to_string(&keywords)?;

        conn.execute(
            "INSERT INTO keyword_triggers (id, name, keywords, fts_query, enabled, created_at, updated_at)
             VALUES (?1, '', ?2, ?3, 1, ?4, ?4)",
            params![id, keywords_json, fts_query, now],
        )?;

        info!(trigger_id = %id, "Created keyword trigger");

        Ok(KeywordTrigger {
            id,
            keywords,
            fts_query: fts_query.to_string(),
            enabled: true,
            created_at: now,
            updated_at: now,
        })
    }

    /// Update a keyword trigger
    pub fn update_keyword_trigger(
        &self,
        id: &str,
        keywords: Option<Vec<String>>,
        fts_query: Option<&str>,
        enabled: Option<bool>,
    ) -> Result<KeywordTrigger> {
        let conn = self.registry_conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp();

        // Get current trigger
        let current: KeywordTrigger = {
            let mut stmt = conn.prepare(
                "SELECT id, keywords, fts_query, enabled, created_at, updated_at
                 FROM keyword_triggers WHERE id = ?1",
            )?;
            stmt.query_row(params![id], |row| {
                let keywords_json: String = row.get(1)?;
                let keywords: Vec<String> =
                    serde_json::from_str(&keywords_json).unwrap_or_default();
                Ok(KeywordTrigger {
                    id: row.get(0)?,
                    keywords,
                    fts_query: row.get(2)?,
                    enabled: row.get::<_, i32>(3)? != 0,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
        };

        let new_keywords = keywords.unwrap_or(current.keywords.clone());
        let new_fts_query = fts_query.unwrap_or(&current.fts_query);
        let new_enabled = enabled.unwrap_or(current.enabled);
        let keywords_json = serde_json::to_string(&new_keywords)?;

        conn.execute(
            "UPDATE keyword_triggers
             SET keywords = ?1, fts_query = ?2, enabled = ?3, updated_at = ?4
             WHERE id = ?5",
            params![keywords_json, new_fts_query, new_enabled as i32, now, id],
        )?;

        info!(trigger_id = %id, "Updated keyword trigger");

        Ok(KeywordTrigger {
            id: id.to_string(),
            keywords: new_keywords,
            fts_query: new_fts_query.to_string(),
            enabled: new_enabled,
            created_at: current.created_at,
            updated_at: now,
        })
    }

    /// Delete a keyword trigger
    pub fn delete_keyword_trigger(&self, id: &str) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        let rows = conn.execute("DELETE FROM keyword_triggers WHERE id = ?1", params![id])?;

        if rows == 0 {
            anyhow::bail!("Keyword trigger not found: {}", id);
        }

        info!(trigger_id = %id, "Deleted keyword trigger");
        Ok(())
    }

    /// Clear all keyword triggers
    pub fn clear_keyword_triggers(&self) -> Result<()> {
        let conn = self.registry_conn.lock().unwrap();
        conn.execute("DELETE FROM keyword_triggers", [])?;
        info!("Cleared all keyword triggers");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_default_account_stages_include_stalled() {
        assert!(default_account_stages().contains(&StageConfig {
            name: "Stalled".to_string(),
            color: "gray".to_string(),
            icon: "pause".to_string(),
        }));
    }

    #[test]
    fn test_create_vault_manager() {
        let temp_dir = TempDir::new().unwrap();
        let manager = VaultManager::new(temp_dir.path()).unwrap();

        // Should not auto-create a default vault
        let vaults = manager.list_vaults().unwrap();
        assert_eq!(vaults.len(), 0);
    }

    #[test]
    fn test_create_and_delete_vault() {
        let temp_dir = TempDir::new().unwrap();
        let manager = VaultManager::new(temp_dir.path()).unwrap();
        let _session_db = crate::sessions::SessionDB::new(&crate::db_config::get_session_db_path(
            temp_dir.path(),
        ))
        .unwrap();

        // Create a new vault
        let vault = manager
            .create_vault("Test Vault", Some("A test vault"))
            .unwrap();
        assert_eq!(vault.name, "Test Vault");

        // List should show 1 vault
        let vaults = manager.list_vaults().unwrap();
        assert_eq!(vaults.len(), 1);

        // Delete the vault
        manager.delete_vault(&vault.id).unwrap();

        // List should show 0 vaults
        let vaults = manager.list_vaults().unwrap();
        assert_eq!(vaults.len(), 0);
    }

    #[test]
    fn test_can_delete_any_vault() {
        let temp_dir = TempDir::new().unwrap();
        let manager = VaultManager::new(temp_dir.path()).unwrap();
        let _session_db = crate::sessions::SessionDB::new(&crate::db_config::get_session_db_path(
            temp_dir.path(),
        ))
        .unwrap();

        // Create an initial vault
        manager.create_vault("First Vault", None).unwrap();

        // Create a second vault
        manager.create_vault("Second Vault", None).unwrap();

        // Get the first vault
        let first_vault = manager.get_first_vault().unwrap();

        // Should be able to delete it
        let result = manager.delete_vault(&first_vault.id);
        assert!(result.is_ok());

        // Should have 1 vault left
        let vaults = manager.list_vaults().unwrap();
        assert_eq!(vaults.len(), 1);
    }
}
