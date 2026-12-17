CREATE TABLE IF NOT EXISTS account_research_jobs (
    vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    domain TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at BIGINT NOT NULL,
    lease_token TEXT,
    lease_until BIGINT NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (vault_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_account_research_due
    ON account_research_jobs(next_attempt_at) WHERE status IN ('pending', 'running');
