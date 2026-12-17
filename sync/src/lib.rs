// ============================================================================
// Shared Sync Types (Client <-> Server)
// ============================================================================
//
// Single source of truth for the realtime wire protocol.
// This crate is intentionally dependency-light so both the Tauri client and
// the server can depend on it.
//
// To add a new syncable entity:
// 1. Define YourEntityData struct with the fields
// 2. Add YourEntityMutation type alias (usually Mutation<YourEntityData>)
// 3. Add variant to SyncMessage enum
// 4. Implement persistence on server (server/src/realtime.rs + db.rs)
// 5. Implement local application on client (src-tauri/src/realtime.rs + sessions.rs)
// ============================================================================

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub mod note_crdt;

/// Return the canonical account id shared by manual account creation and
/// server-side calendar materialization for an account with a domain.
///
/// Only a fully qualified company host identifies an account. Calendar attendee
/// matching can separately use its more permissive subdomain heuristics.
pub fn company_domain_key(value: &str) -> Option<String> {
    let value = value.trim().to_ascii_lowercase();
    let value = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
        .unwrap_or(&value);
    let host = value.split('/').next()?.trim_end_matches('.');
    let host = host.strip_prefix("www.").unwrap_or(host);
    let (_, tld) = host.rsplit_once('.')?;
    if host.len() > 253
        || tld.len() < 2
        || !tld.bytes().all(|c| c.is_ascii_alphabetic())
        || !host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || include_str!("../../shared/src/non_company_domains.txt")
            .lines()
            .any(|s| s == host)
    {
        return None;
    }
    Some(host.to_owned())
}

/// Account creation is local-first, while calendar reconciliation runs on the
/// server. Both sides must derive the same id or an offline/manual account can
/// race calendar sync and produce two ids for the same workspace + domain.
pub fn stable_domain_account_id(vault_id: &str, domain: &str) -> Option<String> {
    fn normalize_domain(value: &str) -> Option<String> {
        let first = value
            .split([',', ';', '\n'])
            .map(str::trim)
            .find(|value| !value.is_empty())?;
        let normalized = first
            .to_ascii_lowercase()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_start_matches("www.")
            .trim_end_matches('/')
            .split('/')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        (!normalized.is_empty()).then_some(normalized)
    }

    let vault_id = vault_id.trim().to_ascii_lowercase();
    let domain = normalize_domain(domain)?;
    if vault_id.is_empty() {
        return None;
    }

    let mut hasher = Sha256::new();
    hasher.update(vault_id.as_bytes());
    hasher.update([0]);
    hasher.update(domain.as_bytes());
    hasher.update([0]);
    let digest = hasher.finalize();
    let mut suffix = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        suffix.push_str(&format!("{:02x}", byte));
    }
    Some(format!("cal_acct_{}", suffix))
}

/// Action to perform on an entity
pub use sync::{Mutation, MutationAction};

