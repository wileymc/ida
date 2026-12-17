//! Domain-independent synchronization rules, shared by native and WASM clients.
//! Persistence and network I/O are adapters; no application entities are registered here.
use crate::MutationAction;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const PROTOCOL_VERSION: u32 = 1;
/// Numeric JSON must remain exact when presented by a JavaScript UI.
pub const MAX_REVISION: u64 = 9_007_199_254_740_991;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Invalid(String),
}
pub type Result<T> = std::result::Result<T, Error>;

/// A module implements validation once, in Rust, for client and server.
pub trait Entity: Send + Sync {
    fn name(&self) -> &'static str;
    fn validate(&self, data: &Value) -> Result<()>;
}

#[derive(Default)]
pub struct Registry(BTreeMap<String, Box<dyn Entity>>);

impl Registry {
    pub fn register(&mut self, entity: impl Entity + 'static) -> Result<()> {
        let name = entity.name();
        if name.is_empty() || self.0.contains_key(name) {
            return Err(Error::Invalid(format!("Duplicate or empty entity: {name}")));
        }
        self.0.insert(name.to_owned(), Box::new(entity));
        Ok(())
    }

    pub fn validate(&self, name: &str, data: Option<&Value>) -> Result<()> {
        let entity = self
            .0
            .get(name)
            .ok_or_else(|| Error::Invalid(format!("Unregistered entity: {name}")))?;
        if let Some(data) = data {
            entity.validate(data)?;
        }
        Ok(())
    }

