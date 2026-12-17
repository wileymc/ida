use super::*;

pub(super) async fn initialize(pool: &PgPool) -> Result<()> {
    // Mailbox credentials outlive login sessions. No provider tokens or message
    // bodies belong in the work queue. Account history remains in the archive.
    sqlx::raw_sql(
        "ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS gmail_connection_attempt_at BIGINT NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS gmail_connections (
            mailbox_email TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
            credentials BYTEA NOT NULL,
            history_id TEXT,
            history_page_token TEXT,
            failure_count INTEGER NOT NULL DEFAULT 0,
            watch_expires_at BIGINT,
            next_sync_at BIGINT NOT NULL DEFAULT 0,
            lease_until BIGINT NOT NULL DEFAULT 0,
            lease_token TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            last_success_at BIGINT,
            last_error TEXT,
            updated_at BIGINT NOT NULL
        );
        ALTER TABLE gmail_connections ADD COLUMN IF NOT EXISTS history_page_token TEXT;
        ALTER TABLE gmail_connections ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_gmail_connections_due ON gmail_connections(next_sync_at);
        CREATE TABLE IF NOT EXISTS gmail_account_backfill (
            mailbox_email TEXT NOT NULL REFERENCES gmail_connections(mailbox_email) ON DELETE CASCADE,
            vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
            account_id TEXT NOT NULL,
            domains TEXT NOT NULL,
            page_token TEXT,
            completed BOOLEAN NOT NULL DEFAULT false,
            updated_at BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY(mailbox_email, vault_id, account_id)
        );
        CREATE TABLE IF NOT EXISTS gmail_thread_jobs (
            mailbox_email TEXT NOT NULL REFERENCES gmail_connections(mailbox_email) ON DELETE CASCADE,
            thread_id TEXT NOT NULL,
            revision BIGINT NOT NULL DEFAULT 1,
            priority INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY(mailbox_email, thread_id)
        );
        ALTER TABLE gmail_thread_jobs ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_gmail_thread_jobs_due ON gmail_thread_jobs(mailbox_email, next_attempt_at);"
    ).execute(pool).await?;
    Ok(())
}
