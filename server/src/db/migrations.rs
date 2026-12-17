use super::*;
use std::collections::HashSet;

fn normalize_migrated_username_base(email: &str, username: Option<&str>) -> String {
    let normalized_username = username
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(normalize_username_input);

    match normalized_username {
        Some(value) if is_valid_username(&value) => value,
        _ => username_slug_from_email(email),
    }
}

fn format_username_with_token(base_slug: &str, suffix: &str) -> String {
    let max_base_len = 31usize.saturating_sub(suffix.len()).max(1);
    let base: String = base_slug.chars().take(max_base_len).collect();
    format!("{}-{}", base, suffix)
}

fn allocate_migrated_username(base_slug: &str, user_id: &Uuid, used: &HashSet<String>) -> String {
    let preferred = format_username_handle(base_slug, None);
    if !used.contains(&preferred) {
        return preferred;
    }

    let token = user_id.simple().to_string();
    for length in [6usize, 8, 10, 12] {
        let candidate = format_username_with_token(base_slug, &token[..length]);
        if !used.contains(&candidate) {
            return candidate;
        }
    }

    let token_prefix = &token[..8];
    let mut attempt: u32 = 1;
    loop {
        let suffix = format!("{}{}", token_prefix, attempt);
        let candidate = format_username_with_token(base_slug, &suffix);
        if !used.contains(&candidate) {
            return candidate;
        }

        attempt = attempt.saturating_add(1);
        if attempt > 99_999 {
            return format_username_with_token("user", &token[..12]);
        }
    }
}

/// Install row-level security for every table that carries a workspace identity.
/// The schema owner continues to run migrations and unscoped maintenance, while
/// request work switches to `ida_workspace_runtime` at the pool boundary.
async fn install_workspace_row_level_security(db: &CloudDB) -> Result<()> {
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ida_workspace_runtime') THEN
                 CREATE ROLE ida_workspace_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await?;

    // The application connects as the schema owner for startup migrations, then
    // SET ROLEs on checked-out workspace connections. Granting membership keeps
    // this deploy rollback-safe: the DATABASE_URL does not change.
    sqlx::query("GRANT ida_workspace_runtime TO CURRENT_USER")
        .execute(&db.pool)
        .await?;
    sqlx::query("GRANT USAGE ON SCHEMA public TO ida_workspace_runtime")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ida_workspace_runtime",
    )
    .execute(&db.pool)
    .await?;
    sqlx::query("GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ida_workspace_runtime")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ida_workspace_runtime",
    )
    .execute(&db.pool)
    .await?;
    sqlx::query(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public
         GRANT USAGE, SELECT ON SEQUENCES TO ida_workspace_runtime",
    )
    .execute(&db.pool)
    .await?;

    sqlx::query(
        "CREATE OR REPLACE FUNCTION public.ida_permitted_workspace_ids()
         RETURNS TEXT[]
         LANGUAGE SQL
         STABLE
         PARALLEL SAFE
         AS $$
             SELECT COALESCE(array_agg(workspace_id), ARRAY[]::TEXT[])
             FROM jsonb_array_elements_text(
                 COALESCE(NULLIF(current_setting('ida.workspace_ids', true), '')::JSONB, '[]'::JSONB)
             ) AS permitted(workspace_id)
         $$",
    )
    .execute(&db.pool)
    .await?;
    sqlx::query("REVOKE ALL ON FUNCTION public.ida_permitted_workspace_ids() FROM PUBLIC")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "GRANT EXECUTE ON FUNCTION public.ida_permitted_workspace_ids() TO ida_workspace_runtime",
    )
    .execute(&db.pool)
    .await?;

    // This intentionally discovers the tables from the live schema. New
    // vault_* or workspace-owned tables cannot silently miss RLS as long as
    // they carry the canonical vault_id column.
    let workspace_tables: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT table_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND column_name = 'vault_id'
         ORDER BY table_name",
    )
    .fetch_all(&db.pool)
    .await?;

    for table in workspace_tables {
        let quoted_table = format!("\"{}\"", table.replace('"', "\"\""));
        sqlx::query(&format!(
            "ALTER TABLE {quoted_table} ENABLE ROW LEVEL SECURITY"
        ))
        .execute(&db.pool)
        .await?;
        sqlx::query(&format!(
            "DROP POLICY IF EXISTS ida_workspace_isolation ON {quoted_table}"
        ))
        .execute(&db.pool)
        .await?;
        sqlx::query(&format!(
            "CREATE POLICY ida_workspace_isolation ON {quoted_table}
             USING (vault_id = ANY(public.ida_permitted_workspace_ids()))
             WITH CHECK (vault_id = ANY(public.ida_permitted_workspace_ids()))"
        ))
        .execute(&db.pool)
        .await?;
    }

    // sync_metadata is workspace-owned through its document_chunks parent but
    // deliberately has no duplicated vault_id column.
    sqlx::query("ALTER TABLE sync_metadata ENABLE ROW LEVEL SECURITY")
        .execute(&db.pool)
        .await?;
    sqlx::query("DROP POLICY IF EXISTS ida_workspace_isolation ON sync_metadata")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "CREATE POLICY ida_workspace_isolation ON sync_metadata
         USING (
             EXISTS (
                 SELECT 1 FROM document_chunks
                 WHERE document_chunks.id = sync_metadata.chunk_id
                   AND document_chunks.vault_id = ANY(public.ida_permitted_workspace_ids())
             )
         )
         WITH CHECK (
             EXISTS (
                 SELECT 1 FROM document_chunks
                 WHERE document_chunks.id = sync_metadata.chunk_id
                   AND document_chunks.vault_id = ANY(public.ida_permitted_workspace_ids())
             )
         )",
    )
    .execute(&db.pool)
    .await?;

    Ok(())
}

async fn backfill_gong_duration_sources(db: &CloudDB, now: i64) -> Result<()> {
    type Candidate = (String, String, String, Option<String>, i64);
    let candidates: Vec<Candidate> = sqlx::query_as(
        "SELECT s.vault_id, s.id, s.owner_email, s.metadata, s.total_duration
         FROM vault_sessions s
         JOIN gong_calls c
           ON c.vault_id = s.vault_id
          AND c.session_id = s.id
          AND c.duration > 0
          AND (
            CASE
              WHEN LOWER(TRIM(c.calendar_event_id)) LIKE '%@google.com'
              THEN LEFT(TRIM(c.calendar_event_id), LENGTH(TRIM(c.calendar_event_id)) - 11)
              ELSE TRIM(c.calendar_event_id)
            END
          ) = (
            CASE
              WHEN LOWER(TRIM(s.calendar_event_id)) LIKE '%@google.com'
              THEN LEFT(TRIM(s.calendar_event_id), LENGTH(TRIM(s.calendar_event_id)) - 11)
              ELSE TRIM(s.calendar_event_id)
            END
          )
         WHERE s.deleted = false
           AND s.total_duration > 0
           AND c.calendar_event_id IS NOT NULL
           AND TRIM(c.calendar_event_id) != ''
           AND s.calendar_event_id IS NOT NULL
           AND TRIM(s.calendar_event_id) != ''
         GROUP BY s.vault_id, s.id, s.owner_email, s.metadata, s.total_duration
         HAVING s.total_duration = SUM(c.duration)",
    )
    .fetch_all(&db.pool)
    .await?;

    let mut backfilled = 0_u64;
    for (vault_id, session_id, owner_email, current_metadata, expected_duration) in candidates {
        let mut metadata = match current_metadata.as_deref().map(str::trim) {
            None | Some("") => Value::Object(Default::default()),
            Some(raw) => match serde_json::from_str::<Value>(raw) {
                Ok(Value::Object(object)) => Value::Object(object),
                Ok(_) | Err(_) => {
                    warn!(
                        vault_id,
                        session_id,
                        "Skipping Gong duration provenance backfill for non-object session metadata"
                    );
                    continue;
                }
            },
        };
        let Some(object) = metadata.as_object_mut() else {
            continue;
        };
        if object.get("durationSource").and_then(Value::as_str) == Some("gong") {
            continue;
        }
        object.insert(
            "durationSource".to_string(),
            Value::String("gong".to_string()),
        );
        let metadata = serde_json::to_string(&metadata)?;

        let updated = sqlx::query(
            "WITH next_version AS (
                SELECT GREATEST(
                    $6,
                    COALESCE((
                        SELECT MAX(version) FROM (
                            SELECT updated_at AS version FROM vault_accounts WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_account_notes WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_account_comments WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_account_tasks WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_sessions WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_session_notes WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_transcriptions WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_pinned_resources WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_talk_tracks WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_people WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_account_people WHERE vault_id = $1
                            UNION ALL SELECT updated_at FROM vault_session_people WHERE vault_id = $1
                        ) versions
                    ), 0) + 1
                ) AS value
             )
             UPDATE vault_sessions
             SET metadata = $4, updated_at = (SELECT value FROM next_version)
             WHERE vault_id = $1
               AND id = $2
               AND owner_email = $3
               AND total_duration = $5
               AND metadata IS DISTINCT FROM $4
               AND deleted = false",
        )
        .bind(&vault_id)
        .bind(&session_id)
        .bind(&owner_email)
        .bind(metadata)
        .bind(expected_duration)
        .bind(now)
        .execute(&db.pool)
        .await?;
        backfilled += updated.rows_affected();
    }

    if backfilled > 0 {
        info!(
            count = backfilled,
            "Backfilled Gong duration provenance on imported sessions"
        );
    }
    Ok(())
}

