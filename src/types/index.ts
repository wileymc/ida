export interface AudioStatus {
  is_capturing: boolean;
  device_name: string;
  audio_level: number;
  audio_source: string;
}

export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
  confidence: number;
  word_is_final: boolean;
  speaker?: string;
}

export interface TranscriptTurn {
  id: number;
  speaker: string;
  alignmentSpeaker?: string;
  text: string;
  timestamp: Date;
  turnOrder?: number;
  streamInstanceId?: number;
  isPartial?: boolean;
  words?: TranscriptWord[];
  turnIsFormatted?: boolean;
  endOfTurn?: boolean;
}

export interface UserInfo {
  email: string;
  name: string;
  username?: string | null;
  role?: string | null;
  picture: string;
}

export interface PresenceUser {
  email: string;
  name: string;
  picture?: string | null;
  connections: number;
}

export interface OrgUser {
  email: string;
  name: string;
  username?: string | null;
  picture?: string | null;
  can_read: boolean;
  can_write: boolean;
  can_admin: boolean;
}

export interface ActiveProfile {
  email: string;
  profile_dir: string;
  updated_at: number;
}

export interface ProfileAccount {
  email: string;
  name: string;
  picture: string;
  updated_at: number;
  is_active: boolean;
}

export interface VectorDbStats {
  total_chunks: number;
  total_files: number;
  is_indexed: boolean;
}

export interface DocumentSource {
  title: string;
  heading: string;
  url?: string;
  score: number;
}

export interface Recommendation {
  text: string;
  sources: DocumentSource[];
}

export interface LogEntry {
  timestamp: string;
  type: "info" | "error" | "transcription";
  message: string;
}

export type ConversationItem =
  | {
      type: "recommendation";
      id: number;
      content: string;
      sources: DocumentSource[];
      timestamp: string;
    }
  | { type: "user"; id: number; content: string; timestamp: string }
  | { type: "assistant"; id: number; content: string; timestamp: string };

export interface PinnedResource {
  id: string;
  type: "recommendation" | "source" | "transcript" | "file";
  title: string;
  content: string;
  url?: string;
  timestamp: string;
  conversationId?: number;
}

// Pinned resource from backend (persisted)
export interface PersistedPinnedResource {
  id: string;
  resource_type: string;
  title: string;
  content: string;
  url?: string;
  timestamp: number;
}

// Pinned resource with session info for account view
export interface PinnedResourceWithSession {
  id: string;
  resource_type: string;
  title: string;
  content: string;
  url?: string;
  timestamp: number;
  session_id: NullableEntityId;  // null for account-level pins
  session_title: string | null;
  calendar_event_summary: string | null;
  session_created_at: number;
}

export type EntityId = number | string;
export type NullableEntityId = EntityId | null;

export interface Session {
  id: EntityId;
  cloud_id?: string | null;
  title: string | null;
  slug: string | null;
  created_at: number;
  ended_at: number | null;
  total_duration: number | null;
  metadata: string | null;
  calendar_event_id: string | null;
  calendar_event_status?: string | null;
  calendar_event_summary: string | null;
  calendar_event_start: string | null;
  calendar_event_end: string | null;
  meeting_class: "internal" | "partner" | "external" | null;
  account_id: NullableEntityId;
  account_name: string | null;
  vault_id: string | null;
  owner_email: string | null;
  updated_at: number;
}

export interface SessionPageResult {
  sessions: Session[];
  session_ids_with_notes?: string[];
  total_count: number;
  unfiltered_count: number;
  has_more: boolean;
}

export interface ProspectPageResult {
  prospects: AccountSummary[];
  total_count: number;
  unfiltered_count: number;
  has_more: boolean;
}

// Canonical identifier used in session routes and deep links.
export type SessionRouteId = string;

// Minimal session shape needed for route resolution and URL hydration.
export interface SessionRouteRecord {
  id: SessionRouteId | EntityId;
  cloud_id?: string | null;
  slug: string | null;
}

// Account Types
export type AccountStage = string;
export type AccountPriority = "Urgent" | "High" | "Medium" | "Low";

export const ACCOUNT_PRIORITIES: AccountPriority[] = ["Urgent", "High", "Medium", "Low"];

export const PRIORITY_CONFIG: Record<AccountPriority, { color: string; label: string }> = {
  Urgent: { color: "#ef4444", label: "Urgent" },
  High: { color: "#f97316", label: "High" },
  Medium: { color: "#eab308", label: "Medium" },
  Low: { color: "#3b82f6", label: "Low" },
};

