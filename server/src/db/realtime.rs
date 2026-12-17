use super::*;

// Compatibility facade: implementation lives in the application-independent crate.
impl CloudDB {
    pub async fn claim_realtime_mutation(
        &self,
        email: &str,
        mutation_id: &str,
    ) -> Result<(bool, Option<(String, String, Option<String>, String)>)> {
        sync::server::SyncStore::new(self.pool.clone())
            .claim_realtime_mutation(email, mutation_id)
            .await
    }

    pub async fn release_realtime_mutation_claim(
        &self,
        email: &str,
        mutation_id: &str,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .release_realtime_mutation_claim(email, mutation_id)
            .await
    }

    pub async fn log_realtime_mutation_with_claim(
        &self,
        scope_type: &str,
        scope_id: Option<&str>,
        email: &str,
        server_seq: i64,
        message: &str,
        mutation_id: Option<&str>,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .log_realtime_mutation_with_claim(
                scope_type,
                scope_id,
                email,
                server_seq,
                message,
                mutation_id,
            )
            .await
    }

    pub async fn create_realtime_listener(&self) -> Result<sqlx::postgres::PgListener> {
        sync::server::SyncStore::new(self.pool.clone())
            .create_realtime_listener()
            .await
    }

    pub async fn notify_realtime_broadcast(&self, email: &str, message: &str) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .notify_realtime_broadcast(email, message)
            .await
    }

    pub async fn notify_realtime_broadcast_scope(
        &self,
        scope_type: &str,
        email: Option<&str>,
        scope_id: Option<&str>,
        message: &str,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .notify_realtime_broadcast_scope(scope_type, email, scope_id, message)
            .await
    }

    pub async fn notify_realtime_broadcast_from_instance(
        &self,
        source_instance_id: &str,
        email: &str,
        message: &str,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .notify_realtime_broadcast_from_instance(source_instance_id, email, message)
            .await
    }

    pub async fn notify_realtime_broadcast_scope_from_instance(
        &self,
        source_instance_id: &str,
        scope_type: &str,
        email: Option<&str>,
        scope_id: Option<&str>,
        message: &str,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .notify_realtime_broadcast_scope_from_instance(
                source_instance_id,
                scope_type,
                email,
                scope_id,
                message,
            )
            .await
    }

    pub async fn get_realtime_mutation_by_seq(
        &self,
        server_seq: i64,
    ) -> Result<Option<(String, Option<String>, String, String)>> {
        sync::server::SyncStore::new(self.pool.clone())
            .get_realtime_mutation_by_seq(server_seq)
            .await
    }

    pub async fn next_realtime_sequence(&self) -> Result<i64> {
        sync::server::SyncStore::new(self.pool.clone())
            .next_realtime_sequence()
            .await
    }

    pub async fn next_realtime_sequences(&self, count: i64) -> Result<Vec<i64>> {
        sync::server::SyncStore::new(self.pool.clone())
            .next_realtime_sequences(count)
            .await
    }

    pub async fn get_realtime_head_seq(&self) -> Result<i64> {
        sync::server::SyncStore::new(self.pool.clone())
            .get_realtime_head_seq()
            .await
    }

    pub async fn log_realtime_mutation(
        &self,
        scope_type: &str,
        scope_id: Option<&str>,
        email: &str,
        server_seq: i64,
        message: &str,
    ) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .log_realtime_mutation(scope_type, scope_id, email, server_seq, message)
            .await
    }

    pub async fn list_realtime_mutations_since_limit(
        &self,
        email: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        sync::server::SyncStore::new(self.pool.clone())
            .list_realtime_mutations_since_limit(email, since_seq, limit)
            .await
    }

    pub async fn list_realtime_vault_mutations_since_limit(
        &self,
        vault_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        sync::server::SyncStore::new(self.pool.clone())
            .list_realtime_vault_mutations_since_limit(vault_id, since_seq, limit)
            .await
    }

    pub async fn list_realtime_org_mutations_since_limit(
        &self,
        org_id: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<Vec<(i64, String)>> {
        sync::server::SyncStore::new(self.pool.clone())
            .list_realtime_org_mutations_since_limit(org_id, since_seq, limit)
            .await
    }
}