pub(super) async fn run_migrations(db: &CloudDB) -> Result<()> {
    let now = chrono::Utc::now().timestamp();

    sqlx::query(
        "ALTER TABLE vaults ADD COLUMN IF NOT EXISTS domain_join_access TEXT NOT NULL DEFAULT 'off'
         CHECK (domain_join_access IN ('off', 'read', 'write'))",
    )
    .execute(&db.pool)
    .await?;

    sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS comment_emails_enabled BOOLEAN NOT NULL DEFAULT true")
        .execute(&db.pool)
        .await?;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_email_archive (
            vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
            account_id TEXT NOT NULL,
            mailbox_email TEXT NOT NULL,
            message_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            sent_at BIGINT NOT NULL,
            imported_at BIGINT NOT NULL,
            message JSONB NOT NULL,
            PRIMARY KEY (vault_id, account_id, mailbox_email, message_id)
        )",
    )
    .execute(&db.pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_account_email_archive_threads
         ON account_email_archive (vault_id, account_id, mailbox_email, thread_id, sent_at DESC)",
    )
    .execute(&db.pool)
    .await?;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS workspace_features (
            vault_id TEXT PRIMARY KEY REFERENCES vaults(vault_id) ON DELETE CASCADE,
            account_email_enabled BOOLEAN NOT NULL DEFAULT false,
            updated_at BIGINT NOT NULL,
            updated_by TEXT NOT NULL
        )",
    )
    .execute(&db.pool)
    .await?;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS workspace_navigation_configs (
            vault_id TEXT PRIMARY KEY REFERENCES vaults(vault_id) ON DELETE CASCADE,
            config JSONB NOT NULL,
            updated_at BIGINT NOT NULL
        )",
    )
    .execute(&db.pool)
    .await?;

    // Legacy deployments may have an older chk_users_username_handle definition
    // that rejects current handle formats. Drop it up front so backfills can run.
    sqlx::query("ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_username_handle")
        .execute(&db.pool)
        .await
        .ok();

    sqlx::query("ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS meeting_class TEXT")
        .execute(&db.pool)
        .await
        .ok();

    sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS calendar_domain_rules TEXT")
        .execute(&db.pool)
        .await
        .ok();

    sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS custom_properties TEXT")
        .execute(&db.pool)
        .await
        .ok();

    // Migration: backfill vault-scoped ACL table from vault ownership.
    //
    // IMPORTANT: do not backfill from org-level user_permissions into vault_members.
    // vault_members is an explicit workspace ACL and org-wide propagation causes
    // cross-workspace member bleed (members showing up in unrelated workspaces).
    sqlx::query(
        "INSERT INTO vault_members (vault_id, email, can_read, can_write, can_admin, created_at)
         SELECT v.vault_id, v.owner_email, true, true, true, v.created_at
         FROM vaults v
         ON CONFLICT (vault_id, email) DO UPDATE SET
            can_read = true,
            can_write = true,
            can_admin = true",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: Populate users table from existing user_permissions
    // This ensures we have user records for everyone who has permissions
    let migrated_count = sqlx::query(
        "INSERT INTO users (id, email, username, auth_provider, blocked, is_super_admin, created_at, last_login_at)
         SELECT
            gen_random_uuid(),
            up.email,
            LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 12),
            'google',
            false,
            false,
            $1,
            NULL
         FROM (SELECT DISTINCT email FROM user_permissions) up
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.email = up.email)",
    )
    .bind(now)
    .execute(&db.pool)
    .await?;

    if migrated_count.rows_affected() > 0 {
        info!(
            count = migrated_count.rows_affected(),
            "Migrated user_permissions emails to users table"
        );
    }

    // Migration: Populate users from stripe_customers
    let stripe_migrated = sqlx::query(
        "INSERT INTO users (id, email, username, auth_provider, blocked, is_super_admin, created_at, last_login_at)
         SELECT
            gen_random_uuid(),
            sc.email,
            LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 12),
            'google',
            false,
            false,
            sc.created_at,
            NULL
         FROM stripe_customers sc
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.email = sc.email)",
    )
    .execute(&db.pool)
    .await?;

    if stripe_migrated.rows_affected() > 0 {
        info!(
            count = stripe_migrated.rows_affected(),
            "Migrated stripe_customers emails to users table"
        );
    }

    // Migration: Populate users from vault owners
    let vaults_migrated = sqlx::query(
        "INSERT INTO users (id, email, username, auth_provider, blocked, is_super_admin, created_at, last_login_at)
         SELECT
            gen_random_uuid(),
            v.owner_email,
            LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 12),
            'google',
            false,
            false,
            v.created_at,
            NULL
         FROM (SELECT DISTINCT owner_email, MIN(created_at) as created_at FROM vaults GROUP BY owner_email) v
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.email = v.owner_email)",
    )
    .execute(&db.pool)
    .await?;

    if vaults_migrated.rows_affected() > 0 {
        info!(
            count = vaults_migrated.rows_affected(),
            "Migrated vault owners to users table"
        );
    }

    // Workspace membership is the canonical invitation/access construct. Older
    // workspace invites only wrote vault_members, which made pending invitees
    // visible inside a workspace but absent from the global admin user list.
    let workspace_members_migrated = sqlx::query(
        "WITH workspace_invitees AS (
            SELECT LOWER(TRIM(vm.email)) AS email, MIN(vm.created_at) AS created_at
            FROM vault_members vm
            WHERE TRIM(vm.email) <> ''
            GROUP BY LOWER(TRIM(vm.email))
         )
         INSERT INTO users (id, email, name, username, auth_provider, blocked, is_super_admin, created_at, last_login_at)
         SELECT
            gen_random_uuid(),
            invitee.email,
            invitee.email,
            LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 12),
            'pending',
            false,
            false,
            invitee.created_at,
            NULL
         FROM workspace_invitees invitee
         WHERE NOT EXISTS (
            SELECT 1 FROM users u WHERE LOWER(u.email) = invitee.email
         )
         ON CONFLICT (email) DO NOTHING",
    )
    .execute(&db.pool)
    .await?;

    if workspace_members_migrated.rows_affected() > 0 {
        info!(
            count = workspace_members_migrated.rows_affected(),
            "Migrated workspace invitees to pending users"
        );
    }

    // One-way upgrade from the retired beta columns. We detect the columns before
    // preparing queries that reference them, migrate only untouched entitlement rows,
    // and drop both columns in the same startup. Subsequent startups cannot replay the
    // backfill and accidentally resurrect revoked access.
    let legacy_beta_access_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1
             FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'users'
               AND column_name = 'beta_access'
         )",
    )
    .fetch_one(&db.pool)
    .await?;
    let legacy_beta_expiry_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1
             FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'users'
               AND column_name = 'beta_expires_at'
         )",
    )
    .fetch_one(&db.pool)
    .await?;

    if legacy_beta_access_exists {
        let beta_backfilled = if legacy_beta_expiry_exists {
            sqlx::query(
                "UPDATE users
                 SET access_source = 'beta',
                     access_status = CASE
                         WHEN beta_expires_at IS NULL THEN 'active'
                         WHEN (CASE
                                  WHEN beta_expires_at > 10000000000
                                  THEN beta_expires_at / 1000
                                  ELSE beta_expires_at
                               END) > EXTRACT(EPOCH FROM NOW())::BIGINT
                         THEN 'active'
                         ELSE 'expired'
                     END,
                     access_expires_at = CASE
                         WHEN beta_expires_at > 10000000000 THEN beta_expires_at / 1000
                         ELSE beta_expires_at
                     END
                 WHERE beta_access = true
                   AND access_source = 'none'
                   AND access_status = 'inactive'",
            )
            .execute(&db.pool)
            .await?
        } else {
            sqlx::query(
                "UPDATE users
                 SET access_source = 'beta',
                     access_status = 'active',
                     access_expires_at = NULL
                 WHERE beta_access = true
                   AND access_source = 'none'
                   AND access_status = 'inactive'",
            )
            .execute(&db.pool)
            .await?
        };

        if beta_backfilled.rows_affected() > 0 {
            info!(
                count = beta_backfilled.rows_affected(),
                "Migrated legacy beta grants into unified entitlements"
            );
        }
    }

    sqlx::query(
        "ALTER TABLE users
             DROP COLUMN IF EXISTS beta_access,
             DROP COLUMN IF EXISTS beta_expires_at",
    )
    .execute(&db.pool)
    .await?;

    // Trial state now lives on the unified users entitlement columns. The legacy
    // standalone table is no longer used.
    sqlx::query("DROP TABLE IF EXISTS user_trials")
        .execute(&db.pool)
        .await?;

    coalesce_people_ids_by_email(db).await?;
    normalize_cloud_timestamps_to_seconds(db).await?;
    harden_user_entitlements(db).await?;
    backfill_gong_duration_sources(db, now).await?;

    // Migration: normalize invalid usernames and repair collisions deterministically.
    // Keep the earliest valid claimant on the clean handle and append a stable UUID-derived
    // suffix to later collisions so startup can safely converge without manual intervention.
    let users: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT id, email, username
         FROM users
         ORDER BY created_at ASC, LOWER(email) ASC, id ASC",
    )
    .fetch_all(&db.pool)
    .await?;

    let mut used_usernames = HashSet::new();
    let mut username_updates: Vec<(Uuid, String)> = Vec::new();

    for (user_id, email, current_username) in users {
        let base_slug = normalize_migrated_username_base(&email, current_username.as_deref());
        let next_username = allocate_migrated_username(&base_slug, &user_id, &used_usernames);

        used_usernames.insert(next_username.clone());

        let current_normalized = current_username
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(normalize_username_input);

        if current_normalized.as_deref() != Some(next_username.as_str()) {
            username_updates.push((user_id, next_username));
        }
    }

    for (user_id, username) in username_updates {
        sqlx::query("UPDATE users SET username = $1 WHERE id = $2")
            .bind(&username)
            .bind(user_id)
            .execute(&db.pool)
            .await?;
    }

    // Enforce non-null usernames at the schema level.
    sqlx::query("ALTER TABLE users ALTER COLUMN username SET NOT NULL")
        .execute(&db.pool)
        .await?;

    sqlx::query(
        "DO $$ BEGIN
             ALTER TABLE users
             ADD CONSTRAINT chk_users_username_handle
             CHECK (username ~ '^[a-z0-9][a-z0-9._-]{0,31}$');
         EXCEPTION WHEN duplicate_object THEN NULL;
         END $$",
    )
    .execute(&db.pool)
    .await?;

    // Recreate unique index to enforce case-insensitive uniqueness on all rows.
    sqlx::query("DROP INDEX IF EXISTS idx_users_username_ci_unique")
        .execute(&db.pool)
        .await
        .ok();
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci_unique ON users (LOWER(username))",
    )
    .execute(&db.pool)
    .await?;

    // Add foreign key constraints (only if they don't already exist)
    // Note: We use DO NOTHING pattern since ALTER TABLE ADD CONSTRAINT doesn't have IF NOT EXISTS

    // stripe_customers.email -> users.email
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_stripe_customers_user') THEN
                 ALTER TABLE stripe_customers ADD CONSTRAINT fk_stripe_customers_user
                 FOREIGN KEY (email) REFERENCES users(email) ON DELETE CASCADE;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // user_permissions.email -> users.email
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_user_permissions_user') THEN
                 ALTER TABLE user_permissions ADD CONSTRAINT fk_user_permissions_user
                 FOREIGN KEY (email) REFERENCES users(email) ON DELETE CASCADE;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // vaults.owner_email -> users.email
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vaults_owner') THEN
                 ALTER TABLE vaults ADD CONSTRAINT fk_vaults_owner
                 FOREIGN KEY (owner_email) REFERENCES users(email) ON DELETE CASCADE;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // document_chunks.created_by -> users.email
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_chunks_creator') THEN
                 ALTER TABLE document_chunks ADD CONSTRAINT fk_chunks_creator
                 FOREIGN KEY (created_by) REFERENCES users(email) ON DELETE CASCADE;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: Add estimated_deal_size column to vault_accounts if it doesn't exist
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name = 'vault_accounts' AND column_name = 'estimated_deal_size') THEN
                 ALTER TABLE vault_accounts ADD COLUMN estimated_deal_size BIGINT;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: add updated_at to vault_transcriptions if it doesn't exist
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name = 'vault_transcriptions' AND column_name = 'updated_at') THEN
                 ALTER TABLE vault_transcriptions ADD COLUMN updated_at BIGINT;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: add updated_at to vault_pinned_resources if it doesn't exist
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name = 'vault_pinned_resources' AND column_name = 'updated_at') THEN
                 ALTER TABLE vault_pinned_resources ADD COLUMN updated_at BIGINT;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: add assignees to vault_account_tasks if it doesn't exist
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name = 'vault_account_tasks' AND column_name = 'assignees') THEN
                 ALTER TABLE vault_account_tasks ADD COLUMN assignees TEXT;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: backfill vault_id for legacy user-scoped rows where possible
    sqlx::query(
        "UPDATE vault_accounts a
                     SET vault_id = s.vault_id
                     FROM vault_sessions s
                     WHERE a.vault_id IS NULL
                         AND s.account_id = a.id
                         AND s.vault_id IS NOT NULL
                         AND (s.owner_email = a.owner_email OR a.owner_email IS NOT NULL)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "UPDATE vault_account_notes n
                     SET vault_id = a.vault_id
                     FROM vault_accounts a
                     WHERE n.vault_id IS NULL
                         AND n.account_id = a.id
                         AND a.vault_id IS NOT NULL
                         AND (n.owner_email = a.owner_email OR a.owner_email IS NOT NULL)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "UPDATE vault_session_notes n
                     SET vault_id = s.vault_id
                     FROM vault_sessions s
                     WHERE n.vault_id IS NULL
                         AND n.session_id = s.id
                         AND s.vault_id IS NOT NULL
                         AND (n.owner_email = s.owner_email OR s.owner_email IS NOT NULL)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "UPDATE vault_transcriptions t
                     SET vault_id = s.vault_id
                     FROM vault_sessions s
                     WHERE t.vault_id IS NULL
                         AND t.session_id = s.id
                         AND s.vault_id IS NOT NULL
                         AND (t.owner_email = s.owner_email OR s.owner_email IS NOT NULL)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "UPDATE vault_pinned_resources r
                     SET vault_id = s.vault_id
                     FROM vault_sessions s
                     WHERE r.vault_id IS NULL
                         AND r.session_id = s.id
                         AND s.vault_id IS NOT NULL",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "UPDATE vault_pinned_resources r
                     SET vault_id = a.vault_id
                     FROM vault_accounts a
                     WHERE r.vault_id IS NULL
                         AND r.account_id = a.id
                         AND a.vault_id IS NOT NULL",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: remove orphaned vault-scoped rows before enforcing FK constraints
    sqlx::query(
        "DELETE FROM vault_accounts a
         WHERE a.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = a.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Enforce: vault_accounts must always be vault-scoped.
    // 1) Remove any remaining unscoped legacy rows.
    // 2) Enforce NOT NULL and non-empty at the schema level.
    sqlx::query("DELETE FROM vault_accounts WHERE vault_id IS NULL OR btrim(vault_id) = ''")
        .execute(&db.pool)
        .await
        .ok();

    sqlx::query(
        "DO $$
         BEGIN
             IF EXISTS (
                 SELECT 1
                 FROM information_schema.columns
                 WHERE table_name = 'vault_accounts'
                   AND column_name = 'vault_id'
                   AND is_nullable = 'YES'
             ) THEN
                 ALTER TABLE vault_accounts ALTER COLUMN vault_id SET NOT NULL;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_vault_accounts_vault_id_nonempty') THEN
                 ALTER TABLE vault_accounts
                 ADD CONSTRAINT chk_vault_accounts_vault_id_nonempty
                 CHECK (btrim(vault_id) <> '');
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_account_notes n
         WHERE n.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = n.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_sessions s
         WHERE s.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = s.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_session_notes n
         WHERE n.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = n.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_transcriptions t
         WHERE t.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = t.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_pinned_resources r
         WHERE r.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = r.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    sqlx::query(
        "DELETE FROM vault_talk_tracks t
         WHERE t.vault_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.vault_id = t.vault_id)",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Enforce: all vault_* tables must have a non-null, non-empty vault_id.
    // We delete any remaining NULL/blank rows after best-effort backfills above.
    for table in [
        "vault_account_notes",
        "vault_sessions",
        "vault_session_notes",
        "vault_transcriptions",
        "vault_pinned_resources",
        "vault_talk_tracks",
        "vault_members",
        "vault_vocabulary_terms",
        "vault_acronyms_terms",
    ] {
        let sql = format!(
            "DELETE FROM {} WHERE vault_id IS NULL OR btrim(vault_id) = ''",
            table
        );
        sqlx::query(&sql).execute(&db.pool).await.ok();
    }

    // Apply NOT NULL + non-empty CHECK constraints.
    // (Some tables already have NOT NULL in fresh schemas; this is idempotent.)
    for (table, chk) in [
        (
            "vault_account_notes",
            "chk_vault_account_notes_vault_id_nonempty",
        ),
        ("vault_sessions", "chk_vault_sessions_vault_id_nonempty"),
        (
            "vault_session_notes",
            "chk_vault_session_notes_vault_id_nonempty",
        ),
        (
            "vault_transcriptions",
            "chk_vault_transcriptions_vault_id_nonempty",
        ),
        (
            "vault_pinned_resources",
            "chk_vault_pinned_resources_vault_id_nonempty",
        ),
        (
            "vault_talk_tracks",
            "chk_vault_talk_tracks_vault_id_nonempty",
        ),
        ("vault_members", "chk_vault_members_vault_id_nonempty"),
        (
            "vault_vocabulary_terms",
            "chk_vault_vocabulary_terms_vault_id_nonempty",
        ),
        (
            "vault_acronyms_terms",
            "chk_vault_acronyms_terms_vault_id_nonempty",
        ),
    ] {
        let set_not_null = format!(
            "DO $$
             BEGIN
                 IF EXISTS (
                     SELECT 1
                     FROM information_schema.columns
                     WHERE table_name = '{table}'
                       AND column_name = 'vault_id'
                       AND is_nullable = 'YES'
                 ) THEN
                     EXECUTE 'ALTER TABLE {table} ALTER COLUMN vault_id SET NOT NULL';
                 END IF;
             END $$",
            table = table
        );
        sqlx::query(&set_not_null).execute(&db.pool).await.ok();

        let add_check = format!(
            "DO $$
             BEGIN
                 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '{chk}') THEN
                     EXECUTE 'ALTER TABLE {table} ADD CONSTRAINT {chk} CHECK (btrim(vault_id) <> '''')';
                 END IF;
             END $$",
            table = table,
            chk = chk
        );
        sqlx::query(&add_check).execute(&db.pool).await.ok();
    }

    // Migration: enforce vault_id FK constraints so deleting a vault cannot orphan vault-scoped rows
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_accounts_vault') THEN
                 ALTER TABLE vault_accounts
                 ADD CONSTRAINT fk_vault_accounts_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_account_notes_vault') THEN
                 ALTER TABLE vault_account_notes
                 ADD CONSTRAINT fk_vault_account_notes_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_sessions_vault') THEN
                 ALTER TABLE vault_sessions
                 ADD CONSTRAINT fk_vault_sessions_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_session_notes_vault') THEN
                 ALTER TABLE vault_session_notes
                 ADD CONSTRAINT fk_vault_session_notes_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             -- Enforce parent session existence for session notes.
             -- NOT VALID keeps migration safe with legacy data while still
             -- enforcing the constraint for new writes.
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_session_notes_session_owner') THEN
                 ALTER TABLE vault_session_notes
                 ADD CONSTRAINT fk_vault_session_notes_session_owner
                 FOREIGN KEY (session_id, owner_email)
                 REFERENCES vault_sessions(id, owner_email)
                 ON DELETE CASCADE
                 NOT VALID;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_transcriptions_vault') THEN
                 ALTER TABLE vault_transcriptions
                 ADD CONSTRAINT fk_vault_transcriptions_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_pinned_resources_vault') THEN
                 ALTER TABLE vault_pinned_resources
                 ADD CONSTRAINT fk_vault_pinned_resources_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_talk_tracks_vault') THEN
                 ALTER TABLE vault_talk_tracks
                 ADD CONSTRAINT fk_vault_talk_tracks_vault
                 FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
             END IF;

             -- Ensure non-vault_* tables that are vault-scoped also cascade on hard delete.
             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_chunks_vault_id_fkey') THEN
                 ALTER TABLE document_chunks DROP CONSTRAINT document_chunks_vault_id_fkey;
             END IF;
             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_document_chunks_vault') THEN
                 ALTER TABLE document_chunks DROP CONSTRAINT fk_document_chunks_vault;
             END IF;
             ALTER TABLE document_chunks
             ADD CONSTRAINT fk_document_chunks_vault
             FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;

             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_vocabulary_terms_vault_id_fkey') THEN
                 ALTER TABLE vault_vocabulary_terms DROP CONSTRAINT vault_vocabulary_terms_vault_id_fkey;
             END IF;
             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_vocabulary_terms_vault') THEN
                 ALTER TABLE vault_vocabulary_terms DROP CONSTRAINT fk_vault_vocabulary_terms_vault;
             END IF;
             ALTER TABLE vault_vocabulary_terms
             ADD CONSTRAINT fk_vault_vocabulary_terms_vault
             FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;

             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_acronyms_terms_vault_id_fkey') THEN
                 ALTER TABLE vault_acronyms_terms DROP CONSTRAINT vault_acronyms_terms_vault_id_fkey;
             END IF;
             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_acronyms_terms_vault') THEN
                 ALTER TABLE vault_acronyms_terms DROP CONSTRAINT fk_vault_acronyms_terms_vault;
             END IF;
             ALTER TABLE vault_acronyms_terms
             ADD CONSTRAINT fk_vault_acronyms_terms_vault
             FOREIGN KEY (vault_id) REFERENCES vaults(vault_id) ON DELETE CASCADE;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Migration: emit realtime notifications for manual SQL DELETE/UPDATEs across vault_* tables.
    //
    // Why: app-driven mutations already publish websocket + NOTIFY events, but direct DB
    // writes bypass that pipeline. These row triggers publish canonical sync messages so
    // subscribed clients can reconcile immediately.
    sqlx::query(
        "DO $$
         BEGIN
             CREATE OR REPLACE FUNCTION ida_notify_vault_delete_realtime()
             RETURNS trigger AS $fn$
             DECLARE
                 mutation_type text := COALESCE(NULLIF(TG_ARGV[0], ''), 'vault_update');
                 id_column text := COALESCE(NULLIF(TG_ARGV[1], ''), 'id');
                 row_json jsonb;
                 old_row_json jsonb := '{}'::jsonb;
                 entity_id text;
                 vault_id text;
                 owner_email text;
                 action_text text;
                 now_ms bigint;
                 now_sec bigint;
                 effective_updated_at jsonb;
                 data_json jsonb;
                 message_json jsonb;
                 payload_json jsonb;
                 notify_payload_text text;
                 fallback_notify_payload_text text;
                 queued_server_seq bigint;
                 queued_created_at bigint;
             BEGIN
                 now_ms := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
                 now_sec := now_ms / 1000;

                 IF TG_OP = 'DELETE' THEN
                     row_json := to_jsonb(OLD);
                 ELSE
                     row_json := to_jsonb(NEW);
                     old_row_json := to_jsonb(OLD);
                 END IF;

                 entity_id := row_json ->> id_column;
                 vault_id := COALESCE(row_json ->> 'vault_id', row_json ->> 'id');
                 owner_email := COALESCE(NULLIF(row_json ->> 'owner_email', ''), 'db-trigger@system.local');

                 IF vault_id IS NULL OR btrim(vault_id) = '' THEN
                     RETURN COALESCE(NEW, OLD);
                 END IF;

                 IF TG_OP = 'DELETE'
                    OR (TG_OP = 'UPDATE'
                        AND row_json ? 'deleted'
                        AND COALESCE((row_json ->> 'deleted')::boolean, false)) THEN
                     action_text := 'delete';
                 ELSE
                     action_text := 'update';
                 END IF;

                 IF action_text = 'update' THEN
                     IF TG_OP = 'UPDATE'
                        AND row_json ? 'updated_at'
                        AND old_row_json ? 'updated_at'
                        AND COALESCE((row_json ->> 'updated_at')::bigint, 0) <= COALESCE((old_row_json ->> 'updated_at')::bigint, -1) THEN
                         effective_updated_at := to_jsonb(now_sec);
                     ELSE
                         -- Normalize millis to seconds: values > 100B are millis
                         IF COALESCE((row_json ->> 'updated_at')::bigint, 0) > 100000000000 THEN
                             effective_updated_at := to_jsonb(COALESCE((row_json ->> 'updated_at')::bigint, 0) / 1000);
                         ELSE
                             effective_updated_at := COALESCE(row_json -> 'updated_at', to_jsonb(now_sec));
                         END IF;
                     END IF;
                 END IF;

                 IF mutation_type = 'vault' THEN
                     IF action_text = 'delete' THEN
                         message_json := jsonb_build_object(
                             'type', 'vault',
                             'action', 'delete',
                             'id', vault_id
                         );
                     ELSE
                         data_json := jsonb_strip_nulls(
                             jsonb_build_object(
                                 'name', row_json ->> 'name',
                                 'org_id', row_json ->> 'org_id',
                                 'logo_url', row_json ->> 'logo_url',
                                 'updated_at', effective_updated_at
                             )
                         );
                         message_json := jsonb_build_object(
                             'type', 'vault',
                             'action', 'update',
                             'id', vault_id,
                             'data', data_json
                         );
                     END IF;
                 ELSIF mutation_type = 'vault_update' THEN
                     message_json := jsonb_build_object(
                         'type', 'vault',
                         'action', 'update',
                         'id', vault_id
                     );
                 ELSE
                     IF entity_id IS NULL OR btrim(entity_id) = '' THEN
                         entity_id := vault_id;
                     END IF;

                     IF action_text = 'delete' THEN
                         message_json := jsonb_build_object(
                             'type', mutation_type,
                             'action', 'delete',
                             'id', entity_id
                         );
                     ELSE
                         data_json := NULL;

                         CASE mutation_type
                             WHEN 'account' THEN
                                 data_json := jsonb_strip_nulls(
                                     jsonb_build_object(
                                         'name', row_json ->> 'name',
                                         'domain', row_json ->> 'domain',
                                         'industry', row_json ->> 'industry',
                                         'stage', row_json ->> 'stage',
                                         'disqualified_reason', row_json ->> 'disqualified_reason',
                                         'estimated_deal_size', row_json -> 'estimated_deal_size',
                                         'priority', row_json ->> 'priority',
                                         'people_overrides', row_json ->> 'people_overrides',
                                         'custom_properties', row_json ->> 'custom_properties',
                                         'assignees', COALESCE(NULLIF(row_json ->> 'assignees', ''), '[]')::jsonb,
                                         'vault_id', NULLIF(row_json ->> 'vault_id', ''),
                                         'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                         'updated_at', effective_updated_at
                                     )
                                 );
                             WHEN 'account_note' THEN
                                 data_json := jsonb_strip_nulls(
                                     jsonb_build_object(
                                         'account_id', row_json ->> 'account_id',
                                         'title', row_json ->> 'title',
                                         'content', row_json ->> 'content',
                                         'crdt_state', row_json ->> 'crdt_state',
                                         'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                         'updated_at', effective_updated_at
                                     )
                                 );
                             WHEN 'account_comment' THEN
                                 data_json := jsonb_strip_nulls(
                                     jsonb_build_object(
                                         'account_id', row_json ->> 'account_id',
                                         'parent_id', row_json ->> 'parent_id',
                                         'author_email', row_json ->> 'author_email',
                                         'content', row_json ->> 'content',
                                         'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                         'updated_at', effective_updated_at
                                     )
                                 );
                             WHEN 'account_task' THEN
                                 data_json := jsonb_strip_nulls(
                                     jsonb_build_object(
                                         'account_id', row_json ->> 'account_id',
                                         'title', row_json ->> 'title',
                                         'details', row_json ->> 'details',
                                         'due_date', row_json ->> 'due_date',
                                         'status', row_json ->> 'status',
                                         'completed', COALESCE(row_json -> 'completed', to_jsonb(false)),
                                         'assignees', COALESCE(NULLIF(row_json ->> 'assignees', ''), '[]')::jsonb,
                                         'crdt_state', row_json ->> 'crdt_state',
                                         'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                         'updated_at', effective_updated_at
                                     )
                                 );
                             WHEN 'session' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'vault_id', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'account_id', row_json ->> 'account_id',
                                             'title', row_json ->> 'title',
                                             'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                             'ended_at', row_json -> 'ended_at',
                                             'total_duration', row_json -> 'total_duration',
                                             'metadata', row_json ->> 'metadata',
                                             'calendar_event_id', row_json ->> 'calendar_event_id',
                                             'calendar_event_summary', row_json ->> 'calendar_event_summary',
                                             'calendar_event_start', row_json ->> 'calendar_event_start',
                                             'calendar_event_end', row_json ->> 'calendar_event_end',
                                             'meeting_class', row_json ->> 'meeting_class',
                                             'vault_id', row_json ->> 'vault_id',
                                             'updated_at', effective_updated_at
                                         )
                                     );
                                 END IF;
                             WHEN 'session_note' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'session_id', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'session_id', row_json ->> 'session_id',
                                             'title', row_json ->> 'title',
                                             'content', row_json ->> 'content',
                                             'crdt_state', row_json ->> 'crdt_state',
                                             'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                             'updated_at', effective_updated_at
                                         )
                                     );
                                 END IF;
                             WHEN 'transcription' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'session_id', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'speaker', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'content', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'session_id', row_json ->> 'session_id',
                                             'speaker', row_json ->> 'speaker',
                                             'content', row_json ->> 'content',
                                             'timestamp', COALESCE(row_json -> 'timestamp', to_jsonb(0)),
                                             'updated_at', COALESCE(effective_updated_at, row_json -> 'timestamp', to_jsonb(now_sec))
                                         )
                                     );
                                 END IF;
                             WHEN 'pinned_resource' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'resource_type', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'title', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'content', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'session_id', row_json ->> 'session_id',
                                             'account_id', row_json ->> 'account_id',
                                             'resource_type', row_json ->> 'resource_type',
                                             'title', row_json ->> 'title',
                                             'content', row_json ->> 'content',
                                             'url', row_json ->> 'url',
                                             'timestamp', COALESCE(row_json -> 'timestamp', to_jsonb(0)),
                                             'updated_at', COALESCE(effective_updated_at, row_json -> 'timestamp', to_jsonb(now_sec))
                                         )
                                     );
                                 END IF;
                             WHEN 'person' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'canonical_email', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'vault_id', NULLIF(row_json ->> 'vault_id', ''),
                                             'canonical_email', row_json ->> 'canonical_email',
                                             'name', row_json ->> 'name',
                                             'title', row_json ->> 'title',
                                             'is_internal', COALESCE(row_json -> 'is_internal', to_jsonb(false)),
                                             'internal_user_email', row_json ->> 'internal_user_email',
                                             'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                             'updated_at', effective_updated_at
                                         )
                                     );
                                 END IF;
                             WHEN 'account_person' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'account_id', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'person_id', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'vault_id', NULLIF(row_json ->> 'vault_id', ''),
                                             'account_id', row_json ->> 'account_id',
                                             'person_id', row_json ->> 'person_id',
                                             'override_role', row_json ->> 'override_role',
                                             'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                             'updated_at', effective_updated_at
                                         )
                                     );
                                 END IF;
                             WHEN 'session_person' THEN
                                 IF COALESCE(NULLIF(row_json ->> 'session_id', ''), '') <> ''
                                    AND COALESCE(NULLIF(row_json ->> 'person_id', ''), '') <> '' THEN
                                     data_json := jsonb_strip_nulls(
                                         jsonb_build_object(
                                             'vault_id', NULLIF(row_json ->> 'vault_id', ''),
                                             'session_id', row_json ->> 'session_id',
                                             'person_id', row_json ->> 'person_id',
                                             'response_status', row_json ->> 'response_status',
                                             'is_self', COALESCE(row_json -> 'is_self', to_jsonb(false)),
                                             'attendees_omitted', COALESCE(row_json -> 'attendees_omitted', to_jsonb(false)),
                                             'source_event_id', row_json ->> 'source_event_id',
                                             'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                             'updated_at', effective_updated_at
                                         )
                                     );
                                 END IF;
                             WHEN 'talk_track' THEN
                                 data_json := jsonb_strip_nulls(
                                     jsonb_build_object(
                                         'title', row_json ->> 'title',
                                         'content', row_json ->> 'content',
                                         'icon', row_json ->> 'icon',
                                         'sort_order', COALESCE(row_json -> 'sort_order', to_jsonb(0)),
                                         'vault_id', NULLIF(row_json ->> 'vault_id', ''),
                                         'crdt_state', row_json ->> 'crdt_state',
                                         'created_at', COALESCE(row_json -> 'created_at', to_jsonb(0)),
                                         'updated_at', effective_updated_at
                                     )
                                 );
                         END CASE;

                         IF data_json IS NULL THEN
                             message_json := jsonb_build_object(
                                 'type', mutation_type,
                                 'action', 'update',
                                 'id', entity_id
                             );
                         ELSE
                             message_json := jsonb_build_object(
                                 'type', mutation_type,
                                 'action', 'update',
                                 'id', entity_id,
                                 'data', data_json
                             );
                         END IF;
                     END IF;
                 END IF;

                 payload_json := jsonb_build_object(
                     'scope_type', 'vault',
                     'scope_id', vault_id,
                     'email', NULL,
                     'message', message_json::text,
                     'server_seq', NULL,
                     'source_instance_id', 'db-trigger'
                 );

                 queued_server_seq := nextval('realtime_mutation_seq');
                 queued_created_at := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;

                 INSERT INTO realtime_mutations_log (
                     server_seq,
                     scope_type,
                     scope_id,
                     email,
                     message,
                     created_at
                 )
                 VALUES (
                     queued_server_seq,
                     'vault',
                     vault_id,
                     owner_email,
                     message_json::text,
                     queued_created_at
                 )
                 ON CONFLICT (server_seq) DO NOTHING;

                 payload_json := jsonb_set(
                     payload_json,
                     '{server_seq}',
                     to_jsonb(queued_server_seq)
                 );

                 notify_payload_text := payload_json::text;
                 IF octet_length(notify_payload_text) > 7500 THEN
                     fallback_notify_payload_text := jsonb_build_object(
                         'scope_type', 'vault',
                         'scope_id', vault_id,
                         'email', NULL,
                         'server_seq', queued_server_seq,
                         'source_instance_id', 'db-trigger'
                     )::text;

                     IF octet_length(fallback_notify_payload_text) <= 7500 THEN
                         PERFORM pg_notify('realtime_broadcast', fallback_notify_payload_text);
                     END IF;
                 ELSE
                     PERFORM pg_notify('realtime_broadcast', notify_payload_text);
                 END IF;
                 RETURN COALESCE(NEW, OLD);
             END;
             $fn$ LANGUAGE plpgsql;

             IF to_regclass('public.vault_accounts') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_accounts ON vault_accounts;
                 CREATE TRIGGER trg_realtime_delete_vault_accounts
                 AFTER DELETE ON vault_accounts
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_accounts ON vault_accounts;
             END IF;

             IF to_regclass('public.vault_account_notes') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_account_notes ON vault_account_notes;
                 CREATE TRIGGER trg_realtime_delete_vault_account_notes
                 AFTER DELETE ON vault_account_notes
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_note', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_notes ON vault_account_notes;
                 CREATE TRIGGER trg_realtime_update_vault_account_notes
                 AFTER UPDATE ON vault_account_notes
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_note', 'id');
             END IF;

             IF to_regclass('public.vault_account_comments') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_account_comments ON vault_account_comments;
                 CREATE TRIGGER trg_realtime_delete_vault_account_comments
                 AFTER DELETE ON vault_account_comments
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_comment', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_comments ON vault_account_comments;
                 CREATE TRIGGER trg_realtime_update_vault_account_comments
                 AFTER UPDATE ON vault_account_comments
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_comment', 'id');
             END IF;

             IF to_regclass('public.vault_account_tasks') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_account_tasks ON vault_account_tasks;
                 CREATE TRIGGER trg_realtime_delete_vault_account_tasks
                 AFTER DELETE ON vault_account_tasks
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_task', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_tasks ON vault_account_tasks;
                 CREATE TRIGGER trg_realtime_update_vault_account_tasks
                 AFTER UPDATE ON vault_account_tasks
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_task', 'id');
             END IF;

             IF to_regclass('public.vault_sessions') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_sessions ON vault_sessions;
                 CREATE TRIGGER trg_realtime_delete_vault_sessions
                 AFTER DELETE ON vault_sessions
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_sessions ON vault_sessions;
                 CREATE TRIGGER trg_realtime_update_vault_sessions
                 AFTER UPDATE ON vault_sessions
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session', 'id');
             END IF;

             IF to_regclass('public.vault_session_notes') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_session_notes ON vault_session_notes;
                 CREATE TRIGGER trg_realtime_delete_vault_session_notes
                 AFTER DELETE ON vault_session_notes
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session_note', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_session_notes ON vault_session_notes;
                 CREATE TRIGGER trg_realtime_update_vault_session_notes
                 AFTER UPDATE ON vault_session_notes
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session_note', 'id');
             END IF;

             IF to_regclass('public.vault_transcriptions') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_transcriptions ON vault_transcriptions;
                 CREATE TRIGGER trg_realtime_delete_vault_transcriptions
                 AFTER DELETE ON vault_transcriptions
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('transcription', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_transcriptions ON vault_transcriptions;
                 CREATE TRIGGER trg_realtime_update_vault_transcriptions
                 AFTER UPDATE ON vault_transcriptions
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('transcription', 'id');
             END IF;

             IF to_regclass('public.vault_pinned_resources') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_pinned_resources ON vault_pinned_resources;
                 CREATE TRIGGER trg_realtime_delete_vault_pinned_resources
                 AFTER DELETE ON vault_pinned_resources
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('pinned_resource', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_pinned_resources ON vault_pinned_resources;
                 CREATE TRIGGER trg_realtime_update_vault_pinned_resources
                 AFTER UPDATE ON vault_pinned_resources
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('pinned_resource', 'id');
             END IF;

             IF to_regclass('public.vault_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_people ON vault_people;
                 CREATE TRIGGER trg_realtime_delete_vault_people
                 AFTER DELETE ON vault_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('person', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_people ON vault_people;
                 CREATE TRIGGER trg_realtime_update_vault_people
                 AFTER UPDATE ON vault_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('person', 'id');
             END IF;

             IF to_regclass('public.vault_account_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_account_people ON vault_account_people;
                 CREATE TRIGGER trg_realtime_delete_vault_account_people
                 AFTER DELETE ON vault_account_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_person', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_people ON vault_account_people;
                 CREATE TRIGGER trg_realtime_update_vault_account_people
                 AFTER UPDATE ON vault_account_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account_person', 'id');
             END IF;

             IF to_regclass('public.vault_session_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_session_people ON vault_session_people;
                 CREATE TRIGGER trg_realtime_delete_vault_session_people
                 AFTER DELETE ON vault_session_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session_person', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_session_people ON vault_session_people;
                 CREATE TRIGGER trg_realtime_update_vault_session_people
                 AFTER UPDATE ON vault_session_people
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session_person', 'id');
             END IF;

             IF to_regclass('public.vault_talk_tracks') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_talk_tracks ON vault_talk_tracks;
                 CREATE TRIGGER trg_realtime_delete_vault_talk_tracks
                 AFTER DELETE ON vault_talk_tracks
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('talk_track', 'id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_talk_tracks ON vault_talk_tracks;
                 CREATE TRIGGER trg_realtime_update_vault_talk_tracks
                 AFTER UPDATE ON vault_talk_tracks
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('talk_track', 'id');
             END IF;

             IF to_regclass('public.vaults') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vaults ON vaults;
                 CREATE TRIGGER trg_realtime_delete_vaults
                 AFTER DELETE ON vaults
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault', 'vault_id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vaults ON vaults;
                 CREATE TRIGGER trg_realtime_update_vaults
                 AFTER UPDATE ON vaults
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault', 'vault_id');
             END IF;

             IF to_regclass('public.vault_members') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_members ON vault_members;
                 CREATE TRIGGER trg_realtime_delete_vault_members
                 AFTER DELETE ON vault_members
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_members ON vault_members;
                 CREATE TRIGGER trg_realtime_update_vault_members
                 AFTER UPDATE ON vault_members
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
             END IF;

             IF to_regclass('public.vault_vocabulary_terms') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_vocabulary_terms ON vault_vocabulary_terms;
                 CREATE TRIGGER trg_realtime_delete_vault_vocabulary_terms
                 AFTER DELETE ON vault_vocabulary_terms
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_vocabulary_terms ON vault_vocabulary_terms;
                 CREATE TRIGGER trg_realtime_update_vault_vocabulary_terms
                 AFTER UPDATE ON vault_vocabulary_terms
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
             END IF;

             IF to_regclass('public.vault_acronyms_terms') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_vault_acronyms_terms ON vault_acronyms_terms;
                 CREATE TRIGGER trg_realtime_delete_vault_acronyms_terms
                 AFTER DELETE ON vault_acronyms_terms
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_acronyms_terms ON vault_acronyms_terms;
                 CREATE TRIGGER trg_realtime_update_vault_acronyms_terms
                 AFTER UPDATE ON vault_acronyms_terms
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('vault_update', '');
             END IF;

             IF to_regclass('public.account_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_account_shares ON account_shares;
                 CREATE TRIGGER trg_realtime_delete_account_shares
                 AFTER DELETE ON account_shares
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account', 'account_id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_account_shares ON account_shares;
                 CREATE TRIGGER trg_realtime_update_account_shares
                 AFTER UPDATE ON account_shares
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('account', 'account_id');
             END IF;

             IF to_regclass('public.session_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_session_shares ON session_shares;
                 CREATE TRIGGER trg_realtime_delete_session_shares
                 AFTER DELETE ON session_shares
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session', 'session_id');
                 DROP TRIGGER IF EXISTS trg_realtime_update_session_shares ON session_shares;
                 CREATE TRIGGER trg_realtime_update_session_shares
                 AFTER UPDATE ON session_shares
                 FOR EACH ROW EXECUTE FUNCTION ida_notify_vault_delete_realtime('session', 'session_id');
             END IF;

             -- talk_track_shares triggers removed: share grant/revoke emits its
             -- own realtime signals via the HTTP handler. The DB trigger was
             -- generating spurious talk_track mutation log entries that leaked
             -- through catch-up ACL filters (the share row lacks talk_track
             -- content fields, producing malformed messages).
             IF to_regclass('public.talk_track_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_delete_talk_track_shares ON talk_track_shares;
                 DROP TRIGGER IF EXISTS trg_realtime_update_talk_track_shares ON talk_track_shares;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Hotfix: DB-level UPDATE triggers emit duplicate realtime mutations for
    // app-driven writes because the websocket path already persists+broadcasts
    // the same logical mutation. Keep DELETE triggers as the safety net for
    // manual SQL hard-deletes, but drop UPDATE triggers to stop duplicate fanout.
    sqlx::query(
        "DO $$
         BEGIN
             IF to_regclass('public.vault_account_notes') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_notes ON vault_account_notes;
             END IF;
             IF to_regclass('public.vault_account_comments') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_comments ON vault_account_comments;
             END IF;
             IF to_regclass('public.vault_account_tasks') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_tasks ON vault_account_tasks;
             END IF;
             IF to_regclass('public.vault_sessions') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_sessions ON vault_sessions;
             END IF;
             IF to_regclass('public.vault_session_notes') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_session_notes ON vault_session_notes;
             END IF;
             IF to_regclass('public.vault_transcriptions') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_transcriptions ON vault_transcriptions;
             END IF;
             IF to_regclass('public.vault_pinned_resources') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_pinned_resources ON vault_pinned_resources;
             END IF;
             IF to_regclass('public.vault_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_people ON vault_people;
             END IF;
             IF to_regclass('public.vault_account_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_account_people ON vault_account_people;
             END IF;
             IF to_regclass('public.vault_session_people') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_session_people ON vault_session_people;
             END IF;
             IF to_regclass('public.vault_talk_tracks') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_talk_tracks ON vault_talk_tracks;
             END IF;
             IF to_regclass('public.vaults') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vaults ON vaults;
             END IF;
             IF to_regclass('public.vault_members') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_members ON vault_members;
             END IF;
             IF to_regclass('public.vault_vocabulary_terms') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_vocabulary_terms ON vault_vocabulary_terms;
             END IF;
             IF to_regclass('public.vault_acronyms_terms') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_vault_acronyms_terms ON vault_acronyms_terms;
             END IF;
             IF to_regclass('public.account_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_account_shares ON account_shares;
             END IF;
             IF to_regclass('public.session_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_session_shares ON session_shares;
             END IF;
             IF to_regclass('public.talk_track_shares') IS NOT NULL THEN
                 DROP TRIGGER IF EXISTS trg_realtime_update_talk_track_shares ON talk_track_shares;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Calendar event identity is workspace-scoped. A user may intentionally
    // materialize the same calendar event in multiple workspaces; a global
    // owner/event unique index caused one workspace's session to overwrite or
    // remap another workspace's row.
    sqlx::query("DROP INDEX IF EXISTS ux_vault_sessions_owner_calendar_event")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_sessions_vault_owner_calendar_event
         ON vault_sessions(vault_id, owner_email, calendar_event_id)
         WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''",
    )
    .execute(&db.pool)
    .await?;

    sqlx::raw_sql(include_str!("account_update_history.sql"))
        .execute(&db.pool)
        .await?;

    sqlx::query(include_str!("backfill_imported_comment_times.sql"))
        .execute(&db.pool)
        .await?;

    crate::account_merge::initialize(&db.pool).await?;

    // Install RLS last so schema/data migrations always run as the owner. The
    // runtime role is selected only inside an authorized workspace context.
    install_workspace_row_level_security(db).await?;

    // Saved email remains private to its importing mailbox even within a vault.
    sqlx::query("DROP POLICY IF EXISTS ida_email_mailbox_isolation ON account_email_archive")
        .execute(&db.pool)
        .await?;
    sqlx::query(
        "CREATE POLICY ida_email_mailbox_isolation ON account_email_archive AS RESTRICTIVE
         USING (mailbox_email = current_setting('ida.actor_email', true))
         WITH CHECK (mailbox_email = current_setting('ida.actor_email', true))",
    )
    .execute(&db.pool)
    .await?;

    Ok(())
}

async fn normalize_cloud_timestamps_to_seconds(db: &CloudDB) -> Result<()> {
    const TIMESTAMP_COLUMNS: &[(&str, &[&str])] = &[
        ("organizations", &["created_at"]),
        ("user_permissions", &["created_at"]),
        ("vaults", &["created_at", "updated_at"]),
        ("vault_members", &["created_at"]),
        ("document_chunks", &["created_at", "updated_at"]),
        ("organization_domains", &["created_at"]),
        ("email_download_requests", &["created_at"]),
        (
            "users",
            &[
                "access_expires_at",
                "beta_invite_sent_at",
                "trial_started_at",
                "converted_to_paid_at",
                "created_at",
                "last_login_at",
            ],
        ),
        ("stripe_customers", &["created_at", "updated_at"]),
        ("bug_reports", &["created_at"]),
        ("vault_accounts", &["created_at", "updated_at"]),
        ("vault_account_notes", &["created_at", "updated_at"]),
        ("vault_account_comments", &["created_at", "updated_at"]),
        ("vault_account_tasks", &["created_at", "updated_at"]),
        ("vault_sessions", &["created_at", "updated_at"]),
        ("vault_session_notes", &["created_at", "updated_at"]),
        ("vault_transcriptions", &["timestamp", "updated_at"]),
        ("vault_pinned_resources", &["timestamp", "updated_at"]),
        ("vault_talk_tracks", &["created_at", "updated_at"]),
        ("account_shares", &["created_at"]),
        ("session_shares", &["created_at"]),
        ("talk_track_shares", &["created_at"]),
        ("org_vocabulary", &["created_at", "updated_at"]),
        ("org_acronyms", &["created_at", "updated_at"]),
        ("vault_vocabulary_terms", &["created_at", "updated_at"]),
        ("vault_acronyms_terms", &["created_at", "updated_at"]),
        (
            "web_sessions",
            &["access_token_expires_at", "expires_at", "created_at"],
        ),
        ("vault_people", &["created_at", "updated_at"]),
        ("vault_account_people", &["created_at", "updated_at"]),
        ("vault_session_people", &["created_at", "updated_at"]),
    ];

    for (table, columns) in TIMESTAMP_COLUMNS {
        let set_clause = columns
            .iter()
            .map(|column| {
                format!(
                    "{column} = CASE WHEN {column} > 100000000000 THEN {column} / 1000 ELSE {column} END"
                )
            })
            .collect::<Vec<_>>()
            .join(", ");

        let where_clause = columns
            .iter()
            .map(|column| format!("{column} > 100000000000"))
            .collect::<Vec<_>>()
            .join(" OR ");

        let sql = format!("UPDATE {table} SET {set_clause} WHERE {where_clause}");
        sqlx::query(&sql).execute(&db.pool).await?;
    }

    // Normalize CRDT state clocks that may have been corrupted to millis.
    // Each field's clock value > 100B is assumed millis and divided by 1000.
    const CRDT_TABLES: &[&str] = &[
        "vault_account_notes",
        "vault_account_tasks",
        "vault_session_notes",
        "vault_talk_tracks",
        "vault_account_comments",
    ];

    for table in CRDT_TABLES {
        if sqlx::query_scalar::<_, bool>(&format!(
            "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name = '{table}' AND column_name = 'crdt_state')"
        ))
        .fetch_one(&db.pool)
        .await
        .unwrap_or(false)
        {
            // Use a PL/pgSQL block to iterate over rows with millis-range clocks
            // and divide each field clock by 1000.
            let repair_sql = format!(
                "UPDATE {table} SET crdt_state = (
                    SELECT jsonb_build_object(
                        'version', COALESCE(crdt_state->'version', '1'::jsonb),
                        'fields', (
                            SELECT jsonb_object_agg(
                                key,
                                jsonb_build_object(
                                    'clock', CASE WHEN (value->>'clock')::bigint > 100000000000
                                                  THEN (value->>'clock')::bigint / 1000
                                                  ELSE (value->>'clock')::bigint END,
                                    'actor', value->>'actor'
                                )
                            )
                            FROM jsonb_each(crdt_state->'fields')
                        )
                    )
                )
                WHERE crdt_state IS NOT NULL
                  AND EXISTS (
                      SELECT 1 FROM jsonb_each(crdt_state->'fields')
                      WHERE (value->>'clock')::bigint > 100000000000
                  )"
            );
            sqlx::query(&repair_sql).execute(&db.pool).await.ok();
        }
    }

    Ok(())
}

async fn harden_user_entitlements(db: &CloudDB) -> Result<()> {
    // Complimentary access is now represented as beta access everywhere.
    let merged_complimentary = sqlx::query(
        "UPDATE users
         SET access_source = 'beta'
         WHERE access_source = 'comp'",
    )
    .execute(&db.pool)
    .await?;
    if merged_complimentary.rows_affected() > 0 {
        info!(
            count = merged_complimentary.rows_affected(),
            "Merged complimentary entitlements into beta access"
        );
    }

    // Unknown or internally inconsistent values fail closed. This cleanup runs before
    // constraints are installed so older deployments converge safely.
    sqlx::query(
        "UPDATE users
         SET access_source = 'none',
             access_status = 'inactive',
             access_expires_at = NULL
         WHERE access_source NOT IN ('none', 'trial', 'beta', 'paid')
            OR access_status NOT IN ('inactive', 'trialing', 'active', 'expired', 'canceled')
            OR (access_source = 'none' AND access_status <> 'inactive')
            OR (access_source = 'trial'
                AND access_status NOT IN ('trialing', 'expired'))
            OR (access_source = 'paid'
                AND access_status NOT IN ('trialing', 'active', 'expired', 'canceled'))
            OR (access_source = 'beta'
                AND access_status NOT IN ('active', 'expired', 'canceled'))",
    )
    .execute(&db.pool)
    .await?;

    // Entitlements with a required period cannot become permanent because an expiry
    // was omitted. Any bounded grant whose deadline passed is represented as expired.
    sqlx::query(
        "UPDATE users
         SET access_status = 'expired'
         WHERE access_source IN ('trial', 'paid')
           AND access_status IN ('active', 'trialing')
           AND (access_expires_at IS NULL
                OR access_expires_at <= EXTRACT(EPOCH FROM NOW())::BIGINT)",
    )
    .execute(&db.pool)
    .await?;
    sqlx::query(
        "UPDATE users
         SET access_status = 'expired'
         WHERE access_source = 'beta'
           AND access_status = 'active'
           AND access_expires_at IS NOT NULL
           AND access_expires_at <= EXTRACT(EPOCH FROM NOW())::BIGINT",
    )
    .execute(&db.pool)
    .await?;

    // Replace older constraints that do not admit the automatic trial source.
    sqlx::query(
        "DO $$
         DECLARE source_definition TEXT;
         DECLARE state_definition TEXT;
         BEGIN
             SELECT pg_get_constraintdef(oid)
             INTO source_definition
             FROM pg_constraint
             WHERE conname = 'users_access_source_check'
               AND conrelid = 'users'::regclass;
             IF source_definition NOT LIKE '%''trial''%'
                OR source_definition LIKE '%''comp''%' THEN
                 ALTER TABLE users DROP CONSTRAINT users_access_source_check;
             END IF;

             SELECT pg_get_constraintdef(oid)
             INTO state_definition
             FROM pg_constraint
             WHERE conname = 'users_access_state_check'
               AND conrelid = 'users'::regclass;
             IF state_definition NOT LIKE '%''trial''%'
                OR state_definition LIKE '%''comp''%' THEN
                 ALTER TABLE users DROP CONSTRAINT users_access_state_check;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await?;

    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (
                 SELECT 1
                 FROM pg_constraint
                 WHERE conname = 'users_access_source_check'
                   AND conrelid = 'users'::regclass
             ) THEN
                 ALTER TABLE users
                     ADD CONSTRAINT users_access_source_check
                     CHECK (access_source IN ('none', 'trial', 'beta', 'paid'));
             END IF;
             IF NOT EXISTS (
                 SELECT 1
                 FROM pg_constraint
                 WHERE conname = 'users_access_status_check'
                   AND conrelid = 'users'::regclass
             ) THEN
                 ALTER TABLE users
                     ADD CONSTRAINT users_access_status_check
                     CHECK (access_status IN ('inactive', 'trialing', 'active', 'expired', 'canceled'));
             END IF;
             IF NOT EXISTS (
                 SELECT 1
                 FROM pg_constraint
                 WHERE conname = 'users_access_state_check'
                   AND conrelid = 'users'::regclass
             ) THEN
                 ALTER TABLE users
                     ADD CONSTRAINT users_access_state_check
                     CHECK (
                         (access_source = 'none'
                          AND access_status = 'inactive'
                          AND access_expires_at IS NULL)
                         OR
                         (access_source = 'trial'
                          AND access_status IN ('trialing', 'expired')
                          AND access_expires_at IS NOT NULL)
                         OR
                         (access_source = 'paid'
                          AND access_status IN ('trialing', 'active', 'expired', 'canceled')
                          AND (
                              access_status IN ('expired', 'canceled')
                              OR access_expires_at IS NOT NULL
                          ))
                         OR
                         (access_source = 'beta'
                          AND access_status IN ('active', 'expired', 'canceled'))
                     );
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await?;

    Ok(())
}

async fn coalesce_people_ids_by_email(db: &CloudDB) -> Result<()> {
    let groups: Vec<(String, String)> = sqlx::query_as(
        "SELECT vault_id, lower(canonical_email) AS canonical_email
         FROM vault_people
         WHERE canonical_email IS NOT NULL AND trim(canonical_email) != ''
         GROUP BY vault_id, lower(canonical_email)
         HAVING COUNT(*) > 1",
    )
    .fetch_all(&db.pool)
    .await?;

    if groups.is_empty() {
        return Ok(());
    }

    let now = chrono::Utc::now().timestamp();

    for (vault_id, canonical_email) in groups {
        let mut tx = db.pool.begin().await?;
        let people: Vec<(String, bool, i64, i64)> = sqlx::query_as(
            "SELECT id, deleted, updated_at, created_at
             FROM vault_people
             WHERE vault_id = $1 AND lower(canonical_email) = $2
             ORDER BY deleted ASC, updated_at DESC, created_at DESC, id ASC",
        )
        .bind(&vault_id)
        .bind(&canonical_email)
        .fetch_all(&mut *tx)
        .await?;

        let Some((canonical_person_id, _, _, _)) = people.first().cloned() else {
            tx.commit().await?;
            continue;
        };

        for (duplicate_person_id, _, _, _) in people.into_iter().skip(1) {
            let account_links: Vec<(String, String, Option<String>, i64)> = sqlx::query_as(
                "SELECT id, account_id, override_role, updated_at
                 FROM vault_account_people
                 WHERE vault_id = $1 AND person_id = $2 AND deleted = false",
            )
            .bind(&vault_id)
            .bind(&duplicate_person_id)
            .fetch_all(&mut *tx)
            .await?;

            for (link_id, account_id, override_role, link_updated_at) in account_links {
                let canonical_link: Option<(String, Option<String>, i64)> = sqlx::query_as(
                    "SELECT id, override_role, updated_at
                     FROM vault_account_people
                     WHERE vault_id = $1 AND account_id = $2 AND person_id = $3 AND deleted = false
                     LIMIT 1",
                )
                .bind(&vault_id)
                .bind(&account_id)
                .bind(&canonical_person_id)
                .fetch_optional(&mut *tx)
                .await?;

                if let Some((canonical_link_id, canonical_role, canonical_updated_at)) =
                    canonical_link
                {
                    sqlx::query(
                        "UPDATE vault_account_people
                         SET override_role = COALESCE(override_role, $2),
                             updated_at = GREATEST(updated_at, $3),
                             deleted = false
                         WHERE id = $1",
                    )
                    .bind(&canonical_link_id)
                    .bind(canonical_role.or(override_role))
                    .bind(canonical_updated_at.max(link_updated_at).max(now))
                    .execute(&mut *tx)
                    .await?;

                    sqlx::query(
                        "UPDATE vault_account_people
                         SET deleted = true, updated_at = GREATEST(updated_at, $2)
                         WHERE id = $1",
                    )
                    .bind(&link_id)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                } else {
                    sqlx::query(
                        "UPDATE vault_account_people
                         SET person_id = $1, updated_at = GREATEST(updated_at, $2), deleted = false
                         WHERE id = $3",
                    )
                    .bind(&canonical_person_id)
                    .bind(now.max(link_updated_at))
                    .bind(&link_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }

            let session_links: Vec<(String, String, Option<String>, bool, bool, Option<String>, i64)> =
                sqlx::query_as(
                    "SELECT id, session_id, response_status, is_self, attendees_omitted, source_event_id, updated_at
                     FROM vault_session_people
                     WHERE vault_id = $1 AND person_id = $2 AND deleted = false",
                )
                .bind(&vault_id)
                .bind(&duplicate_person_id)
                .fetch_all(&mut *tx)
                .await?;

            for (
                link_id,
                session_id,
                response_status,
                is_self,
                attendees_omitted,
                source_event_id,
                link_updated_at,
            ) in session_links
            {
                let canonical_link: Option<(String, Option<String>, bool, bool, Option<String>, i64)> = sqlx::query_as(
                    "SELECT id, response_status, is_self, attendees_omitted, source_event_id, updated_at
                     FROM vault_session_people
                     WHERE vault_id = $1 AND session_id = $2 AND person_id = $3 AND deleted = false
                     LIMIT 1",
                )
                .bind(&vault_id)
                .bind(&session_id)
                .bind(&canonical_person_id)
                .fetch_optional(&mut *tx)
                .await?;

                if let Some((
                    canonical_link_id,
                    canonical_status,
                    canonical_is_self,
                    canonical_attendees_omitted,
                    canonical_source_event_id,
                    canonical_updated_at,
                )) = canonical_link
                {
                    sqlx::query(
                        "UPDATE vault_session_people
                         SET response_status = COALESCE(response_status, $2),
                             is_self = (is_self OR $3),
                             attendees_omitted = (attendees_omitted OR $4),
                             source_event_id = COALESCE(source_event_id, $5),
                             updated_at = GREATEST(updated_at, $6),
                             deleted = false
                         WHERE id = $1",
                    )
                    .bind(&canonical_link_id)
                    .bind(canonical_status.or(response_status))
                    .bind(canonical_is_self || is_self)
                    .bind(canonical_attendees_omitted || attendees_omitted)
                    .bind(canonical_source_event_id.or(source_event_id))
                    .bind(canonical_updated_at.max(link_updated_at).max(now))
                    .execute(&mut *tx)
                    .await?;

                    sqlx::query(
                        "UPDATE vault_session_people
                         SET deleted = true, updated_at = GREATEST(updated_at, $2)
                         WHERE id = $1",
                    )
                    .bind(&link_id)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                } else {
                    sqlx::query(
                        "UPDATE vault_session_people
                         SET person_id = $1, updated_at = GREATEST(updated_at, $2), deleted = false
                         WHERE id = $3",
                    )
                    .bind(&canonical_person_id)
                    .bind(now.max(link_updated_at))
                    .bind(&link_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }

            sqlx::query(
                "UPDATE vault_people
                 SET deleted = true, updated_at = GREATEST(updated_at, $2)
                 WHERE id = $1 AND vault_id = $3",
            )
            .bind(&duplicate_person_id)
            .bind(now)
            .bind(&vault_id)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
    }

    // Migration: enforce referential integrity on vault_sessions.account_id.
    // First, clean orphaned account_id references that point to non-existent accounts.
    sqlx::query(
        "UPDATE vault_sessions
         SET account_id = NULL
         WHERE account_id IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM vault_accounts
               WHERE vault_accounts.id = vault_sessions.account_id
                 AND vault_accounts.vault_id = vault_sessions.vault_id
           )",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Add a non-partial unique constraint so it can serve as an FK target.
    // The partial index ux_vault_accounts_id_vault already guarantees uniqueness
    // when vault_id IS NOT NULL, but FKs cannot reference partial indexes.
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_vault_accounts_id_vault') THEN
                 ALTER TABLE vault_accounts
                 ADD CONSTRAINT uq_vault_accounts_id_vault UNIQUE (id, vault_id);
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Add a composite FK so a session cannot reference an account in another
    // workspace. NOT VALID preserves legacy orphan rows while enforcing every
    // new write.
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_sessions_account') THEN
                 ALTER TABLE vault_sessions
                 ADD CONSTRAINT fk_vault_sessions_account
                 FOREIGN KEY (account_id, vault_id)
                 REFERENCES vault_accounts(id, vault_id)
                 NOT VALID;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await
    .ok();

    // Enforce workspace-local relationship endpoints at the database boundary.
    // Existing historical orphans remain auditable under NOT VALID, while all
    // future inserts/updates are rejected unless both endpoints share a vault.
    sqlx::query(
        "DO $$
         BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_vault_sessions_id_vault') THEN
                 ALTER TABLE vault_sessions
                 ADD CONSTRAINT uq_vault_sessions_id_vault UNIQUE (id, vault_id);
             END IF;
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_account_people_account') THEN
                 ALTER TABLE vault_account_people
                 ADD CONSTRAINT fk_vault_account_people_account
                 FOREIGN KEY (account_id, vault_id)
                 REFERENCES vault_accounts(id, vault_id)
                 NOT VALID;
             END IF;
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_account_people_person') THEN
                 ALTER TABLE vault_account_people
                 ADD CONSTRAINT fk_vault_account_people_person
                 FOREIGN KEY (person_id, vault_id)
                 REFERENCES vault_people(id, vault_id)
                 NOT VALID;
             END IF;
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_session_people_session') THEN
                 ALTER TABLE vault_session_people
                 ADD CONSTRAINT fk_vault_session_people_session
                 FOREIGN KEY (session_id, vault_id)
                 REFERENCES vault_sessions(id, vault_id)
                 NOT VALID;
             END IF;
             IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vault_session_people_person') THEN
                 ALTER TABLE vault_session_people
                 ADD CONSTRAINT fk_vault_session_people_person
                 FOREIGN KEY (person_id, vault_id)
                 REFERENCES vault_people(id, vault_id)
                 NOT VALID;
             END IF;
         END $$",
    )
    .execute(&db.pool)
    .await?;

    Ok(())
}
