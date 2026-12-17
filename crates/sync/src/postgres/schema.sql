-- Infrastructure only. No application entities or seed data.
CREATE SEQUENCE IF NOT EXISTS realtime_mutation_seq;

CREATE TABLE IF NOT EXISTS realtime_mutations_log (
                server_seq BIGINT PRIMARY KEY,
                scope_type TEXT NOT NULL,
                scope_id TEXT,
                email TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at BIGINT NOT NULL
            );

CREATE INDEX IF NOT EXISTS idx_realtime_log_email_seq ON realtime_mutations_log(email, server_seq);

CREATE INDEX IF NOT EXISTS idx_realtime_log_scope_seq ON realtime_mutations_log(scope_type, scope_id, server_seq);

CREATE TABLE IF NOT EXISTS realtime_mutation_claims (
                email TEXT NOT NULL,
                mutation_id TEXT NOT NULL,
                claimed_at BIGINT NOT NULL,
                server_seq BIGINT,
                PRIMARY KEY (email, mutation_id)
            );

ALTER TABLE realtime_mutation_claims
             ADD COLUMN IF NOT EXISTS server_seq BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS ux_realtime_mutation_claims_mutation_id
             ON realtime_mutation_claims(mutation_id);