    pub fn names(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Command {
    pub protocol_version: u32,
    pub mutation_id: String,
    pub actor: String,
    pub entity: String,
    pub id: String,
    pub scope: String,
    pub action: MutationAction,
    pub base_revision: u64,
    pub data: Option<Value>,
}

impl Command {
    pub fn validate(&self, registry: &Registry) -> Result<()> {
        self.validate_envelope()?;
        registry.validate(&self.entity, self.data.as_ref())
    }

    pub fn validate_envelope(&self) -> Result<()> {
        if self.protocol_version != PROTOCOL_VERSION || self.base_revision > MAX_REVISION {
            return Err(Error::Invalid("Unsupported sync protocol version".into()));
        }
        for field in [&self.mutation_id, &self.actor, &self.id, &self.scope] {
            if field.is_empty() || field.len() > 256 {
                return Err(Error::Invalid("Invalid mutation identity or scope".into()));
            }
        }
        match self.action {
            MutationAction::Create | MutationAction::Update if self.data.is_none() => {
                return Err(Error::Invalid("Mutation data is required".into()))
            }
            MutationAction::Delete if self.data.is_some() => {
                return Err(Error::Invalid("Delete must not contain data".into()))
            }
            _ => {}
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Event {
    pub protocol_version: u32,
    pub mutation_id: String,
    pub entity: String,
    pub id: String,
    pub scope: String,
    pub revision: u64,
    pub data: Option<Value>, // None is a durable tombstone.
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Changes {
    pub protocol_version: u32,
    pub events: Vec<Event>,
    pub cursor: u64,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pending {
    pub command: Command,
    pub error: Option<String>,
}

/// Persist this atomically after each transition. Canonical rows and optimistic
/// pending writes are separate so a rejected operation cannot poison the cache.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClientState {
    pub protocol_version: u32,
    pub namespace: String,
    pub actor: String,
    pub scope: String,
    pub cursor: u64,
    pub records: BTreeMap<String, Event>,
    pub pending: Vec<Pending>,
}

fn key(entity: &str, id: &str) -> String {
    // JSON tuple encoding avoids delimiter collisions in identifiers.
    serde_json::to_string(&(entity, id)).expect("string tuple")
}

impl ClientState {
    pub fn new(namespace: &str, actor: &str, scope: &str) -> Result<Self> {
        if [namespace, actor, scope].iter().any(|s| s.is_empty()) {
            return Err(Error::Invalid(
                "Namespace, actor and scope are required".into(),
            ));
        }
        Ok(Self {
            protocol_version: PROTOCOL_VERSION,
            namespace: namespace.into(),
            actor: actor.into(),
            scope: scope.into(),
            cursor: 0,
            records: BTreeMap::new(),
            pending: Vec::new(),
        })
    }

    pub fn check_identity(&self, namespace: &str, actor: &str, scope: &str) -> Result<()> {
        if self.protocol_version != PROTOCOL_VERSION
            || self.namespace != namespace
            || self.actor != actor
            || self.scope != scope
        {
            return Err(Error::Invalid(
                "Stored sync context does not match authenticated application context".into(),
            ));
        }
        Ok(())
    }

    pub fn enqueue(&mut self, registry: &Registry, command: Command) -> Result<()> {
        command.validate(registry)?;
        if command.scope != self.scope || command.actor != self.actor {
            return Err(Error::Invalid("Mutation scope mismatch".into()));
        }
        if self.pending.iter().any(|p| {
            p.command.mutation_id == command.mutation_id
                || (p.command.entity == command.entity && p.command.id == command.id)
        }) {
            return Err(Error::Invalid(
                "This record already has a pending change".into(),
            ));
        }
        let current = self.records.get(&key(&command.entity, &command.id));
        let revision = current.map_or(0, |r| r.revision);
        if command.base_revision != revision {
            return Err(Error::Invalid("Stale local revision".into()));
        }
        match command.action {
            MutationAction::Create if current.is_some() => {
                return Err(Error::Invalid("Record identity already exists".into()))
            }
            MutationAction::Update | MutationAction::Delete
                if current.is_none_or(|r| r.data.is_none()) =>
            {
                return Err(Error::Invalid("Record does not exist".into()))
            }
            _ => {}
        }
        self.pending.push(Pending {
            command,
            error: None,
        });
        Ok(())
    }

    /// Canonical acceptance removes the matching outbox entry. A successful send
    /// never does. Applying a response does NOT advance the ordered pull cursor.
    pub fn accept(&mut self, registry: &Registry, event: Event) -> Result<()> {
        self.validate_event(registry, &event)?;
        if let Some(pending) = self
            .pending
            .iter()
            .find(|p| p.command.mutation_id == event.mutation_id)
        {
            if pending.command.entity != event.entity || pending.command.id != event.id {
                return Err(Error::Invalid("Receipt identity mismatch".into()));
            }
        }
        let record_key = key(&event.entity, &event.id);
        if self
            .records
            .get(&record_key)
            .is_none_or(|old| old.revision < event.revision)
        {
            self.records.insert(record_key, event.clone());
        }
        self.pending
            .retain(|p| p.command.mutation_id != event.mutation_id);
        Ok(())
    }

    fn validate_event(&self, registry: &Registry, event: &Event) -> Result<()> {
        if event.protocol_version != PROTOCOL_VERSION
            || event.scope != self.scope
            || event.revision > MAX_REVISION
            || event.revision == 0
            || event.id.is_empty()
            || event.mutation_id.is_empty()
        {
            return Err(Error::Invalid("Invalid canonical event or scope".into()));
        }
        registry.validate(&event.entity, event.data.as_ref())
    }

    /// Validate the whole page before applying any rows or advancing its cursor.
    /// Store the resulting state in one database transaction.
    pub fn apply_changes(&mut self, registry: &Registry, page: Changes) -> Result<()> {
        if page.protocol_version != PROTOCOL_VERSION || page.cursor > MAX_REVISION {
            return Err(Error::Invalid("Unsupported sync protocol version".into()));
        }
        let mut previous = 0;
        for event in &page.events {
            self.validate_event(registry, event)?;
            if event.revision <= previous || event.revision > page.cursor {
                return Err(Error::Invalid("Unordered or incomplete change page".into()));
            }
            previous = event.revision;
        }
        let mut next = self.clone();
        for event in page.events {
            next.accept(registry, event)?;
        }
        next.cursor = next.cursor.max(page.cursor);
        *self = next;
        Ok(())
    }

    pub fn reject(&mut self, mutation_id: &str, reason: String) {
        if let Some(p) = self
            .pending
            .iter_mut()
            .find(|p| p.command.mutation_id == mutation_id)
        {
            p.error = Some(reason);
        }
    }

    pub fn discard(&mut self, mutation_id: &str) {
        self.pending
            .retain(|p| p.command.mutation_id != mutation_id);
    }

    pub fn rows(&self, entity: &str) -> Vec<Value> {
        let mut rows: BTreeMap<String, Value> = self
            .records
            .values()
            .filter(|r| r.entity == entity)
            .filter_map(|r| {
                r.data.as_ref().map(|data| {
                    (
                        r.id.clone(),
                        serde_json::json!({
                            "id": r.id, "revision": r.revision, "data": data, "pending": false
                        }),
                    )
                })
            })
            .collect();
        for pending in &self.pending {
            let c = &pending.command;
            if c.entity != entity || pending.error.is_some() {
                continue;
            }
            if let Some(data) = &c.data {
                rows.insert(
                    c.id.clone(),
                    serde_json::json!({
                        "id": c.id, "revision": c.base_revision, "data": data, "pending": true
                    }),
                );
            } else {
                rows.remove(&c.id);
            }
        }
        rows.into_values().collect()
    }
}
