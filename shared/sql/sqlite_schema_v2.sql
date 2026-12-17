-- Ida SQLite schema v2 — UUID-native, shared between desktop (rusqlite) and webapp (@sqlite.org/sqlite-wasm + OPFS).
--
-- This is the single source of truth for SQLite DDL. Both clients load it verbatim:
--   desktop: include_str!("../../shared/sql/sqlite_schema_v2.sql") in src-tauri/src/sessions.rs
--   webapp:  import schema from '?raw' in src/lib/sqlitedb.ts
--
-- Rules:
--   • Every entity primary key is TEXT (client-generated UUID v7).
--   • Every syncable table has `cloud_sync_version INTEGER NOT NULL DEFAULT 0`.
--   • vault_id is NOT NULL on every vault-scoped entity (enforced via triggers).
--   • All statements idempotent (CREATE … IF NOT EXISTS) so the file re-runs safely.
--
-- Server (Postgres) DDL lives in server/src/db/migrations.rs and must track this file.

-- ──────────────────────────────────────────────────────────────────────────────
-- Sync bookkeeping
-- ──────────────────────────────────────────────────────────────────────────────

-- Per-entity sync cursors. Replaces desktop's older key/value sync_metadata.
CREATE TABLE IF NOT EXISTS sync_meta (
    entity TEXT PRIMARY KEY,
    last_sync_at INTEGER NOT NULL,
    cursor TEXT
);

-- Durable local outbox for mutations when offline. Local-only; never synced.
-- Uses autoincrement because it's a write-ahead log, not an entity.
CREATE TABLE IF NOT EXISTS mutation_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    -- Immutable normalized auth identity that created this outbox entry.
    -- NULL is reserved for legacy rows, which clients quarantine rather than
    -- guessing an owner after a profile switch.
    owner_context TEXT
);
CREATE INDEX IF NOT EXISTS idx_mutation_queue_created ON mutation_queue(created_at ASC);

-- Deletion tracking for sync. id holds the UUID of the deleted row.
CREATE TABLE IF NOT EXISTS sync_tombstones (
    entity_type TEXT NOT NULL,
    id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    synced INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (entity_type, id)
);

-- ──────────────────────────────────────────────────────────────────────────────
-- Vaults (workspace scoping root)
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS vaults (
    vault_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    slug TEXT,
    logo_url TEXT,
    fiscal_year_config TEXT,
    account_stages TEXT,
    calendar_domain_rules TEXT,
    owner_email TEXT NOT NULL,
    org_id TEXT,
    permission TEXT NOT NULL,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    last_modified INTEGER NOT NULL
);

-- ──────────────────────────────────────────────────────────────────────────────
-- Accounts
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    slug TEXT,
    domain TEXT,
    industry TEXT,
    stage TEXT,
    stage_entered_at INTEGER,
    disqualified_reason TEXT,
    estimated_deal_size INTEGER,       -- stored as cents
    priority TEXT,
    assignees TEXT,
    people_overrides TEXT,
    custom_properties TEXT,
    vault_id TEXT NOT NULL,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_vault ON accounts(vault_id);
CREATE INDEX IF NOT EXISTS idx_accounts_domain ON accounts(domain);
CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_slug_vault
    ON accounts(slug, vault_id)
    WHERE slug IS NOT NULL AND vault_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS accounts_require_vault_id_insert
    BEFORE INSERT ON accounts
    WHEN NEW.vault_id IS NULL OR length(trim(NEW.vault_id)) = 0
    BEGIN SELECT RAISE(ABORT, 'accounts.vault_id is required'); END;

CREATE TRIGGER IF NOT EXISTS accounts_require_vault_id_update
    BEFORE UPDATE ON accounts
    WHEN NEW.vault_id IS NULL OR length(trim(NEW.vault_id)) = 0
    BEGIN SELECT RAISE(ABORT, 'accounts.vault_id is required'); END;

