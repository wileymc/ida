//! Durable sync infrastructure shared by independently deployed applications.
//! This store performs no authentication or entity authorization. Callers must
//! authorize scopes before replay and authorize/validate entities before writes.
use anyhow::Result;
use chrono::Utc;
use sqlx::PgPool;

pub mod application;

#[derive(Clone)]
pub struct SyncStore {
    pool: PgPool,
}

impl SyncStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Run only sync infrastructure migrations, never application tables.
    /// Run migrations once per deployment, under the application's migration lock.
    pub async fn migrate(&self) -> Result<()> {
        sqlx::raw_sql(include_str!("schema.sql"))
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Claim one globally unique client mutation id across all actors and server
    /// instances. Returns `(acquired, canonical_result)`, where a canonical
    /// result also includes the actor that originally committed it. A committed
    /// log row always wins; otherwise a short lease permits crash recovery.
    pub async fn claim_realtime_mutation(
        &self,
        email: &str,
        mutation_id: &str,
    ) -> Result<(bool, Option<(String, String, Option<String>, String)>)> {
        let normalized_email = email.trim().to_lowercase();

        // Completed receipts point directly at the canonical log row. Keep the
        // append-only log out of the mutation-id lookup path entirely.
        let completed = sqlx::query_as::<_, (String, String, Option<String>, String)>(
            "SELECT claim.email, log.scope_type, log.scope_id, log.message
             FROM realtime_mutation_claims AS claim
             JOIN realtime_mutations_log AS log ON log.server_seq = claim.server_seq
             WHERE claim.mutation_id = $1",
        )
        .bind(mutation_id)
        .fetch_optional(&self.pool)
        .await?;
        if completed.is_some() {
            return Ok((false, completed));
        }

        let now = chrono::Utc::now().timestamp_millis();
        let lease_expired_before = now - 60_000;
        let acquired = sqlx::query_scalar::<_, i64>(
            "INSERT INTO realtime_mutation_claims (email, mutation_id, claimed_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (mutation_id) DO UPDATE
             SET email = EXCLUDED.email, claimed_at = EXCLUDED.claimed_at, server_seq = NULL
             WHERE realtime_mutation_claims.server_seq IS NULL
               AND realtime_mutation_claims.claimed_at < $4
             RETURNING claimed_at",
        )
        .bind(&normalized_email)
        .bind(mutation_id)
        .bind(now)
        .bind(lease_expired_before)
        .fetch_optional(&self.pool)
        .await?
        .is_some();

        if !acquired {
            // A competing instance may have completed the receipt between the
            // first read and the failed claim attempt. Replay that result rather
            // than reporting it as merely in progress.
            let completed = sqlx::query_as::<_, (String, String, Option<String>, String)>(
                "SELECT claim.email, log.scope_type, log.scope_id, log.message
                 FROM realtime_mutation_claims AS claim
                 JOIN realtime_mutations_log AS log ON log.server_seq = claim.server_seq
                 WHERE claim.mutation_id = $1",
            )
            .bind(mutation_id)
            .fetch_optional(&self.pool)
            .await?;
            if completed.is_some() {
                return Ok((false, completed));
            }
        }

        Ok((acquired, None))
    }

    /// Release a failed claim immediately so a repaired client/HTTP retry does
    /// not have to wait for the crash-recovery lease.
    pub async fn release_realtime_mutation_claim(
        &self,
        email: &str,
        mutation_id: &str,
    ) -> Result<()> {
        sqlx::query(
            "DELETE FROM realtime_mutation_claims
             WHERE email = $1 AND mutation_id = $2 AND server_seq IS NULL",
        )
        .bind(email.trim().to_lowercase())
        .bind(mutation_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Atomically append the canonical mutation and complete its idempotency
    /// receipt. A duplicate then resolves by primary key + server sequence,
    /// without scanning JSON in the append-only realtime log.
    pub async fn log_realtime_mutation_with_claim(
        &self,
        scope_type: &str,
        scope_id: Option<&str>,
        email: &str,
        server_seq: i64,
        message: &str,
        mutation_id: Option<&str>,
    ) -> Result<()> {
        let Some(mutation_id) = mutation_id else {
            return self
                .log_realtime_mutation(scope_type, scope_id, email, server_seq, message)
                .await;
        };

        let now = Utc::now().timestamp_millis();
        let normalized_email = email.trim().to_lowercase();
        let mut transaction = self.pool.begin().await?;

        sqlx::query(
            "INSERT INTO realtime_mutations_log (server_seq, scope_type, scope_id, email, message, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (server_seq) DO NOTHING",
        )
        .bind(server_seq)
        .bind(scope_type)
        .bind(scope_id)
        .bind(email)
        .bind(message)
        .bind(now)
        .execute(&mut *transaction)
        .await?;

        let receipt = sqlx::query(
            "UPDATE realtime_mutation_claims
             SET server_seq = $3
             WHERE email = $1 AND mutation_id = $2 AND server_seq IS NULL",
        )
        .bind(&normalized_email)
        .bind(mutation_id)
        .bind(server_seq)
        .execute(&mut *transaction)
        .await?;

        if receipt.rows_affected() != 1 {
            anyhow::bail!(
                "idempotency receipt missing while completing mutation {} for {}",
                mutation_id,
                normalized_email
            );
        }

        transaction.commit().await?;
        Ok(())
    }

    /// Create a PostgreSQL LISTEN connection for cross-instance realtime sync
    /// Each server instance should call this once on startup
    pub async fn create_realtime_listener(&self) -> Result<sqlx::postgres::PgListener> {
        let mut listener = sqlx::postgres::PgListener::connect_with(&self.pool).await?;
        listener.listen("realtime_broadcast").await?;
        tracing::info!("PostgreSQL LISTEN connection established for realtime sync");
        Ok(listener)
    }

    /// Broadcast a message to all server instances via PostgreSQL NOTIFY
    /// Payload format: JSON with {email: "...", message: {...}}
    /// All instances receive this and broadcast to their local WebSocket connections
    pub async fn notify_realtime_broadcast(&self, email: &str, message: &str) -> Result<()> {
        self.notify_realtime_broadcast_scope("user", Some(email), None, message)
            .await
    }

    /// Broadcast a message to all server instances with explicit scope
    pub async fn notify_realtime_broadcast_scope(
        &self,
        scope_type: &str,
        email: Option<&str>,
        scope_id: Option<&str>,
        message: &str,
    ) -> Result<()> {
        // IMPORTANT: This helper is primarily used by HTTP endpoints (e.g. /api/sync/*).
        // Those endpoints do not have access to the realtime hub, so they rely on Pg LISTEN/NOTIFY
        // to fan-out events to connected WebSocket clients.
        //
        // The PgListener intentionally skips payloads that look self-originated to avoid
        // double-broadcasting mutations that were already broadcast locally.
        // For HTTP-triggered notifications, there is no local broadcast, so we must ensure
        // the local listener processes the payload.
        self.notify_realtime_broadcast_scope_from_instance(
            "http", scope_type, email, scope_id, message,
        )
        .await
    }

    /// Same as `notify_realtime_broadcast`, but allows callers (like tests) to provide a
    /// per-server instance id. This prevents multiple server instances inside one process
    /// from incorrectly treating each other's NOTIFY payloads as self-originated.
    pub async fn notify_realtime_broadcast_from_instance(
        &self,
        source_instance_id: &str,
        email: &str,
        message: &str,
    ) -> Result<()> {
        self.notify_realtime_broadcast_scope_from_instance(
            source_instance_id,
            "user",
            Some(email),
            None,
            message,
        )
        .await
    }

    /// Same as `notify_realtime_broadcast_scope`, but allows callers to provide an explicit
    /// `source_instance_id`.
    pub async fn notify_realtime_broadcast_scope_from_instance(
        &self,
        source_instance_id: &str,
        scope_type: &str,
        email: Option<&str>,
        scope_id: Option<&str>,
        message: &str,
    ) -> Result<()> {
        let server_seq = extract_server_seq(message);
        let payload = serde_json::json!({
            "scope_type": scope_type,
            "scope_id": scope_id,
            "email": email,
            "message": message,
            "server_seq": server_seq,
            "source_instance_id": source_instance_id
        })
        .to_string();

        if payload.len() > 7500 {
            let fallback_payload = serde_json::json!({
                "scope_type": scope_type,
                "scope_id": scope_id,
                "email": email,
                "server_seq": server_seq,
                "source_instance_id": source_instance_id
            })
            .to_string();

            if fallback_payload.len() > 7500 {
                tracing::warn!(scope_type = %scope_type, len = payload.len(), fallback_len = fallback_payload.len(), "Payload too large for NOTIFY, fallback payload still too large; skipping cross-instance broadcast");
                return Ok(());
            }

            tracing::warn!(scope_type = %scope_type, len = payload.len(), server_seq = ?server_seq, "Payload too large for NOTIFY, sending lightweight catch-up signal");
            sqlx::query("SELECT pg_notify('realtime_broadcast', $1)")
                .bind(&fallback_payload)
                .execute(&self.pool)
                .await?;
            return Ok(());
        }

        sqlx::query("SELECT pg_notify('realtime_broadcast', $1)")
            .bind(&payload)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    /// Fetch a single realtime mutation by server sequence for oversized NOTIFY fallback.
    pub async fn get_realtime_mutation_by_seq(
        &self,
        server_seq: i64,
    ) -> Result<Option<(String, Option<String>, String, String)>> {
        let row: Option<(String, Option<String>, String, String)> = sqlx::query_as(
            "SELECT scope_type, scope_id, email, message
             FROM realtime_mutations_log
             WHERE server_seq = $1
             LIMIT 1",
        )
        .bind(server_seq)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row)
    }

    /// Get the next server-assigned sequence for realtime mutations
    pub async fn next_realtime_sequence(&self) -> Result<i64> {
        let seq: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
            .fetch_one(&self.pool)
            .await?;
        Ok(seq)
    }

    /// Allocate multiple realtime sequences in one roundtrip.
    pub async fn next_realtime_sequences(&self, count: i64) -> Result<Vec<i64>> {
        if count <= 0 {
            return Ok(Vec::new());
        }
        let rows: Vec<i64> = sqlx::query_scalar(
            "SELECT nextval('realtime_mutation_seq') FROM generate_series(1, $1)",
        )
        .bind(count)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Best-effort current head sequence for realtime mutations.
    /// This avoids consuming/incrementing the sequence (used for bootstrapping catch-up cursors).
    pub async fn get_realtime_head_seq(&self) -> Result<i64> {
        let head: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(server_seq), 0) FROM realtime_mutations_log")
                .fetch_one(&self.pool)
                .await
                .unwrap_or(0);
        Ok(head)
    }

    /// Persist a realtime mutation for catch-up replay
    pub async fn log_realtime_mutation(
        &self,
        scope_type: &str,
        scope_id: Option<&str>,
        email: &str,
        server_seq: i64,
        message: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO realtime_mutations_log (server_seq, scope_type, scope_id, email, message, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (server_seq) DO NOTHING",
        )
        .bind(server_seq)
        .bind(scope_type)
        .bind(scope_id)
        .bind(email)
        .bind(message)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Fetch user-scoped mutations after a sequence with limit
    pub async fn list_realtime_mutations_since_limit(
        &self,
        email: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT server_seq, message FROM realtime_mutations_log
             WHERE scope_type = 'user' AND email = $1 AND server_seq > $2
             ORDER BY server_seq ASC
             LIMIT $3",
        )
        .bind(email)
        .bind(since_seq)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Fetch vault-scoped mutations after a sequence with limit
    pub async fn list_realtime_vault_mutations_since_limit(
        &self,
        vault_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT server_seq, message FROM realtime_mutations_log
             WHERE scope_type = 'vault' AND scope_id = $1 AND server_seq > $2
             ORDER BY server_seq ASC
             LIMIT $3",
        )
        .bind(vault_id)
        .bind(since_seq)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Fetch org-scoped mutations after a sequence with limit
    pub async fn list_realtime_org_mutations_since_limit(
        &self,
        org_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT server_seq, message FROM realtime_mutations_log
             WHERE scope_type = 'org' AND scope_id = $1 AND server_seq > $2
             ORDER BY server_seq ASC
             LIMIT $3",
        )
        .bind(org_id)
        .bind(since_seq)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }
}

fn extract_server_seq(message: &str) -> Option<i64> {
    let value: serde_json::Value = serde_json::from_str(message).ok()?;
    value.get("server_seq")?.as_i64()
}
