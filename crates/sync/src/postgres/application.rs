//! Opt-in typed application modules. No IDA schema or application routes.
use crate::{Changes, Command, Entity, Event, MutationAction, PROTOCOL_VERSION};
use anyhow::{bail, Result};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

#[derive(Debug, thiserror::Error)]
pub enum Rejection {
    #[error("Forbidden mutation scope or role")]
    Forbidden,
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Invalid mutation: {0}")]
    Invalid(String),
}

pub type ApplyFuture<'a> = Pin<Box<dyn Future<Output = Result<Option<Value>>> + Send + 'a>>;

pub trait ServerEntity: Entity {
    /// Execute business persistence in the same transaction as the receipt and log.
    /// No external side effects here: write an application outbox for those.
    fn apply<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        command: &'a Command,
    ) -> ApplyFuture<'a>;
}

/// Construct ONLY after authenticating the request and authorizing its scope.
/// Authentication/roles belong to the host application, never to client payloads.
#[derive(Clone)]
pub struct Access {
    pub actor: String,
    pub scope: String,
    pub can_write: bool,
}

#[derive(Clone)]
pub struct ApplicationSync {
    pool: PgPool,
    entities: Arc<BTreeMap<String, Box<dyn ServerEntity>>>,
}

impl ApplicationSync {
    pub fn new(pool: PgPool, entities: Vec<Box<dyn ServerEntity>>) -> Result<Self> {
        let mut registered = BTreeMap::new();
        for entity in entities {
            let name = entity.name().to_owned();
            if name.is_empty() || registered.insert(name.clone(), entity).is_some() {
                bail!("Duplicate or empty entity: {name}");
            }
        }
        Ok(Self {
            pool,
            entities: Arc::new(registered),
        })
    }

    pub fn entities(&self) -> Vec<String> {
        self.entities.keys().cloned().collect()
    }

