use serde::{Deserialize, Serialize};

pub const WORKSPACE_NAV_TAB_IDS: [&str; 10] = [
    "home",
    "sessions",
    "prospects",
    "accounts",
    "tasks",
    "sources",
    "chat",
    "talk-tracks",
    "analytics",
    "placeholder",
];

pub const DEFAULT_WORKSPACE_NAV_TAB_IDS: [&str; 8] = [
    "home",
    "sessions",
    "accounts",
    "tasks",
    "sources",
    "chat",
    "talk-tracks",
    "analytics",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceNavigationConfig {
    #[serde(default = "default_workspace_navigation_schema_version")]
    pub schema_version: u16,
    #[serde(default = "default_workspace_navigation_tabs")]
    pub enabled_tabs: Vec<String>,
}

fn default_workspace_navigation_schema_version() -> u16 {
    1
}

pub fn default_workspace_navigation_tabs() -> Vec<String> {
    DEFAULT_WORKSPACE_NAV_TAB_IDS
        .iter()
        .map(|tab| (*tab).to_string())
        .collect()
}

impl WorkspaceNavigationConfig {
    pub fn normalized(self) -> Self {
        let mut enabled_tabs = Vec::new();
        for tab in self.enabled_tabs {
            if WORKSPACE_NAV_TAB_IDS.contains(&tab.as_str()) && !enabled_tabs.contains(&tab) {
                enabled_tabs.push(tab);
            }
        }

        Self {
            schema_version: 1,
            enabled_tabs: if enabled_tabs.is_empty() {
                default_workspace_navigation_tabs()
            } else {
                enabled_tabs
            },
        }
    }
}

impl Default for WorkspaceNavigationConfig {
    fn default() -> Self {
        Self {
            schema_version: default_workspace_navigation_schema_version(),
            enabled_tabs: default_workspace_navigation_tabs(),
        }
    }
}

#[cfg(test)]
mod workspace_navigation_tests {
    use super::{WorkspaceNavigationConfig, DEFAULT_WORKSPACE_NAV_TAB_IDS, WORKSPACE_NAV_TAB_IDS};

    #[test]
    fn workspace_navigation_defaults_to_existing_product_tabs() {
        let config = WorkspaceNavigationConfig::default();
        assert_eq!(
            config.enabled_tabs,
            DEFAULT_WORKSPACE_NAV_TAB_IDS
                .iter()
                .map(|tab| (*tab).to_string())
                .collect::<Vec<_>>()
        );
        assert!(!config.enabled_tabs.contains(&"placeholder".to_string()));
        assert!(!config.enabled_tabs.contains(&"prospects".to_string()));
        assert!(WORKSPACE_NAV_TAB_IDS.contains(&"prospects"));
    }

    #[test]
    fn workspace_navigation_normalization_preserves_order_and_deduplicates() {
        let config = WorkspaceNavigationConfig {
            schema_version: 99,
            enabled_tabs: vec![
                "accounts".to_string(),
                "placeholder".to_string(),
                "accounts".to_string(),
                "unknown".to_string(),
                "home".to_string(),
            ],
        }
        .normalized();

        assert_eq!(config.schema_version, 1);
        assert_eq!(
            config.enabled_tabs,
            vec![
                "accounts".to_string(),
                "placeholder".to_string(),
                "home".to_string(),
            ]
        );
    }
}

// ============================================================================
// Vault Types
// ============================================================================

/// Fiscal year configuration shared between server and clients
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiscalYearConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_fiscal_start_month")]
    pub start_month: u8,
    #[serde(default = "default_fiscal_start_day")]
    pub start_day: u8,
}

fn default_fiscal_start_month() -> u8 {
    1
}

fn default_fiscal_start_day() -> u8 {
    1
}

impl Default for FiscalYearConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            start_month: default_fiscal_start_month(),
            start_day: default_fiscal_start_day(),
        }
    }
}

pub const DEFAULT_CALENDAR_IGNORED_DOMAINS: [&str; 1] = ["resource.calendar.google.com"];

pub fn default_calendar_ignored_domains() -> Vec<String> {
    DEFAULT_CALENDAR_IGNORED_DOMAINS
        .iter()
        .map(|domain| (*domain).to_string())
        .collect()
}