export interface StageConfig {
  name: string;
  color: string;
  icon: string;
}

export interface Account {
  id: EntityId;
  slug?: string | null;
  name: string;
  domain: string | null;
  industry: string | null;
  stage: string | null;
  stage_entered_at: number | null;
  disqualified_reason: string | null;
  estimated_deal_size: number | null;
  priority: string | null;
  // JSON string (Record<email, { name?: string; role?: string }>) persisted via sync engine
  people_overrides: string | null;
  // JSON string (Array<{ id: string; key: string; value: string }>) persisted via sync engine
  custom_properties: string | null;
  vault_id: string | null;
  assignees: string[];
  created_at: number;
  updated_at: number;
}

export interface AccountEmailPreview {
  id: string;
  thread_id: string;
  direction: "incoming" | "outgoing";
  subject: string;
  from_name: string | null;
  from_email: string;
  to_emails: string[];
  sent_at: number;
  body_preview: string;
  gmail_url: string;
  cc_emails?: string[];
  body_text?: string | null;
  body_markdown?: string | null;
  original_text?: string | null;
  attachments?: string[];
  attachment_import_error?: string | null;
  inline_images?: AccountEmailInlineImage[];
}

export interface AccountEmailInlineImage {
  attachment_id: string;
  content_id: string;
  file_name: string;
  content_type: string;
  alt_text: string;
}

export interface AccountEmailInlineImageData {
  file_name: string;
  content_type: string;
  data_base64: string;
}

export interface AccountEmailPage {
  messages: AccountEmailPreview[];
  next_page_token: string | null;
  failed_thread_ids: string[];
  sync_error?: string | null;
}

export interface AccountStageTransition {
  id: EntityId;
  account_id: EntityId;
  from_stage: string | null;
  to_stage: string | null;
  transitioned_at: number;
}

export interface AccountNote {
  id: number;
  account_id: EntityId;
  title: string | null;
  content: string;
  created_at: number;
  updated_at: number;
}

export interface AccountTask {
  id: number;
  account_id: NullableEntityId;
  title: string;
  details: string | null;
  due_date: string | null;
  status: "backlog" | "todo" | "in_progress" | "done" | "canceled";
  completed: boolean;
  assignees: string[];
  crdt_state?: string | null;
  created_at: number;
  updated_at: number;
}

export interface AccountTaskWithAccount extends AccountTask {
  account_name: string;
}

export interface TaskPageResult {
  tasks: AccountTaskWithAccount[];
  total_count: number;
  has_more: boolean;
}

export interface AccountComment {
  id: EntityId;
  account_id: EntityId;
  parent_id: NullableEntityId;
  author_email: string | null;
  content: string;
  created_at: number;
  updated_at: number;
}

export interface SessionNoteWithSession {
  note_id: EntityId;
  session_id: EntityId;
  session_title: string | null;
  session_created_at: number;
  calendar_event_summary: string | null;
  note_content: string;
  note_updated_at: number;
}

export interface AccountSummary {
  account: Account;
  session_count: number;
  total_duration: number;
  last_session_at: number | null;
  next_session_at: number | null;
  next_session_status?: string | null;
}

export interface AccountParent {
  id: number;
  parent_account_id: EntityId;
  member_account_id: EntityId;
  created_at: number;
}

// ============================================================================
// First-class People model
// ============================================================================

/** Canonical vault-scoped person identity record */
export interface Person {
  id: string;
  vault_id: string;
  /** Normalized (lowercase, trimmed) email — primary identity key within the vault */
  canonical_email: string;
  person_identity?: string | null;
  name: string | null;
  title: string | null;
  is_internal: boolean;
  internal_user_email: string | null;
  created_at: number;
  updated_at: number;
}

/** Account-context link for a specific account */
export interface AccountPerson {
  id: string;
  vault_id: string;
  account_id: string;
  person_id: string;
  override_role: string | null;
  created_at: number;
  updated_at: number;
}