// ============================================================================
// Entity Data Types
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountMerge {
    pub vault_id: String,
    pub source_id: String,
    pub source_slug: Option<String>,
    pub target_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AccountMergeResult {
    pub account: AccountData,
    pub redirects: Vec<AccountMerge>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountData {
    pub name: String,
    #[serde(default)]
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub industry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disqualified_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_deal_size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub people_overrides: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_properties: Option<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountNoteData {
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountCommentData {
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_email: Option<String>,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTaskData {
    /// Explicit workspace scope. Required when `account_id` is empty.
    #[serde(default)]
    pub vault_id: String,
    pub account_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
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

/// Append-only audit record emitted by the server whenever an account's stage
/// changes. Broadcast as a realtime Create mutation; Update/Delete are unused.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountStageTransitionData {
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_stage: Option<String>,
    pub transitioned_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_duration: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_event_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_event_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_event_start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_event_end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_class: Option<String>,
    pub vault_id: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionNoteData {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptionData {
    pub session_id: String,
    pub speaker: String,
    pub content: String,
    pub timestamp: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PinnedResourceData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub timestamp: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TalkTrackData {
    pub title: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub sort_order: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// First-class Person entity (vault-scoped identity record)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonData {
    /// Vault this person belongs to
    pub vault_id: String,
    /// Normalized lowercase email — primary identity key within the vault
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    /// Display name (user-set, overrides calendar display_name)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Job title
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// True when this person is also an internal Ida workspace user
    #[serde(default)]
    pub is_internal: bool,
    /// Linked Ida user email when is_internal = true
    #[serde(skip_serializing_if = "Option::is_none")]
    pub internal_user_email: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account-context person link — overrides name/role within a specific account
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountPersonData {
    pub vault_id: String,
    pub account_id: String,
    pub person_id: String,
    /// Account-specific role override (e.g. "Decision Maker")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub override_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Session-person participation record — snapshot of meeting participant
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPersonData {
    pub vault_id: String,
    pub session_id: String,
    pub person_id: String,
    /// Google Calendar response status: accepted | declined | tentative | needsAction
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_status: Option<String>,
    /// True if this attendee is the calendar owner
    #[serde(default)]
    pub is_self: bool,
    /// True if the attendee list was truncated for this meeting (attendees_omitted)
    #[serde(default)]
    pub attendees_omitted: bool,
    /// Google Calendar event_id if this was ingested from calendar
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientMutationMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
}

/// Vault chunk data (handled differently - HTTP sync for large embeddings)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkData {
    pub source_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Chunk mutation has vault_id instead of just id
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkMutation {
    pub action: MutationAction,
    pub vault_id: String,
    pub chunk_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<ChunkData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgVocabularyData {
    pub terms: Vec<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgVocabularyMutation {
    pub action: MutationAction,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<OrgVocabularyData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgAcronymEntry {
    pub acronym: String,
    pub expansion: String,
    pub created_by: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgAcronymsData {
    pub entries: Vec<OrgAcronymEntry>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgAcronymsMutation {
    pub action: MutationAction,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<OrgAcronymsData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultData {
    pub name: String,
    pub org_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_stages: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_domain_rules: Option<serde_json::Value>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultMutation {
    pub action: MutationAction,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<VaultData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceData {
    pub name: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceMutation {
    pub action: MutationAction,
    pub vault_id: String,
    pub source_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<SourceData>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

// ============================================================================
// Type Aliases for Clarity
// ============================================================================

pub type AccountMutation = Mutation<AccountData>;
pub type SessionMutation = Mutation<SessionData>;
pub type AccountNoteMutation = Mutation<AccountNoteData>;
pub type AccountCommentMutation = Mutation<AccountCommentData>;
pub type AccountTaskMutation = Mutation<AccountTaskData>;
pub type AccountStageTransitionMutation = Mutation<AccountStageTransitionData>;
pub type SessionNoteMutation = Mutation<SessionNoteData>;
pub type TranscriptionMutation = Mutation<TranscriptionData>;
pub type PinnedResourceMutation = Mutation<PinnedResourceData>;
pub type TalkTrackMutation = Mutation<TalkTrackData>;
pub type PersonMutation = Mutation<PersonData>;
pub type AccountPersonMutation = Mutation<AccountPersonData>;
pub type SessionPersonMutation = Mutation<SessionPersonData>;

// Presence
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceUser {
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    pub connections: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultCatchUp {
    pub vault_id: String,
    pub since_seq: i64,
}

// ============================================================================
// Vault Access Events (user-scoped, server -> client)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultAccessChangeAction {
    Added,
    Removed,
    Updated,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultAccessChangedEvent {
    pub action: VaultAccessChangeAction,
    pub vault_id: String,
    #[serde(default)]
    pub vault_name: Option<String>,
    #[serde(default)]
    pub actor_email: Option<String>,
    #[serde(default)]
    pub entity_type: Option<String>,
    #[serde(default)]
    pub entity_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}

// ============================================================================
// Wire Protocol Messages
// ============================================================================

/// Messages sent between client and server over WebSocket
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SyncMessage {
    // === Connection Management ===
    /// Authenticate with access token (first message after connect)
    Auth {
        token: String,
    },
    /// Authentication successful
    AuthOk {
        email: String,
    },
    /// Authentication failed
    AuthError {
        message: String,
    },
    /// Connection established (server sends connection ID)
    Connected {
        connection_id: String,
    },
    /// Ping to keep connection alive
    Ping,
    /// Pong response
    Pong,

    // === Vault Subscriptions ===
    /// Subscribe to a vault's updates
    Subscribe {
        vault_id: String,
    },
    /// Unsubscribe from a vault
    Unsubscribe {
        vault_id: String,
    },
    /// Subscription confirmed
    Subscribed {
        vault_id: String,
    },

    // === Presence ===
    /// Current presence state for a vault view
    Presence {
        vault_id: String,
        view_id: String,
        users: Vec<PresenceUser>,
    },
    /// Update the current view for presence tracking (client -> server)
    PresenceUpdate {
        vault_id: String,
        view_id: String,
    },

    // === Calendar ===
    /// Calendar changed (server -> client)
    CalendarChanged,

    // === Catch-up ===
    /// Request missed mutations since a sequence (client -> server)
    CatchUp {
        user_since_seq: i64,
        vaults: Vec<VaultCatchUp>,
    },

    // === Entity Mutations (user-scoped) ===
    Account(AccountMutation),
    Session(SessionMutation),
    AccountNote(AccountNoteMutation),
    AccountComment(AccountCommentMutation),
    AccountTask(AccountTaskMutation),
    AccountStageTransition(AccountStageTransitionMutation),
    SessionNote(SessionNoteMutation),
    Transcription(TranscriptionMutation),
    PinnedResource(PinnedResourceMutation),
    TalkTrack(TalkTrackMutation),

    // === People Mutations (vault-scoped, propagates to all vault subscribers) ===
    Person(PersonMutation),
    AccountPerson(AccountPersonMutation),
    SessionPerson(SessionPersonMutation),

    // === Vault Mutations (vault-scoped, HTTP-preferred for large data) ===
    Chunk(ChunkMutation),

    // === Vault Terms Mutations (vault-scoped) ===
    VaultVocabulary(OrgVocabularyMutation),
    VaultAcronyms(OrgAcronymsMutation),

    // === Vault Metadata ===
    Vault(VaultMutation),
    Source(SourceMutation),

    // === Vault Access (user-scoped, server -> client) ===
    VaultAccessChanged(VaultAccessChangedEvent),

    // Authored by the server only. Contains no child data (session visibility is per user).
    AccountMerged {
        redirect: AccountMerge,
        account: AccountData,
        server_seq: i64,
    },

    // === App Updates (broadcast to everyone, server -> client) ===
    /// A new desktop app release is available on the update channel.
    UpdateAvailable {
        version: String,
        notes: Option<String>,
        url: Option<String>,
    },
}

impl SyncMessage {
    /// Get a human-readable description for logging
    pub fn description(&self) -> String {
        match self {
            SyncMessage::Auth { .. } => "Auth".to_string(),
            SyncMessage::AuthOk { email, .. } => format!("AuthOk({})", email),
            SyncMessage::AuthError { message } => format!("AuthError({})", message),
            SyncMessage::Connected { connection_id } => format!("Connected({})", connection_id),
            SyncMessage::Ping => "Ping".to_string(),
            SyncMessage::Pong => "Pong".to_string(),
            SyncMessage::Subscribe { vault_id } => format!("Subscribe({})", vault_id),
            SyncMessage::Unsubscribe { vault_id } => format!("Unsubscribe({})", vault_id),
            SyncMessage::Subscribed { vault_id } => format!("Subscribed({})", vault_id),
            SyncMessage::Presence {
                vault_id,
                view_id,
                users,
            } => format!("Presence({}, {}, {})", vault_id, view_id, users.len()),
            SyncMessage::PresenceUpdate { vault_id, view_id } => {
                format!("PresenceUpdate({}, {})", vault_id, view_id)
            }
            SyncMessage::CalendarChanged => "CalendarChanged".to_string(),
            SyncMessage::CatchUp {
                user_since_seq,
                vaults,
            } => format!(
                "CatchUp(user_since_seq={}, vaults={})",
                user_since_seq,
                vaults.len()
            ),
            SyncMessage::Account(m) => format!("Account({:?}, {})", m.action, m.id),
            SyncMessage::Session(m) => format!("Session({:?}, {})", m.action, m.id),
            SyncMessage::AccountNote(m) => format!("AccountNote({:?}, {})", m.action, m.id),
            SyncMessage::AccountComment(m) => format!("AccountComment({:?}, {})", m.action, m.id),
            SyncMessage::AccountTask(m) => format!("AccountTask({:?}, {})", m.action, m.id),
            SyncMessage::AccountStageTransition(m) => {
                format!("AccountStageTransition({:?}, {})", m.action, m.id)
            }
            SyncMessage::SessionNote(m) => format!("SessionNote({:?}, {})", m.action, m.id),
            SyncMessage::Transcription(m) => format!("Transcription({:?}, {})", m.action, m.id),
            SyncMessage::PinnedResource(m) => {
                format!("PinnedResource({:?}, {})", m.action, m.id)
            }
            SyncMessage::TalkTrack(m) => format!("TalkTrack({:?}, {})", m.action, m.id),
            SyncMessage::Person(m) => format!("Person({:?}, {})", m.action, m.id),
            SyncMessage::AccountPerson(m) => format!("AccountPerson({:?}, {})", m.action, m.id),
            SyncMessage::SessionPerson(m) => format!("SessionPerson({:?}, {})", m.action, m.id),
            SyncMessage::Chunk(m) => format!(
                "Chunk({:?}, vault={}, chunk={})",
                m.action, m.vault_id, m.chunk_id
            ),
            SyncMessage::VaultVocabulary(m) => format!(
                "VaultVocabulary({:?}, org={}, vault={})",
                m.action,
                m.org_id,
                m.vault_id.clone().unwrap_or_default()
            ),
            SyncMessage::VaultAcronyms(m) => format!(
                "VaultAcronyms({:?}, org={}, vault={})",
                m.action,
                m.org_id,
                m.vault_id.clone().unwrap_or_default()
            ),
            SyncMessage::Vault(m) => format!("Vault({:?}, {})", m.action, m.id),
            SyncMessage::Source(m) => {
                format!(
                    "Source({:?}, vault={}, source={})",
                    m.action, m.vault_id, m.source_id
                )
            }
            SyncMessage::VaultAccessChanged(e) => {
                format!("VaultAccessChanged({:?}, {})", e.action, e.vault_id)
            }
            SyncMessage::AccountMerged { redirect, .. } => {
                format!("AccountMerged({})", redirect.source_id)
            }
            SyncMessage::UpdateAvailable { version, .. } => {
                format!("UpdateAvailable({})", version)
            }
        }
    }

    /// Fill client-side mutation metadata (best-effort) for outgoing mutations.
    ///
    /// This is intentionally "only fill if missing" so callers can explicitly
    /// set values and have them preserved.
    pub fn fill_client_meta(&mut self, meta: &ClientMutationMeta) {
        fn fill_generic<T>(mutation: &mut Mutation<T>, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        fn fill_chunk(mutation: &mut ChunkMutation, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        fn fill_vocab(mutation: &mut OrgVocabularyMutation, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        fn fill_acronyms(mutation: &mut OrgAcronymsMutation, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        fn fill_vault(mutation: &mut VaultMutation, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        fn fill_source(mutation: &mut SourceMutation, meta: &ClientMutationMeta) {
            if mutation.mutation_id.is_none() {
                mutation.mutation_id = meta.mutation_id.clone();
            }
            if mutation.device_id.is_none() {
                mutation.device_id = meta.device_id.clone();
            }
            if mutation.client_ts.is_none() {
                mutation.client_ts = meta.client_ts;
            }
            if mutation.origin_connection_id.is_none() {
                mutation.origin_connection_id = meta.origin_connection_id.clone();
            }
        }

        match self {
            SyncMessage::Account(m) => fill_generic(m, meta),
            SyncMessage::Session(m) => fill_generic(m, meta),
            SyncMessage::AccountNote(m) => fill_generic(m, meta),
            SyncMessage::AccountComment(m) => fill_generic(m, meta),
            SyncMessage::AccountTask(m) => fill_generic(m, meta),
            SyncMessage::AccountStageTransition(m) => fill_generic(m, meta),
            SyncMessage::SessionNote(m) => fill_generic(m, meta),
            SyncMessage::Transcription(m) => fill_generic(m, meta),
            SyncMessage::PinnedResource(m) => fill_generic(m, meta),
            SyncMessage::TalkTrack(m) => fill_generic(m, meta),
            SyncMessage::Person(m) => fill_generic(m, meta),
            SyncMessage::AccountPerson(m) => fill_generic(m, meta),
            SyncMessage::SessionPerson(m) => fill_generic(m, meta),
            SyncMessage::Chunk(m) => fill_chunk(m, meta),
            SyncMessage::VaultVocabulary(m) => fill_vocab(m, meta),
            SyncMessage::VaultAcronyms(m) => fill_acronyms(m, meta),
            SyncMessage::Vault(m) => fill_vault(m, meta),
            SyncMessage::Source(m) => fill_source(m, meta),
            _ => {}
        }
    }

    /// Get the server-assigned sequence number for mutation messages.
    pub fn server_seq(&self) -> Option<i64> {
        match self {
            SyncMessage::Account(m) => m.server_seq,
            SyncMessage::Session(m) => m.server_seq,
            SyncMessage::AccountNote(m) => m.server_seq,
            SyncMessage::AccountComment(m) => m.server_seq,
            SyncMessage::AccountTask(m) => m.server_seq,
            SyncMessage::AccountStageTransition(m) => m.server_seq,
            SyncMessage::SessionNote(m) => m.server_seq,
            SyncMessage::Transcription(m) => m.server_seq,
            SyncMessage::PinnedResource(m) => m.server_seq,
            SyncMessage::TalkTrack(m) => m.server_seq,
            SyncMessage::Person(m) => m.server_seq,
            SyncMessage::AccountPerson(m) => m.server_seq,
            SyncMessage::SessionPerson(m) => m.server_seq,
            SyncMessage::Chunk(m) => m.server_seq,
            SyncMessage::VaultVocabulary(m) => m.server_seq,
            SyncMessage::VaultAcronyms(m) => m.server_seq,
            SyncMessage::Vault(m) => m.server_seq,
            SyncMessage::Source(m) => m.server_seq,
            SyncMessage::AccountMerged { server_seq, .. } => Some(*server_seq),
            SyncMessage::VaultAccessChanged(e) => e.server_seq,
            _ => None,
        }
    }

    pub fn account_parent_mut(&mut self) -> Option<&mut String> {
        match self {
            Self::AccountNote(m) => Some(&mut m.data.as_mut()?.account_id),
            Self::AccountComment(m) => Some(&mut m.data.as_mut()?.account_id),
            Self::AccountTask(m) => Some(&mut m.data.as_mut()?.account_id),
            Self::AccountPerson(m) => Some(&mut m.data.as_mut()?.account_id),
            Self::AccountStageTransition(m) => Some(&mut m.data.as_mut()?.account_id),
            Self::Session(m) => m.data.as_mut()?.account_id.as_mut(),
            Self::PinnedResource(m) => m.data.as_mut()?.account_id.as_mut(),
            _ => None,
        }
    }

    /// Get the originating device_id for mutation messages.
    pub fn device_id(&self) -> Option<&str> {
        match self {
            SyncMessage::Account(m) => m.device_id.as_deref(),
            SyncMessage::Session(m) => m.device_id.as_deref(),
            SyncMessage::AccountNote(m) => m.device_id.as_deref(),
            SyncMessage::AccountComment(m) => m.device_id.as_deref(),
            SyncMessage::AccountTask(m) => m.device_id.as_deref(),
            SyncMessage::AccountStageTransition(m) => m.device_id.as_deref(),
            SyncMessage::SessionNote(m) => m.device_id.as_deref(),
            SyncMessage::Transcription(m) => m.device_id.as_deref(),
            SyncMessage::PinnedResource(m) => m.device_id.as_deref(),
            SyncMessage::TalkTrack(m) => m.device_id.as_deref(),
            SyncMessage::Person(m) => m.device_id.as_deref(),
            SyncMessage::AccountPerson(m) => m.device_id.as_deref(),
            SyncMessage::SessionPerson(m) => m.device_id.as_deref(),
            SyncMessage::Chunk(m) => m.device_id.as_deref(),
            SyncMessage::VaultVocabulary(m) => m.device_id.as_deref(),
            SyncMessage::VaultAcronyms(m) => m.device_id.as_deref(),
            SyncMessage::Vault(m) => m.device_id.as_deref(),
            SyncMessage::Source(m) => m.device_id.as_deref(),
            _ => None,
        }
    }

    /// Stable client-generated idempotency key for mutation messages.
    pub fn mutation_id(&self) -> Option<&str> {
        match self {
            SyncMessage::Account(m) => m.mutation_id.as_deref(),
            SyncMessage::Session(m) => m.mutation_id.as_deref(),
            SyncMessage::AccountNote(m) => m.mutation_id.as_deref(),
            SyncMessage::AccountComment(m) => m.mutation_id.as_deref(),
            SyncMessage::AccountTask(m) => m.mutation_id.as_deref(),
            SyncMessage::AccountStageTransition(m) => m.mutation_id.as_deref(),
            SyncMessage::SessionNote(m) => m.mutation_id.as_deref(),
            SyncMessage::Transcription(m) => m.mutation_id.as_deref(),
            SyncMessage::PinnedResource(m) => m.mutation_id.as_deref(),
            SyncMessage::TalkTrack(m) => m.mutation_id.as_deref(),
            SyncMessage::Person(m) => m.mutation_id.as_deref(),
            SyncMessage::AccountPerson(m) => m.mutation_id.as_deref(),
            SyncMessage::SessionPerson(m) => m.mutation_id.as_deref(),
            SyncMessage::Chunk(m) => m.mutation_id.as_deref(),
            SyncMessage::VaultVocabulary(m) => m.mutation_id.as_deref(),
            SyncMessage::VaultAcronyms(m) => m.mutation_id.as_deref(),
            SyncMessage::Vault(m) => m.mutation_id.as_deref(),
            SyncMessage::Source(m) => m.mutation_id.as_deref(),
            _ => None,
        }
    }

    /// Get the originating websocket connection id for mutation messages.
    ///
    /// This is the most reliable way to detect "echo" messages (the server will
    /// set this to the sender's connection_id). Unlike device_id, it cannot be
    /// accidentally shared across machines via migration/backup.
    pub fn origin_connection_id(&self) -> Option<&str> {
        match self {
            SyncMessage::Account(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Session(m) => m.origin_connection_id.as_deref(),
            SyncMessage::AccountNote(m) => m.origin_connection_id.as_deref(),
            SyncMessage::AccountComment(m) => m.origin_connection_id.as_deref(),
            SyncMessage::AccountTask(m) => m.origin_connection_id.as_deref(),
            SyncMessage::AccountStageTransition(m) => m.origin_connection_id.as_deref(),
            SyncMessage::SessionNote(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Transcription(m) => m.origin_connection_id.as_deref(),
            SyncMessage::PinnedResource(m) => m.origin_connection_id.as_deref(),
            SyncMessage::TalkTrack(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Person(m) => m.origin_connection_id.as_deref(),
            SyncMessage::AccountPerson(m) => m.origin_connection_id.as_deref(),
            SyncMessage::SessionPerson(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Chunk(m) => m.origin_connection_id.as_deref(),
            SyncMessage::VaultVocabulary(m) => m.origin_connection_id.as_deref(),
            SyncMessage::VaultAcronyms(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Vault(m) => m.origin_connection_id.as_deref(),
            SyncMessage::Source(m) => m.origin_connection_id.as_deref(),
            _ => None,
        }
    }

    /// Check if this is a user-scoped mutation (should be broadcast to user's connections)
    pub fn is_user_mutation(&self) -> bool {
        matches!(
            self,
            SyncMessage::Account(_)
                | SyncMessage::Session(_)
                | SyncMessage::AccountNote(_)
                | SyncMessage::AccountComment(_)
                | SyncMessage::AccountTask(_)
                | SyncMessage::AccountStageTransition(_)
                | SyncMessage::SessionNote(_)
                | SyncMessage::Transcription(_)
                | SyncMessage::PinnedResource(_)
        )
    }

    /// Check if this is a vault-scoped mutation
    pub fn is_vault_mutation(&self) -> bool {
        matches!(
            self,
            SyncMessage::Chunk(_)
                | SyncMessage::Vault(_)
                | SyncMessage::Source(_)
                | SyncMessage::VaultVocabulary(_)
                | SyncMessage::VaultAcronyms(_)
                | SyncMessage::TalkTrack(_)
                | SyncMessage::Person(_)
                | SyncMessage::AccountPerson(_)
                | SyncMessage::SessionPerson(_)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_domain_account_id_matches_server_calendar_identity() {
        assert_eq!(
            stable_domain_account_id(
                "00000000-0000-4000-8000-000000000001",
                "account.example.org",
            ),
            Some("cal_acct_0955b12ef73b9647643b3df089c7eddf".to_string())
        );
    }

    #[test]
    fn stable_domain_account_id_normalizes_manual_domain_input() {
        let expected = stable_domain_account_id("vault-1", "example.com");
        assert_eq!(
            stable_domain_account_id(" VAULT-1 ", "https://www.Example.com/path/"),
            expected
        );
        assert_eq!(
            stable_domain_account_id("vault-1", "example.com, second.example"),
            expected
        );
    }

    #[test]
    fn test_description_and_scoping_flags() {
        let mutation = AccountMutation {
            action: MutationAction::Create,
            id: "acc-1".to_string(),
            data: Some(AccountData {
                name: "Acme".to_string(),
                slug: "acme".to_string(),
                domain: None,
                industry: None,
                stage: None,
                disqualified_reason: None,
                estimated_deal_size: None,
                priority: None,
                people_overrides: None,
                custom_properties: None,
                assignees: vec![],
                vault_id: Some("v".to_string()),
                created_at: 1,
                updated_at: 2,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        };

        let msg = SyncMessage::Account(mutation);
        assert!(msg.description().contains("Account"));
        assert!(msg.is_user_mutation());
        assert!(!msg.is_vault_mutation());

        let chunk = SyncMessage::Chunk(ChunkMutation {
            action: MutationAction::Update,
            vault_id: "v".to_string(),
            chunk_id: "c".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        assert!(chunk.is_vault_mutation());
        assert!(!chunk.is_user_mutation());

        let task = SyncMessage::AccountTask(AccountTaskMutation {
            action: MutationAction::Create,
            id: "task-1".to_string(),
            data: Some(AccountTaskData {
                vault_id: "vault-1".to_string(),
                account_id: "acc-1".to_string(),
                title: "Follow up".to_string(),
                details: Some("Send summary".to_string()),
                due_date: Some("2026-03-25".to_string()),
                status: "todo".to_string(),
                completed: false,
                assignees: vec![],
                crdt_state: None,
                created_at: 1,
                updated_at: 2,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        assert!(task.description().contains("AccountTask"));
        assert!(task.is_user_mutation());
        assert!(!task.is_vault_mutation());
    }

    #[test]
    fn test_fill_client_meta_for_account_task() {
        let mut msg = SyncMessage::AccountTask(AccountTaskMutation {
            action: MutationAction::Update,
            id: "task-2".to_string(),
            data: Some(AccountTaskData {
                vault_id: "vault-2".to_string(),
                account_id: "acc-2".to_string(),
                title: "Prepare notes".to_string(),
                details: None,
                due_date: None,
                status: "in_progress".to_string(),
                completed: false,
                assignees: vec![],
                crdt_state: None,
                created_at: 10,
                updated_at: 20,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });

        msg.fill_client_meta(&ClientMutationMeta {
            mutation_id: Some("mut-1".to_string()),
            device_id: Some("dev-1".to_string()),
            client_ts: Some(123),
            origin_connection_id: Some("conn-1".to_string()),
        });

        match msg {
            SyncMessage::AccountTask(m) => {
                assert_eq!(m.mutation_id.as_deref(), Some("mut-1"));
                assert_eq!(m.device_id.as_deref(), Some("dev-1"));
                assert_eq!(m.client_ts, Some(123));
                assert_eq!(m.origin_connection_id.as_deref(), Some("conn-1"));
            }
            _ => panic!("unexpected message variant"),
        }
    }

    #[test]
    fn test_upsert_action_rejected_for_account_task() {
        let json = r#"{"type":"account_task","action":"upsert","id":"t-1","data":{"account_id":"a-1","title":"x","status":"todo","completed":false,"assignees":[],"created_at":1,"updated_at":2}}"#;
        let result = serde_json::from_str::<SyncMessage>(json);
        assert!(
            result.is_err(),
            "upsert should not deserialize for account_task"
        );
    }

    #[test]
    fn test_upsert_action_rejected_for_account_note() {
        let json = r#"{"type":"account_note","action":"upsert","id":"n-1","data":{"account_id":"a-1","content":"x","created_at":1,"updated_at":2}}"#;
        let result = serde_json::from_str::<SyncMessage>(json);
        assert!(
            result.is_err(),
            "upsert should not deserialize for account_note"
        );
    }

    #[test]
    fn test_upsert_action_rejected_for_account_comment() {
        let json = r#"{"type":"account_comment","action":"upsert","id":"c-1","data":{"account_id":"a-1","content":"x","created_at":1,"updated_at":2}}"#;
        let result = serde_json::from_str::<SyncMessage>(json);
        assert!(
            result.is_err(),
            "upsert should not deserialize for account_comment"
        );
    }

    #[test]
    fn test_upsert_action_rejected_for_talk_track() {
        let json = r#"{"type":"talk_track","action":"upsert","id":"tt-1","data":{"title":"x","content":"","sort_order":0,"created_at":1,"updated_at":2}}"#;
        let result = serde_json::from_str::<SyncMessage>(json);
        assert!(
            result.is_err(),
            "upsert should not deserialize for talk_track"
        );
    }

    #[test]
    fn test_valid_actions_accepted_for_account_task() {
        let create_json = r#"{"type":"account_task","action":"create","id":"t-1","data":{"account_id":"a-1","title":"x","status":"todo","completed":false,"assignees":[],"created_at":1,"updated_at":2}}"#;
        let update_json = r#"{"type":"account_task","action":"update","id":"t-1","data":{"account_id":"a-1","title":"x","status":"todo","completed":false,"assignees":[],"created_at":1,"updated_at":2}}"#;
        let delete_json = r#"{"type":"account_task","action":"delete","id":"t-1"}"#;

        assert!(
            serde_json::from_str::<SyncMessage>(create_json).is_ok(),
            "create should be valid"
        );
        assert!(
            serde_json::from_str::<SyncMessage>(update_json).is_ok(),
            "update should be valid"
        );
        assert!(
            serde_json::from_str::<SyncMessage>(delete_json).is_ok(),
            "delete should be valid"
        );
    }

    #[test]
    fn test_unknown_action_rejected_for_all_entities() {
        let entities = vec![
            (
                "account_task",
                r#"{"type":"account_task","action":"merge","id":"t-1","data":{"account_id":"a-1","title":"x","status":"todo","completed":false,"assignees":[],"created_at":1,"updated_at":2}}"#,
            ),
            (
                "account_note",
                r#"{"type":"account_note","action":"sync","id":"n-1","data":{"account_id":"a-1","content":"x","created_at":1,"updated_at":2}}"#,
            ),
            (
                "account_comment",
                r#"{"type":"account_comment","action":"patch","id":"c-1","data":{"account_id":"a-1","content":"x","created_at":1,"updated_at":2}}"#,
            ),
            (
                "talk_track",
                r#"{"type":"talk_track","action":"replace","id":"tt-1","data":{"title":"x","content":"","sort_order":0,"created_at":1,"updated_at":2}}"#,
            ),
        ];
        for (entity, json) in entities {
            let result = serde_json::from_str::<SyncMessage>(json);
            assert!(
                result.is_err(),
                "unknown action should be rejected for {}",
                entity
            );
        }
    }
}