-- Notes scoped to an account.
CREATE TABLE IF NOT EXISTS account_notes (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    title TEXT,
    content TEXT NOT NULL,
    crdt_state TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_account_notes_account ON account_notes(account_id);

-- Threaded comments on an account.
CREATE TABLE IF NOT EXISTS account_comments (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    parent_id TEXT,
    author_email TEXT,
    content TEXT NOT NULL,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (parent_id) REFERENCES account_comments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_account_comments_account ON account_comments(account_id);
CREATE INDEX IF NOT EXISTS idx_account_comments_parent ON account_comments(parent_id);
CREATE INDEX IF NOT EXISTS idx_account_comments_updated ON account_comments(updated_at DESC);

-- First-class tasks attached to an account (or unassigned inbox when account_id NULL).
CREATE TABLE IF NOT EXISTS account_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT,
    account_id TEXT,
    title TEXT NOT NULL,
    details TEXT,
    due_date TEXT,
    status TEXT NOT NULL DEFAULT 'todo',
    completed INTEGER NOT NULL DEFAULT 0,
    assignees TEXT,
    crdt_state TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_account_tasks_account_id ON account_tasks(account_id);
CREATE INDEX IF NOT EXISTS idx_account_tasks_vault_id ON account_tasks(vault_id);
CREATE INDEX IF NOT EXISTS idx_account_tasks_due_date ON account_tasks(due_date);
CREATE INDEX IF NOT EXISTS idx_account_tasks_updated_at ON account_tasks(updated_at);

-- Stage transition history (audit trail; read-only after insert).
CREATE TABLE IF NOT EXISTS account_stage_transitions (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    from_stage TEXT,
    to_stage TEXT,
    transitioned_at INTEGER NOT NULL,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_account_stage_transitions_account ON account_stage_transitions(account_id);
CREATE INDEX IF NOT EXISTS idx_account_stage_transitions_at ON account_stage_transitions(transitioned_at);

-- Parent account hierarchy (agency is the parent, member is the child).
CREATE TABLE IF NOT EXISTS account_agencies (
    id TEXT PRIMARY KEY NOT NULL,
    agency_account_id TEXT NOT NULL,
    member_account_id TEXT NOT NULL,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(agency_account_id, member_account_id),
    FOREIGN KEY (agency_account_id) REFERENCES accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (member_account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

-- ──────────────────────────────────────────────────────────────────────────────
-- Sessions
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT,
    slug TEXT,
    account_id TEXT,
    owner_email TEXT,
    vault_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ended_at INTEGER,
    total_duration INTEGER,
    metadata TEXT,
    calendar_event_id TEXT,
    calendar_event_status TEXT,
    calendar_event_summary TEXT,
    calendar_event_start TEXT,
    calendar_event_end TEXT,
    meeting_class TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_vault ON sessions(vault_id);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_email);
CREATE INDEX IF NOT EXISTS idx_sessions_slug ON sessions(slug);
CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_calendar_event_id
    ON sessions(calendar_event_id)
    WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';
CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_owner_calendar_event
    ON sessions(owner_email, calendar_event_id)
    WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';

CREATE TRIGGER IF NOT EXISTS sessions_require_vault_id_insert
    BEFORE INSERT ON sessions
    WHEN NEW.vault_id IS NULL OR length(trim(NEW.vault_id)) = 0
    BEGIN SELECT RAISE(ABORT, 'sessions.vault_id is required'); END;

CREATE TRIGGER IF NOT EXISTS sessions_require_vault_id_update
    BEFORE UPDATE ON sessions
    WHEN NEW.vault_id IS NULL OR length(trim(NEW.vault_id)) = 0
    BEGIN SELECT RAISE(ABORT, 'sessions.vault_id is required'); END;

CREATE TRIGGER IF NOT EXISTS sessions_account_vault_scope_insert
        BEFORE INSERT ON sessions
        WHEN NEW.account_id IS NOT NULL
            AND EXISTS (
                    SELECT 1
                    FROM accounts a
                    WHERE a.id = NEW.account_id
                        AND a.vault_id <> NEW.vault_id
            )
        BEGIN SELECT RAISE(ABORT, 'sessions.account_id must reference an account in the same vault'); END;

CREATE TRIGGER IF NOT EXISTS sessions_account_vault_scope_update
        BEFORE UPDATE ON sessions
        WHEN NEW.account_id IS NOT NULL
            AND EXISTS (
                    SELECT 1
                    FROM accounts a
                    WHERE a.id = NEW.account_id
                        AND a.vault_id <> NEW.vault_id
            )
        BEGIN SELECT RAISE(ABORT, 'sessions.account_id must reference an account in the same vault'); END;

-- Session notes (separate from account_notes).
CREATE TABLE IF NOT EXISTS session_notes (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT,
    title TEXT,
    content TEXT NOT NULL,
    crdt_state TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_session_notes_session ON session_notes(session_id);

-- Audio transcript turns.
CREATE TABLE IF NOT EXISTS transcriptions (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    speaker TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    turn_order INTEGER,
    turn_is_formatted INTEGER,
    end_of_turn INTEGER,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_transcriptions_session ON transcriptions(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transcriptions_turn_key_unique
    ON transcriptions(session_id, speaker, turn_order)
    WHERE turn_order IS NOT NULL;

-- Chat messages (local-only, not synced — conversational state).
CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    sources TEXT,
    timestamp INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chat_session ON chat_messages(session_id);

-- AI recommendations (local-only, regenerated on demand).
CREATE TABLE IF NOT EXISTS recommendations (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    sources TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_recommendations_session ON recommendations(session_id);

-- Pinned resources (already UUID-native; id is a client-generated UUID).
CREATE TABLE IF NOT EXISTS pinned_resources (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT,
    account_id TEXT,
    resource_type TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    url TEXT,
    timestamp INTEGER NOT NULL,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pinned_resources_session ON pinned_resources(session_id);
CREATE INDEX IF NOT EXISTS idx_pinned_resources_account ON pinned_resources(account_id);

-- ──────────────────────────────────────────────────────────────────────────────
-- Talk tracks (standalone sales scripts / playbooks)
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS talk_tracks (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    icon TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    crdt_state TEXT,
    vault_id TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_talk_tracks_updated ON talk_tracks(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_talk_tracks_sort ON talk_tracks(sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_talk_tracks_vault ON talk_tracks(vault_id);

-- ──────────────────────────────────────────────────────────────────────────────
-- Doc chat (local-only doc Q&A history)
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS doc_chat_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vault_id TEXT,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_chat_threads_vault ON doc_chat_threads(vault_id);

CREATE TABLE IF NOT EXISTS doc_chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    FOREIGN KEY (thread_id) REFERENCES doc_chat_threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_doc_chat_messages_thread ON doc_chat_messages(thread_id);

-- ──────────────────────────────────────────────────────────────────────────────
-- People (vault-scoped first-class identities)
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT NOT NULL,
    canonical_email TEXT NOT NULL,
    person_identity TEXT,
    name TEXT,
    title TEXT,
    is_internal INTEGER NOT NULL DEFAULT 0,
    internal_user_email TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_people_vault ON people(vault_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_people_vault_email
    ON people(vault_id, lower(canonical_email))
    WHERE deleted = 0;

-- Account↔person link with per-account overrides.
CREATE TABLE IF NOT EXISTS account_people (
    id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    override_role TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_account_people_account
    ON account_people(vault_id, account_id) WHERE deleted = 0;
CREATE UNIQUE INDEX IF NOT EXISTS ux_account_people_link
    ON account_people(vault_id, account_id, person_id) WHERE deleted = 0;

-- Session participant snapshot.
CREATE TABLE IF NOT EXISTS session_people (
    id TEXT PRIMARY KEY NOT NULL,
    vault_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    response_status TEXT,
    is_self INTEGER NOT NULL DEFAULT 0,
    attendees_omitted INTEGER NOT NULL DEFAULT 0,
    source_event_id TEXT,
    cloud_sync_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_session_people_session
    ON session_people(vault_id, session_id) WHERE deleted = 0;
CREATE UNIQUE INDEX IF NOT EXISTS ux_session_people_link
    ON session_people(vault_id, session_id, person_id) WHERE deleted = 0;

-- ──────────────────────────────────────────────────────────────────────────────
-- Org user-name mutation queue (local-only rename retries)
-- ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS org_user_name_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id TEXT NOT NULL,
    email TEXT NOT NULL,
    desired_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(org_id, email)
);
CREATE INDEX IF NOT EXISTS idx_org_user_name_mutations_status
    ON org_user_name_mutations(status, updated_at ASC);

-- Kept on both clients so delayed replicas and old links resolve to the same account.
CREATE TABLE IF NOT EXISTS account_merge_aliases (
    vault_id TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL, source_slug TEXT,
    PRIMARY KEY(vault_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_account_merge_source ON account_merge_aliases(source_id);
CREATE INDEX IF NOT EXISTS idx_account_merge_slug ON account_merge_aliases(source_slug);
CREATE INDEX IF NOT EXISTS idx_account_merge_target ON account_merge_aliases(vault_id,target_id);
CREATE TRIGGER IF NOT EXISTS account_merge_ignore_replay BEFORE INSERT ON accounts
WHEN EXISTS(SELECT 1 FROM account_merge_aliases WHERE vault_id=NEW.vault_id AND source_id=NEW.id)
BEGIN
    SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS apply_account_merge AFTER INSERT ON account_merge_aliases
BEGIN
    UPDATE account_merge_aliases SET target_id=NEW.target_id
        WHERE vault_id=NEW.vault_id AND target_id=NEW.source_id;
    UPDATE account_notes SET account_id=NEW.target_id WHERE account_id=NEW.source_id;
    UPDATE account_comments SET account_id=NEW.target_id WHERE account_id=NEW.source_id;
    UPDATE account_tasks SET account_id=NEW.target_id WHERE account_id=NEW.source_id;
    UPDATE account_stage_transitions SET account_id=NEW.target_id WHERE account_id=NEW.source_id;
    UPDATE sessions SET account_id=NEW.target_id WHERE account_id=NEW.source_id AND vault_id=NEW.vault_id;
    UPDATE pinned_resources SET account_id=NEW.target_id WHERE account_id=NEW.source_id;
    UPDATE account_people SET override_role=COALESCE(override_role,(SELECT s.override_role FROM account_people s
        WHERE s.account_id=NEW.source_id AND s.vault_id=NEW.vault_id AND s.person_id=account_people.person_id AND s.deleted=0))
        WHERE account_id=NEW.target_id AND vault_id=NEW.vault_id AND deleted=0;
    UPDATE account_people SET deleted=1 WHERE account_id=NEW.source_id AND vault_id=NEW.vault_id AND person_id IN
        (SELECT person_id FROM account_people WHERE account_id=NEW.target_id AND vault_id=NEW.vault_id AND deleted=0);
    UPDATE account_people SET account_id=NEW.target_id WHERE account_id=NEW.source_id AND vault_id=NEW.vault_id;
    DELETE FROM account_agencies WHERE (agency_account_id=NEW.source_id AND member_account_id=NEW.target_id)
        OR (agency_account_id=NEW.target_id AND member_account_id=NEW.source_id);
    UPDATE OR IGNORE account_agencies SET agency_account_id=NEW.target_id WHERE agency_account_id=NEW.source_id;
    UPDATE OR IGNORE account_agencies SET member_account_id=NEW.target_id WHERE member_account_id=NEW.source_id
        AND NOT EXISTS(SELECT 1 FROM account_agencies WHERE member_account_id=NEW.target_id);
    DELETE FROM account_agencies WHERE agency_account_id=NEW.source_id OR member_account_id=NEW.source_id;
    DELETE FROM accounts WHERE id=NEW.source_id AND vault_id=NEW.vault_id;
END;