    pub async fn migrate(&self) -> Result<()> {
        super::SyncStore::new(self.pool.clone()).migrate().await?;
        sqlx::raw_sql(include_str!("application.sql"))
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn submit(&self, access: &Access, command: &Command) -> Result<Event> {
        if !access.can_write
            || access.actor.is_empty()
            || access.actor != command.actor
            || access.scope != command.scope
        {
            bail!(Rejection::Forbidden);
        }
        let entity = self.entities.get(&command.entity).ok_or_else(|| {
            anyhow::anyhow!(Rejection::Invalid(format!(
                "Unregistered entity: {}",
                command.entity
            )))
        })?;
        command.validate_envelope()?;
        if let Some(data) = &command.data {
            entity.validate(data)?;
        }

        let mut tx = self.pool.begin().await?;
        // Serialize allocation through commit. Sequence allocation by itself does
        // not guarantee commit order and can otherwise skip late commits on pull.
        sqlx::query("SELECT pg_advisory_xact_lock(76119423001)")
            .execute(&mut *tx)
            .await?;
        let previous: Option<(String, String, Value, Value)> = sqlx::query_as(
            "SELECT actor, scope, command, event FROM foundation_receipts WHERE mutation_id = $1",
        )
        .bind(&command.mutation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((actor, scope, original, event)) = previous {
            if actor != access.actor
                || scope != access.scope
                || original != serde_json::to_value(command)?
            {
                bail!(Rejection::Invalid(
                    "Mutation ID reused with different identity or content".into()
                ));
            }
            return Ok(serde_json::from_value(event)?);
        }
        let current: Option<(i64, bool)> = sqlx::query_as(
            "SELECT revision, deleted FROM foundation_versions WHERE scope = $1 AND entity = $2 AND id = $3")
            .bind(&access.scope).bind(&command.entity).bind(&command.id)
            .fetch_optional(&mut *tx).await?;
        if current.map_or(0, |r| r.0 as u64) != command.base_revision {
            bail!(Rejection::Conflict("record changed since this edit".into()));
        }
        match command.action {
            MutationAction::Create if current.is_some() => {
                bail!(Rejection::Conflict("identity already exists".into()))
            }
            MutationAction::Update | MutationAction::Delete if current.is_none_or(|r| r.1) => {
                bail!(Rejection::Conflict("record no longer exists".into()))
            }
            _ => {}
        }
        let data = entity.apply(&mut tx, command).await?;
        if matches!(command.action, MutationAction::Delete) != data.is_none() {
            bail!("Entity returned an invalid canonical result");
        }
        if let Some(data) = &data {
            entity.validate(data)?;
        }
        let revision: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
            .fetch_one(&mut *tx)
            .await?;
        anyhow::ensure!(
            revision > 0 && revision as u64 <= crate::MAX_REVISION,
            "Revision space exhausted"
        );
        let event = Event {
            protocol_version: PROTOCOL_VERSION,
            mutation_id: command.mutation_id.clone(),
            entity: command.entity.clone(),
            id: command.id.clone(),
            scope: access.scope.clone(),
            revision: revision as u64,
            data,
        };
        sqlx::query("INSERT INTO foundation_versions(scope, entity, id, revision, deleted) VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT(scope,entity,id) DO UPDATE SET revision=EXCLUDED.revision, deleted=EXCLUDED.deleted")
            .bind(&event.scope).bind(&event.entity).bind(&event.id).bind(revision).bind(event.data.is_none())
            .execute(&mut *tx).await?;
        sqlx::query("INSERT INTO realtime_mutations_log(server_seq, scope_type, scope_id, email, message, created_at)
            VALUES ($1,'vault',$2,$3,$4,$5)")
            .bind(revision).bind(&event.scope).bind(&access.actor)
            .bind(serde_json::to_string(&event)?).bind(chrono::Utc::now().timestamp_millis())
            .execute(&mut *tx).await?;
        sqlx::query("INSERT INTO foundation_receipts(mutation_id,actor,scope,command,event) VALUES($1,$2,$3,$4,$5)")
            .bind(&event.mutation_id).bind(&access.actor).bind(&event.scope)
            .bind(serde_json::to_value(command)?).bind(serde_json::to_value(&event)?)
            .execute(&mut *tx).await?;
        // Delivered only on commit. Receivers use the durable log for recovery.
        sqlx::query("SELECT pg_notify('realtime_broadcast', $1)")
            .bind(serde_json::json!({"scope_id": event.scope, "server_seq": revision}).to_string())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(event)
    }

    pub async fn changes(&self, access: &Access, since: u64, limit: u32) -> Result<Changes> {
        if access.actor.is_empty() || access.scope.is_empty() || since > i64::MAX as u64 {
            bail!("Invalid authenticated sync context or cursor");
        }
        let limit = limit.clamp(1, 500) as i64;
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT server_seq,message FROM realtime_mutations_log
             WHERE scope_type='vault' AND scope_id=$1 AND server_seq>$2 ORDER BY server_seq LIMIT $3")
            .bind(&access.scope).bind(since as i64).bind(limit + 1).fetch_all(&self.pool).await?;
        let has_more = rows.len() > limit as usize;
        let events: Vec<Event> = rows
            .into_iter()
            .take(limit as usize)
            .map(|(_, json)| serde_json::from_str(&json))
            .collect::<std::result::Result<_, _>>()?;
        let cursor = events.last().map_or(since, |e| e.revision);
        Ok(Changes {
            protocol_version: PROTOCOL_VERSION,
            events,
            cursor,
            has_more,
        })
    }

    /// A compact bootstrap snapshot including tombstones. Transactional writers
    /// hold the same lock, so rows and checkpoint represent one committed state.
    pub async fn snapshot(&self, access: &Access) -> Result<Changes> {
        if access.actor.is_empty() || access.scope.is_empty() {
            bail!("Invalid sync context");
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(76119423001)")
            .execute(&mut *tx)
            .await?;
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT log.message FROM foundation_versions v JOIN realtime_mutations_log log
             ON log.server_seq=v.revision WHERE v.scope=$1 ORDER BY v.revision",
        )
        .bind(&access.scope)
        .fetch_all(&mut *tx)
        .await?;
        let events: Vec<Event> = rows
            .iter()
            .map(|s| serde_json::from_str(s))
            .collect::<std::result::Result<_, _>>()?;
        let cursor = events.last().map_or(0, |e| e.revision);
        tx.commit().await?;
        Ok(Changes {
            protocol_version: PROTOCOL_VERSION,
            events,
            cursor,
            has_more: false,
        })
    }
}