/// Workspace-wide calendar domain rules shared by all vault subscribers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalendarDomainRules {
    /// Additional domains treated as internal (in addition to the owner's own
    /// domain) when classifying meetings.
    #[serde(default)]
    pub internal_domains: Vec<String>,
    #[serde(default)]
    pub partner_domains: Vec<String>,
    #[serde(default = "default_calendar_ignored_domains")]
    pub ignored_domains: Vec<String>,
}

impl Default for CalendarDomainRules {
    fn default() -> Self {
        Self {
            internal_domains: Vec::new(),
            partner_domains: Vec::new(),
            ignored_domains: default_calendar_ignored_domains(),
        }
    }
}

/// Cloud vault info returned from the server API
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudVaultInfo {
    pub vault_id: String,
    pub name: String,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub fiscal_year_config: Option<FiscalYearConfig>,
    #[serde(default)]
    pub account_stages: Option<serde_json::Value>,
    #[serde(default)]
    pub calendar_domain_rules: Option<CalendarDomainRules>,
    #[serde(default)]
    pub slug: Option<String>,
    pub owner_email: String,
    pub org_id: Option<String>,
    /// Opening this URL can grant explicit membership beyond organization discovery.
    #[serde(default)]
    pub can_join_by_domain: bool,
    pub permission: String,
    pub chunk_count: i64,
    pub last_modified: i64,
}

/// Deleted vault info returned from server (trash)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeletedVaultInfo {
    #[serde(flatten)]
    pub vault: CloudVaultInfo,
    pub deleted_at: i64,
    pub purge_after: i64,
    #[serde(default)]
    pub deleted_by: Option<String>,
}

// ============================================================================
// Cloud Sync Entity Types
// ============================================================================

/// Account/company that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccount {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub domain: Option<String>,
    pub industry: Option<String>,
    pub stage: Option<String>,
    pub disqualified_reason: Option<String>,
    pub estimated_deal_size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people_overrides: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_properties: Option<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account note that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountNote {
    pub id: String,
    pub account_id: String,
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account comment that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountComment {
    pub id: String,
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_email: Option<String>,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account task that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountTask {
    pub id: String,
    /// Explicit workspace scope. Required for accountless tasks.
    #[serde(default)]
    pub vault_id: String,
    #[serde(default)]
    pub account_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    pub status: String,
    pub completed: bool,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Append-only audit record of an account's stage changing. Server-authored:
/// whenever the server observes `accounts.stage` changing during an upsert it
/// inserts a transition row and broadcasts it to subscribed clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountStageTransition {
    pub id: String,
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_stage: Option<String>,
    pub transitioned_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
}

/// Session/meeting that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSession {
    pub id: String,
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub created_at: i64,
    pub ended_at: Option<i64>,
    pub total_duration: Option<i64>,
    pub metadata: Option<String>,
    pub calendar_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_event_status: Option<String>,
    pub calendar_event_summary: Option<String>,
    pub calendar_event_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_event_end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_class: Option<String>,
    pub updated_at: i64,
}

/// Session note that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSessionNote {
    pub id: String,
    pub session_id: Option<String>,
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Transcription segment that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudTranscription {
    pub id: String,
    pub session_id: String,
    pub speaker: String,
    pub content: String,
    pub timestamp: i64,
}

/// Pinned resource that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudPinnedResource {
    pub id: String,
    pub session_id: Option<String>,
    pub account_id: Option<String>,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    pub url: Option<String>,
    pub timestamp: i64,
}

/// First-class Person entity that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudPerson {
    pub id: String,
    pub vault_id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub is_internal: bool,
    pub internal_user_email: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account-context person link with optional overrides
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountPerson {
    pub id: String,
    pub vault_id: String,
    pub account_id: String,
    pub person_id: String,
    pub override_name: Option<String>,
    pub override_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Session-person participation record
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSessionPerson {
    pub id: String,
    pub vault_id: String,
    pub session_id: String,
    pub person_id: String,
    pub response_status: Option<String>,
    #[serde(default)]
    pub is_self: bool,
    #[serde(default)]
    pub attendees_omitted: bool,
    pub source_event_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}