/** Session participant record */
export interface SessionPerson {
  id: string;
  vault_id: string;
  session_id: string;
  person_id: string;
  response_status: string | null;
  is_self: boolean;
  attendees_omitted: boolean;
  source_event_id: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Denormalized record returned by get_account_people command.
 * Merges vault_account_people + vault_people in a single row.
 */
export interface AccountPersonRecord {
  id: string;
  vault_id: string;
  account_id: string;
  person_id: string;
  /** Canonical (lowercase, trimmed) email from the Person record */
  canonical_email: string;
  person_identity?: string | null;
  person_name: string | null;
  person_title: string | null;
  is_internal: boolean;
  internal_user_email: string | null;
  override_role: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Denormalized record returned by get_session_people command.
 * Merges vault_session_people + vault_people in a single row.
 */
export interface SessionPersonRecord {
  id: string;
  vault_id: string;
  session_id: string;
  person_id: string;
  canonical_email: string;
  person_identity?: string | null;
  person_name: string | null;
  person_title: string | null;
  is_internal: boolean;
  response_status: string | null;
  is_self: boolean;
  attendees_omitted: boolean;
  source_event_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Fully resolved person for display: merges Person + AccountPerson override + OrgUser picture */
export interface ResolvedPerson {
  person: Person;
  account_person: AccountPerson | null;
  /** Effective display name: account override > person.name > email-derived */
  display_name: string;
  /** Effective role: account override > person.title */
  display_role: string | null;
  /** Profile picture URL when is_internal and picture is available from workspace */
  picture_url: string | null;
}

export interface CalendarAttendee {
  email: string;
  display_name?: string;
  role?: string;
}

export interface CalendarEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  html_link: string;
  hangout_link?: string;
  attendees: CalendarAttendee[];
  attendees_omitted?: boolean;
}

// Chat model selection - trade-off between quality, speed, and reasoning
export type ChatModel = "Quality" | "Speed";

// Documentation Source Types
export interface DocumentationSource {
  id: string;
  source_type: "url" | "folder" | "paste" | "cloud" | "google-doc";
  name: string;
  url?: string;
  file_path?: string;
  chunk_count: number;
  created_at: number;
  updated_at: number;
  synced_to_cloud: boolean;
  org_id?: string;
  status: "ready" | "indexing" | "error";
  is_cloud_source: boolean; // true if pulled from cloud, false if indexed locally
  created_by?: string; // email of user who created this source
  folder?: string; // folder/category for organizing sources
  excluded_paths?: string[]; // paths/directories excluded from recommendations and chat
}

export interface DocumentChunk {
  id: string;
  file_path: string;
  url?: string;
  title: string;
  heading: string;
  content: string;
  chunk_index: number;
}

export interface VaultSearchResult {
  chunk_id: string;
  file_path: string;
  title: string;
  heading: string;
  content: string;
  url?: string;
  source_id: string;
  source_name: string;
  source_type: string;
  rank: number;
}

export interface DeleteSourceResult {
  source_id: string;
  chunks_deleted: number;
}

export interface RefreshCheckResult {
  needs_refresh: boolean;
  files_changed: number;
  files_deleted: number;
  files_added: number;
}

export interface CloudSourceSummary {
  source_id: string;
  source_name: string;
  source_type: string;
  chunk_count: number;
  created_at: number;
  updated_at: number;
  created_by?: string;
}

export interface SourceDownloadResult {
  source_id: string;
  chunks_inserted: number;
  total_chunks: number;
}

export interface PendingSource {
  source_id: string;
  source_name: string;
  source_type: string;
  pending_count: number;
  completed_count: number;
  total_count?: number;
  vault_id?: string;
  vault_name?: string;
}

export interface ClearDocumentationResult {
  sources_deleted: number;
  chunks_deleted: number;
}

// ============================================================================
// Vault Types
// ============================================================================

export interface VaultStats {
  source_count: number;
  chunk_count: number;
  total_size_bytes: number;
}

export interface Vault {
  id: string;
  name: string;
  slug?: string | null;
  description?: string;
  creator_domain?: string;
  logo_url?: string;
  path: string;
  created_at: number;
  updated_at: number;
  /** Optional organization ID for cloud sync (personal vaults can sync without an org) */
  org_id?: string;
  /** Whether cloud sync is enabled for this vault */
  sync_enabled: boolean;
  stats: VaultStats;
}

/** Cloud vault info returned from sync server */
export interface CloudVaultInfo {
  vault_id: string;
  name: string;
  slug?: string;
  logo_url?: string;
  fiscal_year_config?: {
    enabled: boolean;
    start_month: number;
    start_day: number;
  } | null;
  account_stages?: unknown | null;
  calendar_domain_rules?: {
    partner_domains: string[];
    ignored_domains?: string[];
  } | null;
  owner_email: string;
  org_id?: string;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

export interface VaultUpdate {
  name?: string;
  slug?: string;
  description?: string;
  creator_domain?: string;
  logo_url?: string;
  /** Set to org_id to associate with an org, empty string or undefined to clear */
  org_id?: string;
  /** Enable/disable cloud sync for this vault */
  sync_enabled?: boolean;
}

export interface ActiveVault {
  vault_id: string;
  enabled_for_chat: boolean;
  enabled_for_recommendations: boolean;
  priority: number;
}

export interface FiscalYearConfig {
  enabled: boolean;
  start_month: number;
  start_day: number;
}

export interface AccountHandoffConfig {
  include_ai_summary: boolean;
  max_recent_sessions: number;
  max_session_notes: number;
  max_pinned_resources: number;
  max_comments: number;
  summary_prompt_addendum: string;
  markdown_template: string;
}

export interface WorkspaceConfig {
  active_vaults: ActiveVault[];
  fiscal_year_config?: FiscalYearConfig;
  home_coming_up_limit?: number;
  account_stages?: StageConfig[];
  mcp_servers?: Record<string, unknown>;
  account_handoff_config?: AccountHandoffConfig;
  calendar_metrics_config?: {
    include_internal_meetings: boolean;
    include_partner_meetings?: boolean;
    include_external_meetings: boolean;
    include_unaccepted_internal_meetings: boolean;
    include_unaccepted_partner_meetings?: boolean;
    include_unaccepted_external_meetings: boolean;
  };
  calendar_lookahead_config?: {
    include_internal_meetings: boolean;
    include_partner_meetings?: boolean;
    include_external_meetings: boolean;
    include_unaccepted_internal_meetings: boolean;
    include_unaccepted_partner_meetings?: boolean;
    include_unaccepted_external_meetings: boolean;
  };
  calendar_domain_rules?: {
    partner_domains: string[];
    ignored_domains?: string[];
  };
}

export interface RecommendationDiagnosticsVault {
  id: string;
  name: string;
  source_count: number;
  chunk_count: number;
}

export interface RecommendationDiagnostics {
  is_capturing: boolean;
  transcript_word_count: number;
  last_recommendation_word_count: number;
  word_increase_since_last: number;
  seconds_since_last_recommendation: number;
  should_generate_now: boolean;
  last_recommendation_text_len: number;
  last_recommendation_excerpt: string;
  active_vault_ids_for_recommendations: string[];
  active_vaults: RecommendationDiagnosticsVault[];
  total_active_chunks: number;
  docs_base_url_set: boolean;
}

// ============================================================================
// Keyword Trigger Types (for instant FTS recommendations)
// ============================================================================

export interface KeywordTrigger {
  id: string;
  /** Keywords that trigger this rule (e.g., ["google calendar", "gcal"]) */
  keywords: string[];
  /** FTS query to run when triggered (e.g., "google calendar oauth sync") */
  fts_query: string;
  /** Whether this trigger is enabled */
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

/** AI-generated trigger suggestion (not yet saved) */
export interface TriggerSuggestion {
  keywords: string[];
  fts_query: string;
}

// ============================================================================
// Global Search Types
// ============================================================================

export type SearchResultType = "session" | "account" | "account_person" | "transcript" | "note" | "account_note" | "task" | "pinned_resource" | "talk_track" | "research_thread";

export interface SearchResult {
  result_type: SearchResultType;
  id: EntityId;
  title: string;
  subtitle: string;
  content_preview: string;
  timestamp: number;
  // Optional context for navigation
  session_id?: EntityId;
  account_id?: EntityId;
}

export interface GlobalSearchResults {
  sessions: SearchResult[];
  accounts: SearchResult[];
  account_people: SearchResult[];
  transcripts: SearchResult[];
  notes: SearchResult[];
  account_notes: SearchResult[];
  tasks: SearchResult[];
  pinned_resources: SearchResult[];
  talk_tracks: SearchResult[];
  research_threads: SearchResult[];
  total_count: number;
}

// Doc Chat Thread types
export interface DocChatThread {
  id: number;
  title: string;
  created_at: number;
  updated_at: number;
}

export interface DocChatMessage {
  id: number;
  thread_id: number;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

// Talk Track types
export interface TalkTrack {
  id: number | string;
  title: string;
  content: string;
  icon: string | null;
  sort_order: number;
  vault_id: string | null;
  crdt_state?: string | null;
  created_at: number;
  updated_at: number;
}
