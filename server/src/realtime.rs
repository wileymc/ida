// ============================================================================
// Realtime WebSocket Sync
// ============================================================================
//
// This module provides WebSocket-based realtime sync following the Linear pattern.
// Clients connect to /api/realtime/ws with their access token and receive
// realtime updates for their user data and organization vaults.
//
// Architecture (Multi-Instance with PostgreSQL NOTIFY):
// 1. Client sends mutation → Server persists to DB
// 2. Server sends PostgreSQL NOTIFY with the mutation payload
// 3. ALL server instances receive the NOTIFY via their PgListener
// 4. Each instance broadcasts to its local WebSocket connections
//
// This allows horizontal scaling on Fly.io (or any platform) - each instance
// only knows about its own connections, but all instances receive all mutations
// via PostgreSQL's built-in pub/sub system.
//
// Key components:
// - RealtimeHub: Manages local WebSocket connections per instance
// - PgListener: Background task that receives NOTIFY and broadcasts locally
// - handle_mutation: Persists to DB then sends NOTIFY
//
// To add a new syncable entity:
// 1. Add the data type in sync_types.rs (EntityData struct)
// 2. Add type alias: pub type EntityMutation = Mutation<EntityData>
// 3. Add variant to SyncMessage enum in sync_types.rs
// 4. Add upsert_entity and delete_entity methods to db.rs
// 5. Add handler arm to handle_mutation() below
// ============================================================================

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{collections::HashMap, future::Future, pin::Pin, sync::Arc};
use tokio::sync::{broadcast, mpsc, RwLock};
use tracing::{debug, info, warn};

use crate::auth::validate_google_token;
use crate::db::{CloudDB, CloudSessionNote};
use ida_sync::{MutationAction, PresenceUser, SessionNoteData, SyncMessage, VaultCatchUp};

fn truncate_for_log(input: &str, max_chars: usize) -> String {
    let mut chars = input.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}...[truncated]", truncated)
    } else {
        truncated
    }
}

fn mutation_payload_preview(message: &SyncMessage, max_chars: usize) -> Option<String> {
    serde_json::to_string(message)
        .ok()
        .map(|json| truncate_for_log(&json, max_chars))
}

/// Resolve the workspace touched by a client mutation before any persistence.
/// This is the centralized authorization boundary for realtime/local-first
/// writes; individual handlers may retain additional checks as defense in depth.
async fn resolve_client_mutation_vault_id(db: &CloudDB, message: &SyncMessage) -> Option<String> {
    match message {
        SyncMessage::Account(m) => match m.data.as_ref().and_then(|data| data.vault_id.clone()) {
            Some(vault_id) => Some(vault_id),
            None => db.get_account_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::Session(m) => match m.data.as_ref() {
            Some(data) if !data.vault_id.trim().is_empty() => Some(data.vault_id.clone()),
            _ => db.get_session_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountNote(m) => match m.data.as_ref() {
            Some(data) => db
                .get_account_vault_id(&data.account_id)
                .await
                .ok()
                .flatten(),
            None => db.get_account_note_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountComment(m) => match m.data.as_ref() {
            Some(data) => db
                .get_account_vault_id(&data.account_id)
                .await
                .ok()
                .flatten(),
            None => db.get_account_comment_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountTask(m) => match m.data.as_ref() {
            Some(data) if !data.vault_id.trim().is_empty() => {
                Some(data.vault_id.trim().to_string())
            }
            Some(data) if !data.account_id.trim().is_empty() => db
                .get_account_vault_id(&data.account_id)
                .await
                .ok()
                .flatten(),
            Some(_) => None,
            None => db.get_account_task_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountStageTransition(m) => match m.data.as_ref() {
            Some(data) => match data.vault_id.clone() {
                Some(vault_id) => Some(vault_id),
                None => db
                    .get_account_vault_id(&data.account_id)
                    .await
                    .ok()
                    .flatten(),
            },
            None => None,
        },
        SyncMessage::SessionNote(m) => match m.data.as_ref() {
            Some(data) => db
                .get_session_vault_id(&data.session_id)
                .await
                .ok()
                .flatten(),
            None => db.get_session_note_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::Transcription(m) => match m.data.as_ref() {
            Some(data) => db
                .get_session_vault_id(&data.session_id)
                .await
                .ok()
                .flatten(),
            None => db.get_transcription_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::PinnedResource(m) => match m.data.as_ref() {
            Some(data) => {
                if let Some(session_id) = data.session_id.as_deref() {
                    db.get_session_vault_id(session_id).await.ok().flatten()
                } else if let Some(account_id) = data.account_id.as_deref() {
                    db.get_account_vault_id(account_id).await.ok().flatten()
                } else {
                    db.get_pinned_resource_vault_id(&m.id).await.ok().flatten()
                }
            }
            None => db.get_pinned_resource_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::TalkTrack(m) => match m.data.as_ref().and_then(|data| data.vault_id.clone()) {
            Some(vault_id) => Some(vault_id),
            None => db
                .get_talk_track_vault_and_owner(&m.id)
                .await
                .ok()
                .flatten()
                .map(|(vault_id, _)| vault_id),
        },
        SyncMessage::Person(m) => match m.data.as_ref() {
            Some(data) => Some(data.vault_id.clone()),
            None => db.get_person_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountPerson(m) => match m.data.as_ref() {
            Some(data) => Some(data.vault_id.clone()),
            None => db.get_account_person_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::SessionPerson(m) => match m.data.as_ref() {
            Some(data) => Some(data.vault_id.clone()),
            None => db.get_session_person_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::Chunk(m) => Some(m.vault_id.clone()),
        SyncMessage::VaultVocabulary(m) => m.vault_id.clone(),
        SyncMessage::VaultAcronyms(m) => m.vault_id.clone(),
        SyncMessage::Vault(m) => {
            if db.vault_exists(&m.id).await.unwrap_or(false) {
                Some(m.id.clone())
            } else {
                None
            }
        }
        SyncMessage::Source(m) => Some(m.vault_id.clone()),
        _ => None,
    }
    .map(|vault_id| vault_id.trim().to_string())
    .filter(|vault_id| !vault_id.is_empty())
}

async fn load_realtime_message_with_retry(db: &CloudDB, server_seq: i64) -> Option<String> {
    const MAX_ATTEMPTS: usize = 5;

    for attempt in 0..MAX_ATTEMPTS {
        match db.get_realtime_mutation_by_seq(server_seq).await {
            Ok(Some((_scope_type, _scope_id, _email, message))) => {
                if attempt > 0 {
                    tracing::debug!(
                        server_seq,
                        attempt,
                        "Recovered oversized mutation after retry"
                    );
                }
                return Some(message);
            }
            Ok(None) => {
                if attempt + 1 < MAX_ATTEMPTS {
                    tokio::time::sleep(tokio::time::Duration::from_millis(
                        25 * (attempt as u64 + 1),
                    ))
                    .await;
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, server_seq, attempt, "Failed to recover oversized mutation from realtime log");
                if attempt + 1 < MAX_ATTEMPTS {
                    tokio::time::sleep(tokio::time::Duration::from_millis(
                        25 * (attempt as u64 + 1),
                    ))
                    .await;
                    continue;
                }
                return None;
            }
        }
    }

    None
}

// ============================================================================
// Connection Management
// ============================================================================

/// A connected client
#[derive(Debug)]
pub struct ConnectedClient {
    pub connection_id: String,
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    pub subscribed_vaults: Vec<String>,
    pub presence_views: HashMap<String, String>,
}

/// Manages all WebSocket connections and message routing
pub struct RealtimeHub {
    /// Broadcast channel for user-scoped messages (keyed by email)
    user_channels: RwLock<HashMap<String, broadcast::Sender<SyncMessage>>>,
    /// Broadcast channel for vault-scoped messages (keyed by vault_id)
    vault_channels: RwLock<HashMap<String, broadcast::Sender<SyncMessage>>>,
    /// Active connections
    connections: RwLock<HashMap<String, ConnectedClient>>,
}

impl RealtimeHub {
    pub fn new() -> Self {
        Self {
            user_channels: RwLock::new(HashMap::new()),
            vault_channels: RwLock::new(HashMap::new()),
            connections: RwLock::new(HashMap::new()),
        }
    }

    /// Get or create a user channel
    pub async fn get_user_channel(&self, email: &str) -> broadcast::Sender<SyncMessage> {
        let mut channels = self.user_channels.write().await;
        channels
            .entry(email.to_string())
            .or_insert_with(|| broadcast::channel(256).0)
            .clone()
    }

    /// Get or create a vault channel
    #[allow(dead_code)]
    pub async fn get_vault_channel(&self, vault_id: &str) -> broadcast::Sender<SyncMessage> {
        let mut channels = self.vault_channels.write().await;
        channels
            .entry(vault_id.to_string())
            .or_insert_with(|| broadcast::channel(256).0)
            .clone()
    }

    /// Register a new connection
    pub async fn register_connection(&self, client: ConnectedClient) {
        let mut connections = self.connections.write().await;
        connections.insert(client.connection_id.clone(), client);
    }

    /// Unregister a connection
    pub async fn unregister_connection(&self, connection_id: &str) -> Option<ConnectedClient> {
        let mut connections = self.connections.write().await;
        connections.remove(connection_id)
    }

    /// Subscribe a connection to a vault
    pub async fn subscribe_to_vault(&self, connection_id: &str, vault_id: &str) {
        let mut connections = self.connections.write().await;
        if let Some(client) = connections.get_mut(connection_id) {
            if !client.subscribed_vaults.contains(&vault_id.to_string()) {
                client.subscribed_vaults.push(vault_id.to_string());
            }
        }
    }

    /// Update a connection's active view for a vault, returns the previous view if any
    pub async fn set_presence_view(
        &self,
        connection_id: &str,
        vault_id: &str,
        view_id: &str,
    ) -> Option<String> {
        let mut connections = self.connections.write().await;
        if let Some(client) = connections.get_mut(connection_id) {
            return client
                .presence_views
                .insert(vault_id.to_string(), view_id.to_string());
        }
        None
    }

    /// Get current presence for a specific vault/view combination
    pub async fn get_presence_for_view(&self, vault_id: &str, view_id: &str) -> Vec<PresenceUser> {
        let connections = self.connections.read().await;
        let mut by_email: HashMap<String, PresenceUser> = HashMap::new();

        for client in connections.values() {
            if client.subscribed_vaults.iter().any(|id| id == vault_id)
                && client
                    .presence_views
                    .get(vault_id)
                    .map(|view| view == view_id)
                    .unwrap_or(false)
            {
                let entry = by_email
                    .entry(client.email.clone())
                    .or_insert_with(|| PresenceUser {
                        email: client.email.clone(),
                        name: client.name.clone(),
                        picture: client.picture.clone(),
                        connections: 0,
                    });
                entry.connections += 1;
            }
        }

        by_email.into_values().collect()
    }

    /// Broadcast a message to all connections for a user
    pub async fn broadcast_to_user(&self, email: &str, message: SyncMessage) {
        let channels = self.user_channels.read().await;
        if let Some(sender) = channels.get(email) {
            let _ = sender.send(message);
        }
    }

    /// Broadcast a message to all currently connected user channels.
    pub async fn broadcast_to_all_users(&self, message: SyncMessage) {
        let channels = self.user_channels.read().await;
        for sender in channels.values() {
            let _ = sender.send(message.clone());
        }
    }

    /// Broadcast a message to all connections subscribed to a vault
    pub async fn broadcast_to_vault(&self, vault_id: &str, message: SyncMessage) {
        let channels = self.vault_channels.read().await;
        if let Some(sender) = channels.get(vault_id) {
            let _ = sender.send(message);
        }
    }

    /// Get connection count for monitoring
    #[allow(dead_code)]
    pub async fn connection_count(&self) -> usize {
        self.connections.read().await.len()
    }
}

impl Default for RealtimeHub {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ida_sync::AccountMutation;
    use tokio::time::{timeout, Duration};

    #[tokio::test]
    async fn test_user_channel_broadcast_delivers_message() {
        let hub = RealtimeHub::new();
        let sender = hub.get_user_channel("a@example.com").await;
        let mut receiver = sender.subscribe();

        sender
            .send(SyncMessage::Ping)
            .expect("send ping to user channel");

        let received = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .expect("recv within timeout")
            .expect("recv message");

        match received {
            SyncMessage::Ping => {}
            _ => panic!("unexpected message variant"),
        }
    }

    #[tokio::test]
    async fn test_subscribe_to_vault_is_idempotent() {
        let hub = RealtimeHub::new();
        let client = ConnectedClient {
            connection_id: "conn-1".to_string(),
            email: "a@example.com".to_string(),
            name: "Alice".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        };

        hub.register_connection(client).await;
        hub.subscribe_to_vault("conn-1", "vault-1").await;
        hub.subscribe_to_vault("conn-1", "vault-1").await;

        let connections = hub.connections.read().await;
        let stored = connections.get("conn-1").expect("connection exists");
        assert_eq!(stored.subscribed_vaults, vec!["vault-1".to_string()]);
    }

    #[tokio::test]
    async fn test_presence_aggregates_connections_by_email() {
        let hub = RealtimeHub::new();

        hub.register_connection(ConnectedClient {
            connection_id: "c1".to_string(),
            email: "a@example.com".to_string(),
            name: "Alice".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        })
        .await;

        hub.register_connection(ConnectedClient {
            connection_id: "c2".to_string(),
            email: "a@example.com".to_string(),
            name: "Alice".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        })
        .await;

        hub.register_connection(ConnectedClient {
            connection_id: "c3".to_string(),
            email: "b@example.com".to_string(),
            name: "Bob".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        })
        .await;

        hub.subscribe_to_vault("c1", "vault-1").await;
        hub.subscribe_to_vault("c2", "vault-1").await;
        hub.subscribe_to_vault("c3", "vault-2").await;

        hub.set_presence_view("c1", "vault-1", "sessions:list")
            .await;
        hub.set_presence_view("c2", "vault-1", "sessions:list")
            .await;
        hub.set_presence_view("c3", "vault-2", "accounts:list")
            .await;

        let presence_vault1 = hub.get_presence_for_view("vault-1", "sessions:list").await;
        assert_eq!(presence_vault1.len(), 1);
        assert_eq!(presence_vault1[0].email, "a@example.com");
        assert_eq!(presence_vault1[0].connections, 2);

        let presence_vault2 = hub.get_presence_for_view("vault-2", "accounts:list").await;
        assert_eq!(presence_vault2.len(), 1);
        assert_eq!(presence_vault2[0].email, "b@example.com");
        assert_eq!(presence_vault2[0].connections, 1);
    }

    #[tokio::test]
    async fn test_recv_from_vault_channel_returns_message() {
        let hub = RealtimeHub::new();
        let sender = hub.get_vault_channel("vault-1").await;
        let mut receiver = sender.subscribe();

        sender
            .send(SyncMessage::Ping)
            .expect("send ping to vault channel");

        let received = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .expect("recv within timeout")
            .expect("recv message");

        match received {
            SyncMessage::Ping => {}
            _ => panic!("unexpected message variant"),
        }
    }

    #[tokio::test]
    async fn test_set_presence_view_returns_previous() {
        let hub = RealtimeHub::new();
        let client = ConnectedClient {
            connection_id: "conn-1".to_string(),
            email: "a@example.com".to_string(),
            name: "Alice".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        };

        hub.register_connection(client).await;

        let first = hub
            .set_presence_view("conn-1", "org-1", "sessions:list")
            .await;
        assert!(first.is_none());

        let second = hub
            .set_presence_view("conn-1", "org-1", "accounts:list")
            .await;
        assert_eq!(second, Some("sessions:list".to_string()));
    }

    #[tokio::test]
    async fn test_broadcast_presence_for_view_emits_to_vault_channel() {
        let hub = RealtimeHub::new();
        let vault_id = "vault-1";
        let view_id = "sessions:list";

        hub.register_connection(ConnectedClient {
            connection_id: "c1".to_string(),
            email: "a@example.com".to_string(),
            name: "Alice".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        })
        .await;

        hub.register_connection(ConnectedClient {
            connection_id: "c2".to_string(),
            email: "b@example.com".to_string(),
            name: "Bob".to_string(),
            picture: None,
            subscribed_vaults: vec![],
            presence_views: HashMap::new(),
        })
        .await;

        hub.subscribe_to_vault("c1", vault_id).await;
        hub.subscribe_to_vault("c2", vault_id).await;

        hub.set_presence_view("c1", vault_id, view_id).await;
        hub.set_presence_view("c2", vault_id, view_id).await;

        let mut rx = hub.get_vault_channel(vault_id).await.subscribe();

        broadcast_presence_for_view(&hub, vault_id, view_id).await;

        let received = timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("recv within timeout")
            .expect("recv message");

        match received {
            SyncMessage::Presence {
                vault_id,
                view_id,
                users,
            } => {
                assert_eq!(vault_id, "vault-1");
                assert_eq!(view_id, "sessions:list");
                assert_eq!(users.len(), 2);
            }
            _ => panic!("unexpected message variant"),
        }
    }

    #[test]
    fn test_delete_fanout_message_structure_account_task() {
        let message = SyncMessage::AccountTask(ida_sync::AccountTaskMutation {
            action: MutationAction::Delete,
            id: "task-42".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(100),
            server_ts: Some(1700000000000),
        });

        assert!(is_delete_mutation(&message));
        assert!(message.is_user_mutation());

        let json = serde_json::to_string(&message).expect("serialize");
        assert!(json.contains("\"type\":\"account_task\""));
        assert!(json.contains("\"action\":\"delete\""));
        assert!(json.contains("\"id\":\"task-42\""));
        assert!(json.contains("\"origin_connection_id\":\"db-originated\""));
        assert!(json.contains("\"server_seq\":100"));
    }

    #[test]
    fn test_delete_fanout_message_structure_account_note() {
        let message = SyncMessage::AccountNote(ida_sync::AccountNoteMutation {
            action: MutationAction::Delete,
            id: "note-7".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(101),
            server_ts: Some(1700000000000),
        });

        assert!(is_delete_mutation(&message));
        assert!(message.is_user_mutation());

        let json = serde_json::to_string(&message).expect("serialize");
        assert!(json.contains("\"type\":\"account_note\""));
        assert!(json.contains("\"action\":\"delete\""));
        assert!(json.contains("\"id\":\"note-7\""));
    }

    #[test]
    fn test_delete_fanout_message_structure_account_comment() {
        let message = SyncMessage::AccountComment(ida_sync::AccountCommentMutation {
            action: MutationAction::Delete,
            id: "comment-3".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(102),
            server_ts: Some(1700000000000),
        });

        assert!(is_delete_mutation(&message));
        assert!(message.is_user_mutation());

        let json = serde_json::to_string(&message).expect("serialize");
        assert!(json.contains("\"type\":\"account_comment\""));
        assert!(json.contains("\"action\":\"delete\""));
    }

    #[test]
    fn test_delete_fanout_message_structure_talk_track_includes_vault_id() {
        // DB-originated talk track deletes include data with vault_id
        // so ACL checks can resolve the vault scope after hard delete
        let data = ida_sync::TalkTrackData {
            title: String::new(),
            content: String::new(),
            icon: None,
            sort_order: 0,
            vault_id: Some("vault-abc".to_string()),
            crdt_state: None,
            created_at: 0,
            updated_at: 1700000000,
        };

        let message = SyncMessage::TalkTrack(ida_sync::TalkTrackMutation {
            action: MutationAction::Delete,
            id: "tt-5".to_string(),
            data: Some(data),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(103),
            server_ts: Some(1700000000000),
        });

        assert!(is_delete_mutation(&message));
        assert!(message.is_vault_mutation());

        let json = serde_json::to_string(&message).expect("serialize");
        assert!(json.contains("\"type\":\"talk_track\""));
        assert!(json.contains("\"action\":\"delete\""));
        assert!(json.contains("\"vault_id\":\"vault-abc\""));
    }

    #[test]
    fn test_delete_fanout_messages_deserialize_correctly_for_catchup() {
        // Verify that delete fanout messages round-trip through serialization
        // (as they would in the realtime_mutations_log for catchup replay)
        let entities: Vec<SyncMessage> = vec![
            SyncMessage::AccountTask(ida_sync::AccountTaskMutation {
                action: MutationAction::Delete,
                id: "task-1".to_string(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: Some("db-originated".to_string()),
                server_seq: Some(200),
                server_ts: Some(1700000000000),
            }),
            SyncMessage::AccountNote(ida_sync::AccountNoteMutation {
                action: MutationAction::Delete,
                id: "note-1".to_string(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: Some("db-originated".to_string()),
                server_seq: Some(201),
                server_ts: Some(1700000000000),
            }),
            SyncMessage::AccountComment(ida_sync::AccountCommentMutation {
                action: MutationAction::Delete,
                id: "comment-1".to_string(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: Some("db-originated".to_string()),
                server_seq: Some(202),
                server_ts: Some(1700000000000),
            }),
            SyncMessage::TalkTrack(ida_sync::TalkTrackMutation {
                action: MutationAction::Delete,
                id: "tt-1".to_string(),
                data: Some(ida_sync::TalkTrackData {
                    title: String::new(),
                    content: String::new(),
                    icon: None,
                    sort_order: 0,
                    vault_id: Some("vault-1".to_string()),
                    crdt_state: None,
                    created_at: 0,
                    updated_at: 1700000000,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: Some("db-originated".to_string()),
                server_seq: Some(203),
                server_ts: Some(1700000000000),
            }),
        ];

        for msg in &entities {
            let json = serde_json::to_string(msg).expect("serialize");
            let deserialized: SyncMessage =
                serde_json::from_str(&json).expect("deserialize round-trip");
            assert!(is_delete_mutation(&deserialized));

            // Verify server_seq survives round-trip
            match &deserialized {
                SyncMessage::AccountTask(m) => assert_eq!(m.server_seq, Some(200)),
                SyncMessage::AccountNote(m) => assert_eq!(m.server_seq, Some(201)),
                SyncMessage::AccountComment(m) => assert_eq!(m.server_seq, Some(202)),
                SyncMessage::TalkTrack(m) => {
                    assert_eq!(m.server_seq, Some(203));
                    // Verify vault_id is preserved
                    assert_eq!(
                        m.data.as_ref().and_then(|d| d.vault_id.as_deref()),
                        Some("vault-1")
                    );
                }
                _ => panic!("unexpected message variant"),
            }
        }
    }

    #[tokio::test]
    async fn test_hard_delete_talk_track_acl_uses_vault_fallback() {
        // When a talk track is hard-deleted, its row is gone from vault_talk_tracks.
        // The ACL check in can_deliver_vault_message_to_user should still work
        // because DB-originated deletes include vault_id in the data payload.
        let data = ida_sync::TalkTrackData {
            title: String::new(),
            content: String::new(),
            icon: None,
            sort_order: 0,
            vault_id: Some("vault-123".to_string()),
            crdt_state: None,
            created_at: 0,
            updated_at: 1700000000,
        };

        let message = SyncMessage::TalkTrack(ida_sync::TalkTrackMutation {
            action: MutationAction::Delete,
            id: "tt-deleted".to_string(),
            data: Some(data),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(300),
            server_ts: Some(1700000000000),
        });

        // Extract vault_id from the message data (simulating what ACL check does)
        if let SyncMessage::TalkTrack(m) = &message {
            let vault_id = m
                .data
                .as_ref()
                .and_then(|d| d.vault_id.as_deref())
                .map(str::trim)
                .filter(|v| !v.is_empty());
            assert_eq!(vault_id, Some("vault-123"));
        } else {
            panic!("expected TalkTrack");
        }
    }

    #[tokio::test]
    async fn test_user_delete_fanout_broadcasts_to_user_channel() {
        let hub = RealtimeHub::new();
        let email = "user@example.com";
        let sender = hub.get_user_channel(email).await;
        let mut receiver = sender.subscribe();

        // Simulate a DB-originated account_task delete being broadcast
        let delete_msg = SyncMessage::AccountTask(ida_sync::AccountTaskMutation {
            action: MutationAction::Delete,
            id: "task-999".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(500),
            server_ts: Some(1700000000000),
        });

        hub.broadcast_to_user(email, delete_msg).await;

        let received = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .expect("recv within timeout")
            .expect("recv message");

        match received {
            SyncMessage::AccountTask(m) => {
                assert_eq!(m.action, MutationAction::Delete);
                assert_eq!(m.id, "task-999");
                assert_eq!(m.origin_connection_id.as_deref(), Some("db-originated"));
            }
            _ => panic!("expected AccountTask delete"),
        }
    }

    #[tokio::test]
    async fn test_vault_delete_fanout_broadcasts_to_vault_channel() {
        let hub = RealtimeHub::new();
        let vault_id = "vault-abc";
        let sender = hub.get_vault_channel(vault_id).await;
        let mut receiver = sender.subscribe();

        // Simulate a DB-originated talk_track delete being broadcast
        let delete_msg = SyncMessage::TalkTrack(ida_sync::TalkTrackMutation {
            action: MutationAction::Delete,
            id: "tt-888".to_string(),
            data: Some(ida_sync::TalkTrackData {
                title: String::new(),
                content: String::new(),
                icon: None,
                sort_order: 0,
                vault_id: Some(vault_id.to_string()),
                crdt_state: None,
                created_at: 0,
                updated_at: 1700000000,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: Some("db-originated".to_string()),
            server_seq: Some(501),
            server_ts: Some(1700000000000),
        });

        hub.broadcast_to_vault(vault_id, delete_msg).await;

        let received = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .expect("recv within timeout")
            .expect("recv message");

        match received {
            SyncMessage::TalkTrack(m) => {
                assert_eq!(m.action, MutationAction::Delete);
                assert_eq!(m.id, "tt-888");
                assert_eq!(
                    m.data.as_ref().and_then(|d| d.vault_id.as_deref()),
                    Some("vault-abc")
                );
            }
            _ => panic!("expected TalkTrack delete"),
        }
    }

    #[test]
    fn test_delete_mutation_flag_parsing() {
        std::env::remove_var("IDA_DISABLE_DELETE_MUTATIONS");
        assert!(!delete_mutations_disabled());

        std::env::set_var("IDA_DISABLE_DELETE_MUTATIONS", "true");
        assert!(delete_mutations_disabled());

        std::env::set_var("IDA_DISABLE_DELETE_MUTATIONS", "1");
        assert!(delete_mutations_disabled());

        std::env::set_var("IDA_DISABLE_DELETE_MUTATIONS", "no");
        assert!(!delete_mutations_disabled());

        std::env::remove_var("IDA_DISABLE_DELETE_MUTATIONS");
    }

    #[test]
    fn test_is_delete_mutation_detection() {
        let delete = SyncMessage::Account(AccountMutation {
            action: MutationAction::Delete,
            id: "acc-1".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        let update = SyncMessage::Account(AccountMutation {
            action: MutationAction::Update,
            id: "acc-1".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });

        let task_delete = SyncMessage::AccountTask(ida_sync::AccountTaskMutation {
            action: MutationAction::Delete,
            id: "task-1".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });

        let task_update = SyncMessage::AccountTask(ida_sync::AccountTaskMutation {
            action: MutationAction::Update,
            id: "task-1".to_string(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });

        assert!(is_delete_mutation(&delete));
        assert!(!is_delete_mutation(&update));
        assert!(is_delete_mutation(&task_delete));
        assert!(!is_delete_mutation(&task_update));
    }
}

// ============================================================================
// WebSocket Handler
// ============================================================================

/// Combined state for WebSocket handler
#[derive(Clone)]
pub struct RealtimeState {
    pub db: Arc<CloudDB>,
    pub hub: Arc<RealtimeHub>,
    pub instance_id: String,
}

/// Query parameters for WebSocket connection
#[derive(Debug, Deserialize)]
pub struct WsQuery {
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Clone, Debug)]
struct AuthenticatedInfo {
    email: String,
    name: String,
    picture: Option<String>,
    org_ids: Vec<String>,
    writable_orgs: Vec<String>,
}

/// WebSocket upgrade handler
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsQuery>,
    headers: axum::http::HeaderMap,
    State(state): State<RealtimeState>,
) -> impl IntoResponse {
    let token = query.token;
    let cookie_header = headers
        .get("Cookie")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    ws.on_upgrade(move |socket| handle_socket(socket, token, cookie_header, state))
}

/// Handle a WebSocket connection
async fn handle_socket(
    socket: WebSocket,
    initial_token: Option<String>,
    cookie_header: Option<String>,
    state: RealtimeState,
) {
    let hub = &state.hub;
    let connection_id = uuid::Uuid::new_v4().to_string();
    info!(connection_id = %connection_id, "New WebSocket connection");

    let (mut sender, mut receiver) = socket.split();

    // Send connection ID
    let connect_msg = SyncMessage::Connected {
        connection_id: connection_id.clone(),
    };
    if let Ok(json) = serde_json::to_string(&connect_msg) {
        let _ = sender.send(Message::Text(json.into())).await;
    }

    // If token was provided in query, authenticate immediately
    let mut authenticated_user: Option<AuthenticatedInfo> = None;
    if let Some(token) = initial_token {
        match authenticate(&token, &state).await {
            Ok(auth_info) => {
                authenticated_user = Some(auth_info.clone());
                let msg = SyncMessage::AuthOk {
                    email: auth_info.email.clone(),
                };
                if let Ok(json) = serde_json::to_string(&msg) {
                    let _ = sender.send(Message::Text(json.into())).await;
                }

                // Register the connection
                let client = ConnectedClient {
                    connection_id: connection_id.clone(),
                    email: auth_info.email.clone(),
                    name: auth_info.name.clone(),
                    picture: auth_info.picture.clone(),
                    subscribed_vaults: vec![],
                    presence_views: HashMap::new(),
                };
                hub.register_connection(client).await;

                info!(connection_id = %connection_id, email = %auth_info.email, "Authenticated via query token");
            }
            Err(e) => {
                let msg = SyncMessage::AuthError { message: e };
                if let Ok(json) = serde_json::to_string(&msg) {
                    let _ = sender.send(Message::Text(json.into())).await;
                }
            }
        }
    }

    // If no token auth succeeded, try cookie-based session auth (webapp)
    if authenticated_user.is_none() {
        if let Some(ref cookies) = cookie_header {
            if let Some(session_token) = crate::oauth::extract_session_token_from_cookies(cookies) {
                match state.db.get_web_session_email(&session_token).await {
                    Ok(Some(email)) => {
                        let email = email.to_lowercase();
                        let (name, picture) = match state.db.get_user_by_email(&email).await {
                            Ok(Some(u)) => (u.name, u.picture),
                            _ => (email.clone(), None),
                        };
                        let org_ids = state
                            .db
                            .get_user_organizations(&email)
                            .await
                            .unwrap_or_default();
                        let writable_orgs = state
                            .db
                            .get_user_organizations_with_info(&email)
                            .await
                            .unwrap_or_default()
                            .into_iter()
                            .filter(|org| org.permission == "admin" || org.permission == "write")
                            .map(|org| org.id)
                            .collect::<Vec<_>>();

                        let auth_info = AuthenticatedInfo {
                            email: email.clone(),
                            name,
                            picture,
                            org_ids,
                            writable_orgs,
                        };
                        authenticated_user = Some(auth_info.clone());

                        let msg = SyncMessage::AuthOk {
                            email: auth_info.email.clone(),
                        };
                        if let Ok(json) = serde_json::to_string(&msg) {
                            let _ = sender.send(Message::Text(json.into())).await;
                        }

                        let client = ConnectedClient {
                            connection_id: connection_id.clone(),
                            email: auth_info.email.clone(),
                            name: auth_info.name.clone(),
                            picture: auth_info.picture.clone(),
                            subscribed_vaults: vec![],
                            presence_views: HashMap::new(),
                        };
                        hub.register_connection(client).await;
                        info!(connection_id = %connection_id, email = %auth_info.email, "Authenticated via session cookie");
                    }
                    Ok(None) => {
                        debug!(connection_id = %connection_id, "Cookie session not found in database");
                    }
                    Err(e) => {
                        warn!(connection_id = %connection_id, error = %e, "Failed to look up cookie session");
                    }
                }
            }
        }
    }

    // Set up receivers for broadcast channels if authenticated
    let mut user_rx: Option<broadcast::Receiver<SyncMessage>> = None;
    if let Some(ref auth_info) = authenticated_user {
        user_rx = Some(hub.get_user_channel(&auth_info.email).await.subscribe());
    }

    // Vault-scoped messages (presence + mutations) are delivered via per-vault broadcast
    // channels. Fan-in all subscribed vault receivers into one queue so we can forward
    // them in the main select loop.
    let (vault_forward_tx, mut vault_forward_rx) = mpsc::channel::<SyncMessage>(256);
    let mut started_vault_receivers: std::collections::HashSet<String> =
        std::collections::HashSet::new();

    // Presence is view-scoped; clients will send PresenceUpdate with view info.

    // Main message loop
    loop {
        tokio::select! {
            // Handle incoming messages from client
            msg = receiver.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<SyncMessage>(&text) {
                            Err(e) => {
                                // Extract type/action for structured rejection logging
                                let parsed: Option<serde_json::Value> = serde_json::from_str(&text).ok();
                                let msg_type = parsed.as_ref().and_then(|v| v.get("type")).and_then(|v| v.as_str()).unwrap_or("unknown");
                                let msg_action = parsed.as_ref().and_then(|v| v.get("action")).and_then(|v| v.as_str()).unwrap_or("unknown");
                                let msg_id = parsed.as_ref().and_then(|v| v.get("id")).and_then(|v| v.as_str()).unwrap_or("unknown");
                                let email = authenticated_user.as_ref().map(|a| a.email.as_str()).unwrap_or("unauthenticated");
                                tracing::warn!(
                                    connection_id = %connection_id,
                                    email = %email,
                                    entity_type = %msg_type,
                                    action = %msg_action,
                                    entity_id = %msg_id,
                                    error = %e,
                                    "Rejected invalid mutation: deserialization failed"
                                );
                            }
                            Ok(sync_msg) => { match sync_msg {
                                SyncMessage::Auth { token } => {
                                    if authenticated_user.is_some() {
                                        continue; // Already authenticated
                                    }

                                    match authenticate(&token, &state).await {
                                        Ok(auth_info) => {
                                            authenticated_user = Some(auth_info.clone());

                                            // Set up broadcast receivers
                                            user_rx = Some(hub.get_user_channel(&auth_info.email).await.subscribe());
                                            // Register connection
                                            let client = ConnectedClient {
                                                connection_id: connection_id.clone(),
                                                email: auth_info.email.clone(),
                                                name: auth_info.name.clone(),
                                                picture: auth_info.picture.clone(),
                                                subscribed_vaults: vec![],
                                                presence_views: HashMap::new(),
                                            };
                                            hub.register_connection(client).await;

                                            let msg = SyncMessage::AuthOk { email: auth_info.email.clone() };
                                            if let Ok(json) = serde_json::to_string(&msg) {
                                                let _ = sender.send(Message::Text(json.into())).await;
                                            }

                                            // Presence is view-scoped; wait for PresenceUpdate.
                                        }
                                        Err(e) => {
                                            let msg = SyncMessage::AuthError { message: e };
                                            if let Ok(json) = serde_json::to_string(&msg) {
                                                let _ = sender.send(Message::Text(json.into())).await;
                                            }
                                        }
                                    }
                                }

                                SyncMessage::Ping => {
                                    let msg = SyncMessage::Pong;
                                    if let Ok(json) = serde_json::to_string(&msg) {
                                        let _ = sender.send(Message::Text(json.into())).await;
                                    }
                                }

                                SyncMessage::Subscribe { vault_id } => {
                                    if let Some(ref auth_info) = authenticated_user {
                                        let can_read = state
                                            .db
                                            .can_read_vault(&vault_id, &auth_info.email, &auth_info.org_ids)
                                            .await
                                            .unwrap_or(false);
                                        if !can_read {
                                            warn!(connection_id = %connection_id, vault_id = %vault_id, "Subscribe for unauthorized vault");
                                            continue;
                                        }

                                        hub.subscribe_to_vault(&connection_id, &vault_id).await;

                                        // Start forwarding vault-scoped messages for this vault.
                                        // (Only once per vault_id to avoid duplicate forwards.)
                                        if started_vault_receivers.insert(vault_id.clone()) {
                                            let mut rx = hub.get_vault_channel(&vault_id).await.subscribe();
                                            let tx = vault_forward_tx.clone();
                                            let connection_id_for_log = connection_id.clone();
                                            let vault_id_for_log = vault_id.clone();
                                            tokio::spawn(async move {
                                                loop {
                                                    match rx.recv().await {
                                                        Ok(msg) => {
                                                            if tx.send(msg).await.is_err() {
                                                                break;
                                                            }
                                                        }
                                                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                                                            tracing::warn!(connection_id = %connection_id_for_log, vault_id = %vault_id_for_log, lagged = n, "Vault receiver lagged");
                                                            continue;
                                                        }
                                                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                                    }
                                                }
                                            });
                                        }

                                        let msg = SyncMessage::Subscribed { vault_id };
                                        if let Ok(json) = serde_json::to_string(&msg) {
                                            let _ = sender.send(Message::Text(json.into())).await;
                                        }
                                    }
                                }

                                SyncMessage::PresenceUpdate { vault_id, view_id } => {
                                    if let Some(ref auth_info) = authenticated_user {
                                        let can_read = state
                                            .db
                                            .can_read_vault(&vault_id, &auth_info.email, &auth_info.org_ids)
                                            .await
                                            .unwrap_or(false);
                                        if !can_read {
                                            warn!(connection_id = %connection_id, vault_id = %vault_id, "Presence update for unauthorized vault");
                                            continue;
                                        }

                                        hub.subscribe_to_vault(&connection_id, &vault_id).await;

                                        // Presence is also delivered via vault-scoped broadcast.
                                        if started_vault_receivers.insert(vault_id.clone()) {
                                            let mut rx = hub.get_vault_channel(&vault_id).await.subscribe();
                                            let tx = vault_forward_tx.clone();
                                            let connection_id_for_log = connection_id.clone();
                                            let vault_id_for_log = vault_id.clone();
                                            tokio::spawn(async move {
                                                loop {
                                                    match rx.recv().await {
                                                        Ok(msg) => {
                                                            if tx.send(msg).await.is_err() {
                                                                break;
                                                            }
                                                        }
                                                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                                                            tracing::warn!(connection_id = %connection_id_for_log, vault_id = %vault_id_for_log, lagged = n, "Vault receiver lagged");
                                                            continue;
                                                        }
                                                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                                    }
                                                }
                                            });
                                        }

                                        let previous_view = hub
                                            .set_presence_view(&connection_id, &vault_id, &view_id)
                                            .await;

                                        if let Some(prev_view) = previous_view {
                                            if prev_view != view_id {
                                                broadcast_presence_for_view(hub, &vault_id, &prev_view).await;
                                            }
                                        }

                                        broadcast_presence_for_view(hub, &vault_id, &view_id).await;
                                    }
                                }

                                SyncMessage::CatchUp { user_since_seq, vaults } => {
                                    if let Some(ref auth_info) = authenticated_user {
                                        send_catchup(
                                            &mut sender,
                                            &state,
                                            auth_info,
                                            user_since_seq,
                                            vaults,
                                        )
                                        .await;
                                    }
                                }

                                // Handle all mutations through the unified handler
                                _ if sync_msg.is_user_mutation() || sync_msg.is_vault_mutation() => {
                                    if let Some(ref auth_info) = authenticated_user {
                                        handle_mutation(
                                            &sync_msg,
                                            &auth_info.email,
                                            &auth_info.writable_orgs,
                                            &state,
                                            hub,
                                            &connection_id,
                                        )
                                        .await;
                                    } else {
                                        warn!("Received mutation but user not authenticated");
                                    }
                                }

                                _ => {} // Ignore unknown messages
                            } }
                        }
                    }
                    Some(Ok(Message::Close(_))) => {
                        debug!(connection_id = %connection_id, "WebSocket closed by client");
                        break;
                    }
                    Some(Err(e)) => {
                        warn!(connection_id = %connection_id, error = %e, "WebSocket error");
                        break;
                    }
                    None => {
                        debug!(connection_id = %connection_id, "WebSocket stream ended");
                        break;
                    }
                    _ => {}
                }
            }

            // Forward user channel messages to client
            msg = async {
                if let Some(ref mut rx) = user_rx {
                    match rx.recv().await {
                        Ok(msg) => Some(msg),
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!(connection_id = %connection_id, lagged = n, "Receiver lagged");
                            None
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => None,
                    }
                } else {
                    std::future::pending::<Option<SyncMessage>>().await
                }
            } => {
                if let Some(sync_msg) = msg {
                    tracing::debug!(connection_id = %connection_id, msg = %sync_msg.description(), "Forwarding to client");
                    if let Ok(json) = serde_json::to_string(&sync_msg) {
                        if sender.send(Message::Text(json.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }

            // Forward vault channel messages (presence + vault-scoped mutations) to client
            msg = vault_forward_rx.recv() => {
                if let Some(sync_msg) = msg {
                    if let Some(ref auth_info) = authenticated_user {
                        if !can_deliver_vault_message_to_user(&state.db, &auth_info.email, &sync_msg).await {
                            continue;
                        }
                    }
                    let is_account_or_session = matches!(&sync_msg, SyncMessage::Account(_) | SyncMessage::Session(_));
                    if is_account_or_session {
                        tracing::info!(connection_id = %connection_id, msg = %sync_msg.description(), "Forwarding vault message to client");
                    } else {
                        tracing::debug!(connection_id = %connection_id, msg = %sync_msg.description(), "Forwarding vault message to client");
                    }
                    if let Ok(json) = serde_json::to_string(&sync_msg) {
                        if sender.send(Message::Text(json.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }

        }
    }

    // Cleanup
    if let Some(client) = hub.unregister_connection(&connection_id).await {
        for (vault_id, view_id) in client.presence_views {
            broadcast_presence_for_view(hub, &vault_id, &view_id).await;
        }
    }
    info!(connection_id = %connection_id, "WebSocket connection closed");
}

async fn send_catchup(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    state: &RealtimeState,
    auth_info: &AuthenticatedInfo,
    user_since_seq: i64,
    vaults: Vec<VaultCatchUp>,
) {
    let batch_size: i64 = std::env::var("IDA_REALTIME_CATCHUP_BATCH_SIZE")
        .ok()
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(500);

    let mut user_cursor = user_since_seq;
    loop {
        match state
            .db
            .list_realtime_mutations_since_limit(&auth_info.email, user_cursor, batch_size)
            .await
        {
            Ok(messages) => {
                if messages.is_empty() {
                    break;
                }
                for (server_seq, payload) in messages.iter() {
                    if let Ok(msg) = serde_json::from_str::<SyncMessage>(payload) {
                        let msg = ensure_server_seq(msg, *server_seq);
                        if let Ok(json) = serde_json::to_string(&msg) {
                            if sender.send(Message::Text(json.into())).await.is_err() {
                                return;
                            }
                        }
                    }
                    user_cursor = *server_seq;
                }
                tokio::task::yield_now().await;
            }
            Err(e) => {
                tracing::warn!(error = %e, "Failed to fetch realtime catch-up messages");
                return;
            }
        }
    }

    for vault in vaults {
        let can_read = state
            .db
            .can_read_vault(&vault.vault_id, &auth_info.email, &auth_info.org_ids)
            .await
            .unwrap_or(false);
        if !can_read {
            tracing::warn!(vault_id = %vault.vault_id, "Skipping vault catch-up for unauthorized vault");
            continue;
        }

        let mut vault_cursor = vault.since_seq;
        loop {
            match state
                .db
                .list_realtime_vault_mutations_since_limit(
                    &vault.vault_id,
                    vault_cursor,
                    batch_size,
                )
                .await
            {
                Ok(messages) => {
                    if messages.is_empty() {
                        break;
                    }
                    for (server_seq, payload) in messages.iter() {
                        if let Ok(msg) = serde_json::from_str::<SyncMessage>(payload) {
                            let msg = ensure_server_seq(msg, *server_seq);
                            if !can_deliver_vault_message_to_user_with_scope(
                                &state.db,
                                &auth_info.email,
                                &msg,
                                Some(&vault.vault_id),
                            )
                            .await
                            {
                                vault_cursor = *server_seq;
                                continue;
                            }
                            if let Ok(json) = serde_json::to_string(&msg) {
                                if sender.send(Message::Text(json.into())).await.is_err() {
                                    return;
                                }
                            }
                        }
                        vault_cursor = *server_seq;
                    }
                    tokio::task::yield_now().await;
                }
                Err(e) => {
                    tracing::warn!(error = %e, vault_id = %vault.vault_id, "Failed to fetch vault catch-up messages");
                    return;
                }
            }
        }
    }
}
async fn broadcast_presence_for_view(hub: &RealtimeHub, vault_id: &str, view_id: &str) {
    let users = hub.get_presence_for_view(vault_id, view_id).await;
    hub.broadcast_to_vault(
        vault_id,
        SyncMessage::Presence {
            vault_id: vault_id.to_string(),
            view_id: view_id.to_string(),
            users,
        },
    )
    .await;
}

async fn can_deliver_vault_message_to_user(
    db: &CloudDB,
    recipient_email: &str,
    message: &SyncMessage,
) -> bool {
    can_deliver_vault_message_to_user_with_scope(db, recipient_email, message, None).await
}

/// Check whether a vault-scoped message should be delivered to the given user.
/// `fallback_vault_id` is used when the message itself doesn't carry a vault_id
/// (e.g. a hard-delete where the row is already gone and data is None).
async fn can_deliver_vault_message_to_user_with_scope(
    db: &CloudDB,
    recipient_email: &str,
    message: &SyncMessage,
    fallback_vault_id: Option<&str>,
) -> bool {
    match message {
        SyncMessage::Session(m) => {
            let mut vault_id = m
                .data
                .as_ref()
                .map(|data| data.vault_id.trim().to_string())
                .filter(|value| !value.is_empty());

            if vault_id.is_none() {
                vault_id = db.get_session_vault_id(&m.id).await.ok().flatten();
            }

            // For hard deletes the row may be gone; use the fallback vault_id
            // from the catch-up scope or broadcast context.
            if vault_id.is_none() {
                vault_id = fallback_vault_id.map(|v| v.to_string());
            }

            let Some(vault_id) = vault_id else {
                return false;
            };

            match m.action {
                MutationAction::Delete => db
                    .can_access_session_event_for_user(&vault_id, &m.id, recipient_email)
                    .await
                    .unwrap_or(false),
                MutationAction::Create | MutationAction::Update => db
                    .can_access_session_for_user(&vault_id, &m.id, recipient_email)
                    .await
                    .unwrap_or(false),
            }
        }
        SyncMessage::TalkTrack(m) => {
            let mut vault_id = m
                .data
                .as_ref()
                .and_then(|data| data.vault_id.as_deref())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string());

            if vault_id.is_none() {
                vault_id = db
                    .get_talk_track_vault_and_owner(&m.id)
                    .await
                    .ok()
                    .flatten()
                    .map(|(value, _owner_email)| value);
            }

            // For hard deletes the row may be gone; use the fallback vault_id
            // from the catch-up scope or broadcast context.
            if vault_id.is_none() {
                vault_id = fallback_vault_id.map(|v| v.to_string());
            }

            let Some(vault_id) = vault_id else {
                return false;
            };

            match m.action {
                MutationAction::Delete => db
                    .can_access_talk_track_event_for_user(&vault_id, &m.id, recipient_email)
                    .await
                    .unwrap_or(false),
                MutationAction::Create | MutationAction::Update => db
                    .can_access_talk_track_for_user(&vault_id, &m.id, recipient_email)
                    .await
                    .unwrap_or(false),
            }
        }
        _ => true,
    }
}

async fn resolve_vault_scope_for_user_mutation(
    db: &CloudDB,
    message: &SyncMessage,
    email: &str,
) -> Option<String> {
    match message {
        SyncMessage::Account(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_payload = m
                    .data
                    .as_ref()
                    .and_then(|data| data.vault_id.as_ref())
                    .map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty());
                if from_payload.is_some() {
                    from_payload
                } else {
                    db.get_account_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_account_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::Session(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_payload = m
                    .data
                    .as_ref()
                    .map(|data| data.vault_id.trim().to_string())
                    .filter(|value| !value.is_empty());
                if from_payload.is_some() {
                    from_payload
                } else {
                    db.get_session_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_session_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountNote(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_account = if let Some(data) = &m.data {
                    db.get_account_vault_id(&data.account_id)
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                };
                if from_account.is_some() {
                    from_account
                } else {
                    db.get_account_note_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_account_note_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountComment(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_account = if let Some(data) = &m.data {
                    db.get_account_vault_id(&data.account_id)
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                };
                if from_account.is_some() {
                    from_account
                } else {
                    db.get_account_comment_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_account_comment_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::AccountTask(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_account = if let Some(data) = &m.data {
                    if !data.account_id.is_empty() {
                        db.get_account_vault_id(&data.account_id)
                            .await
                            .ok()
                            .flatten()
                    } else {
                        None
                    }
                } else {
                    None
                };
                if from_account.is_some() {
                    from_account
                } else {
                    let from_task = db.get_account_task_vault_id(&m.id).await.ok().flatten();
                    if from_task.is_some() {
                        from_task
                    } else {
                        // Fallback: resolve from user's vault membership (accountless tasks)
                        db.get_user_primary_vault_id(email).await.ok().flatten()
                    }
                }
            }
            MutationAction::Delete => db.get_account_task_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::SessionNote(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_session = if let Some(data) = &m.data {
                    db.get_session_vault_id(&data.session_id)
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                };
                if from_session.is_some() {
                    from_session
                } else {
                    db.get_session_note_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_session_note_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::Transcription(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                let from_session = if let Some(data) = &m.data {
                    db.get_session_vault_id(&data.session_id)
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                };
                if from_session.is_some() {
                    from_session
                } else {
                    db.get_transcription_vault_id(&m.id).await.ok().flatten()
                }
            }
            MutationAction::Delete => db.get_transcription_vault_id(&m.id).await.ok().flatten(),
        },
        SyncMessage::PinnedResource(m) => match m.action {
            MutationAction::Create | MutationAction::Update => {
                if let Some(data) = &m.data {
                    if let Some(session_id) = data.session_id.as_deref() {
                        if let Some(vault_id) =
                            db.get_session_vault_id(session_id).await.ok().flatten()
                        {
                            return Some(vault_id);
                        }
                    }
                    if let Some(account_id) = data.account_id.as_deref() {
                        if let Some(vault_id) =
                            db.get_account_vault_id(account_id).await.ok().flatten()
                        {
                            return Some(vault_id);
                        }
                    }
                }
                db.get_pinned_resource_vault_id(&m.id).await.ok().flatten()
            }
            MutationAction::Delete => db.get_pinned_resource_vault_id(&m.id).await.ok().flatten(),
        },
        _ => None,
    }
}

// ============================================================================
// Mutation Handler
// ============================================================================
//
// This is the core persistence + broadcast logic. Each mutation type:
// 1. Logs the operation
// 2. Persists to database (upsert for create/update, delete for delete)
// 3. Broadcasts to user's other connections
//
// To add a new entity type, add a match arm here following the pattern.
// ============================================================================

struct MutationContext<'a> {
    db: &'a CloudDB,
    email: &'a str,
    server_updated_at: i64,
    device_id: Option<&'a str>,
}

async fn apply_mutation<T, FUpsert, FDelete>(
    mutation: &ida_sync::Mutation<T>,
    ctx: &MutationContext<'_>,
    upsert: FUpsert,
    delete: FDelete,
) -> Result<(), anyhow::Error>
where
    FUpsert: for<'a> FnOnce(
        &'a T,
        &'a MutationContext<'a>,
        String,
        Option<i64>,
    )
        -> Pin<Box<dyn Future<Output = Result<(), anyhow::Error>> + Send + 'a>>,
    FDelete: for<'a> FnOnce(
        &'a MutationContext<'a>,
        String,
    )
        -> Pin<Box<dyn Future<Output = Result<(), anyhow::Error>> + Send + 'a>>,
{
    match (&mutation.action, &mutation.data) {
        (MutationAction::Create | MutationAction::Update, Some(data)) => {
            upsert(data, ctx, mutation.id.clone(), mutation.server_ts).await
        }
        (MutationAction::Delete, _) => delete(ctx, mutation.id.clone()).await,
        _ => Err(anyhow::anyhow!("Missing data for mutation")),
    }
}

async fn handle_mutation(
    message: &SyncMessage,
    email: &str,
    writable_orgs: &[String],
    state: &RealtimeState,
    hub: &RealtimeHub,
    connection_id: &str,
) {
    if delete_mutations_disabled() && is_delete_mutation(message) {
        tracing::warn!(email = %email, mutation = %message.description(), "Delete mutation blocked by kill-switch");
        return;
    }

    let db = &state.db;
    let description = message.description();
    let requested_vault_id = resolve_client_mutation_vault_id(db, message).await;
    if let Some(vault_id) = requested_vault_id.as_deref() {
        if !db
            .can_write_vault(vault_id, email, writable_orgs)
            .await
            .unwrap_or(false)
        {
            tracing::warn!(
                email = %email,
                vault_id = %vault_id,
                mutation = %description,
                "Rejected realtime mutation outside writable workspace scope"
            );
            return;
        }

        let workspace_ids = [vault_id.to_string()];
        db.with_workspace_context(
            email,
            &workspace_ids,
            handle_mutation_in_workspace(
                message,
                email,
                writable_orgs,
                state,
                hub,
                connection_id,
                requested_vault_id,
            ),
        )
        .await;
        return;
    }

    handle_mutation_in_workspace(
        message,
        email,
        writable_orgs,
        state,
        hub,
        connection_id,
        requested_vault_id,
    )
    .await;
}

async fn handle_mutation_in_workspace(
    message: &SyncMessage,
    email: &str,
    writable_orgs: &[String],
    state: &RealtimeState,
    hub: &RealtimeHub,
    connection_id: &str,
    requested_vault_id: Option<String>,
) {
    fn normalize_unix_seconds(value: i64) -> i64 {
        if value > 100_000_000_000 {
            value / 1000
        } else {
            value
        }
    }

    let db = &state.db;
    let description = message.description();

    // A reconnect can replay a durable outbox row after the server committed it
    // but before the client deleted its local queue entry. Serialize on the
    // mutation_id across all actors and server instances. If the canonical message
    // is already in the durable log, rebroadcast that exact result (including a
    // canonicalized entity ID) without executing the write or side effects again.
    let mut canonical_message = message.clone();
    if let (Some(vault), Some(id)) = (
        requested_vault_id.as_deref(),
        canonical_message.account_parent_mut(),
    ) {
        match sqlx::query_scalar::<_,String>("SELECT merged_into FROM vault_accounts WHERE vault_id=$1 AND id=$2 AND merged_into IS NOT NULL")
            .bind(vault).bind(&*id).fetch_optional(db.get_pool()).await {
            Ok(Some(target)) => *id = target,
            Ok(None) => (),
            Err(error) => { tracing::warn!(%error, "Could not resolve account parent"); return; }
        }
    }
    let message = &canonical_message;
    let idempotency_claim = if let Some(mutation_id) = message
        .mutation_id()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        match db.claim_realtime_mutation(email, mutation_id).await {
            Ok((_, Some((receipt_email, scope_type, scope_id, stored_message)))) => {
                let normalized_email = email.trim().to_lowercase();
                if scope_type == "user" && receipt_email != normalized_email {
                    tracing::warn!(
                        email = %email,
                        receipt_email = %receipt_email,
                        mutation_id = %mutation_id,
                        mutation = %description,
                        "Rejected cross-user replay of a user-scoped mutation"
                    );
                    return;
                }
                if scope_type == "vault" {
                    let Some(canonical_vault_id) = scope_id.as_deref() else {
                        tracing::error!(
                            mutation_id = %mutation_id,
                            "Stored vault-scoped idempotency receipt has no vault id"
                        );
                        return;
                    };
                    if requested_vault_id
                        .as_deref()
                        .is_some_and(|requested| requested != canonical_vault_id)
                        || !db
                            .can_write_vault(canonical_vault_id, email, writable_orgs)
                            .await
                            .unwrap_or(false)
                    {
                        tracing::warn!(
                            email = %email,
                            mutation_id = %mutation_id,
                            canonical_vault_id = %canonical_vault_id,
                            requested_vault_id = ?requested_vault_id,
                            "Rejected cross-workspace replay of a vault-scoped mutation"
                        );
                        return;
                    }
                }
                match serde_json::from_str::<SyncMessage>(&stored_message) {
                    Ok(canonical_message) => {
                        tracing::info!(
                            email = %email,
                            mutation_id = %mutation_id,
                            mutation = %description,
                            "Replayed canonical result for duplicate realtime mutation"
                        );
                        if scope_type == "vault" {
                            if let Some(vault_id) = scope_id.as_deref() {
                                hub.broadcast_to_vault(vault_id, canonical_message).await;
                            }
                        } else {
                            hub.broadcast_to_user(email, canonical_message).await;
                        }
                    }
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            email = %email,
                            mutation_id = %mutation_id,
                            "Stored idempotent mutation result was invalid"
                        );
                    }
                }
                return;
            }
            Ok((true, None)) => Some(mutation_id.to_string()),
            Ok((false, None)) => {
                tracing::info!(
                    email = %email,
                    mutation_id = %mutation_id,
                    mutation = %description,
                    "Duplicate realtime mutation is already in progress"
                );
                return;
            }
            Err(error) => {
                tracing::error!(
                    error = %error,
                    email = %email,
                    mutation_id = %mutation_id,
                    mutation = %description,
                    "Failed to establish realtime idempotency guard; mutation rejected"
                );
                return;
            }
        }
    } else {
        None
    };

    let server_seq = match db.next_realtime_sequence().await {
        Ok(seq) => seq,
        Err(e) => {
            tracing::error!(error = %e, "Failed to allocate realtime sequence");
            return;
        }
    };
    let server_ts = chrono::Utc::now().timestamp_millis();
    let mut enriched_message =
        add_server_metadata(message.clone(), server_seq, server_ts, connection_id);
    stamp_session_owner_email(&mut enriched_message, email);
    let server_updated_at = server_ts / 1000;

    tracing::info!(email = %email, mutation = %description, "Processing mutation");

    let mutation_device_id = match &enriched_message {
        SyncMessage::Account(m) => m.device_id.clone(),
        SyncMessage::Session(m) => m.device_id.clone(),
        SyncMessage::AccountNote(m) => m.device_id.clone(),
        SyncMessage::AccountComment(m) => m.device_id.clone(),
        SyncMessage::AccountTask(m) => m.device_id.clone(),
        SyncMessage::SessionNote(m) => m.device_id.clone(),
        SyncMessage::Transcription(m) => m.device_id.clone(),
        SyncMessage::PinnedResource(m) => m.device_id.clone(),
        SyncMessage::TalkTrack(m) => m.device_id.clone(),
        SyncMessage::Person(m) => m.device_id.clone(),
        SyncMessage::AccountPerson(m) => m.device_id.clone(),
        SyncMessage::SessionPerson(m) => m.device_id.clone(),
        SyncMessage::Chunk(m) => m.device_id.clone(),
        SyncMessage::VaultVocabulary(m) => m.device_id.clone(),
        SyncMessage::VaultAcronyms(m) => m.device_id.clone(),
        SyncMessage::Vault(m) => m.device_id.clone(),
        SyncMessage::Source(m) => m.device_id.clone(),
        _ => None,
    };

    let ctx = MutationContext {
        db,
        email,
        server_updated_at,
        device_id: mutation_device_id.as_deref(),
    };

    let mut resolved_person_message_id: Option<String> = None;
    let mut resolved_account_person_id: Option<String> = None;
    let mut resolved_session_person_id: Option<String> = None;
    let mut resolved_session_note: Option<CloudSessionNote> = None;
    let mut resolved_pinned_resource: Option<ida_sync::PinnedResourceData> = None;
    // Captures a server-authored stage transition produced by upsert_account
    // so we can broadcast it as a separate AccountStageTransition message after
    // the main Account mutation has been fanned out.
    let mut pending_stage_transition: Option<ida_shared::types::CloudAccountStageTransition> = None;
    let result: Result<(), anyhow::Error> = match &enriched_message {
        // === Account ===
        SyncMessage::Account(m) => {
            // Inline rather than apply_mutation so we can capture the optional
            // transition returned by upsert_account.
            match (&m.action, &m.data) {
                (MutationAction::Create | MutationAction::Update, Some(data)) => {
                    let updated_at = m
                        .server_ts
                        .map(|ts| (ts / 1000).max(data.updated_at))
                        .unwrap_or(data.updated_at);
                    let vault_id_result = data
                        .vault_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .ok_or_else(|| {
                            anyhow::anyhow!("vault_id is required for account mutations")
                        });
                    match vault_id_result {
                        Ok(vault_id) => {
                            if !ctx
                                .db
                                .can_write_vault(vault_id, ctx.email, writable_orgs)
                                .await
                                .unwrap_or(false)
                            {
                                Err(anyhow::anyhow!("No write access to vault"))
                            } else {
                                ctx.db
                                    .upsert_account(
                                        ctx.email,
                                        &m.id,
                                        &data.name,
                                        Some(data.slug.as_str()),
                                        Some(vault_id),
                                        data.domain.as_deref(),
                                        data.industry.as_deref(),
                                        data.stage.as_deref(),
                                        data.disqualified_reason.as_deref(),
                                        data.estimated_deal_size,
                                        data.priority.as_deref(),
                                        data.people_overrides.as_deref(),
                                        data.custom_properties.as_deref(),
                                        Some(&data.assignees),
                                        data.created_at,
                                        updated_at,
                                    )
                                    .await
                                    .map(|transition| {
                                        pending_stage_transition = transition;
                                    })
                                    .map_err(Into::into)
                            }
                        }
                        Err(e) => Err(e),
                    }
                }
                (MutationAction::Delete, _) => ctx
                    .db
                    .delete_account(ctx.email, &m.id, ctx.server_updated_at)
                    .await
                    .map(|_| ())
                    .map_err(Into::into),
                _ => Err(anyhow::anyhow!("Missing data for mutation")),
            }
        }

        // === Session ===
        SyncMessage::Session(m) => {
            let session_writable_orgs = writable_orgs.to_vec();
            apply_mutation(
                m,
                &ctx,
                move |data, ctx, id, server_ts| {
                    Box::pin(async move {
                        let updated_at = server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                        let vault_id = data.vault_id.trim();
                        if vault_id.is_empty() {
                            return Err(anyhow::anyhow!(
                                "vault_id is required for session mutations"
                            ));
                        }
                        if !ctx
                            .db
                            .can_write_vault(vault_id, ctx.email, &session_writable_orgs)
                            .await
                            .unwrap_or(false)
                        {
                            return Err(anyhow::anyhow!("No write access to vault"));
                        }
                        let session_slug: Option<String> = if let Some(title) =
                            data.title.as_deref()
                        {
                            ctx.db
                                .generate_unique_session_slug(title, vault_id, ctx.email, Some(&id))
                                .await
                                .ok()
                        } else {
                            None
                        };
                        ctx.db
                            .upsert_session(
                                ctx.email,
                                &id,
                                data.account_id.as_deref(),
                                Some(vault_id),
                                data.title.as_deref(),
                                session_slug.as_deref(),
                                data.created_at,
                                data.ended_at,
                                data.total_duration,
                                data.metadata.as_deref(),
                                data.calendar_event_id.as_deref(),
                                data.calendar_event_status.as_deref(),
                                data.calendar_event_summary.as_deref(),
                                data.calendar_event_start.as_deref(),
                                data.calendar_event_end.as_deref(),
                                data.meeting_class.as_deref(),
                                updated_at,
                            )
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
                |ctx, id| {
                    Box::pin(async move {
                        ctx.db
                            .delete_session(ctx.email, &id, ctx.server_updated_at)
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
            )
            .await
        }

        // === Account Note ===
        SyncMessage::AccountNote(m) => {
            apply_mutation(
                m,
                &ctx,
                |data, ctx, id, server_ts| {
                    Box::pin(async move {
                        let updated_at = server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                        ctx.db
                            .upsert_account_note(
                                ctx.email,
                                &id,
                                &data.account_id,
                                data.title.as_deref(),
                                &data.content,
                                data.crdt_state.as_deref(),
                                ctx.device_id,
                                data.created_at,
                                updated_at,
                            )
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
                |ctx, id| {
                    Box::pin(async move {
                        ctx.db
                            .delete_account_note(ctx.email, &id, ctx.server_updated_at)
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
            )
            .await
        }

        // === Account Comment ===
        SyncMessage::AccountComment(m) => {
            apply_mutation(
                m,
                &ctx,
                |data, ctx, id, server_ts| {
                    Box::pin(async move {
                        let updated_at = server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                        ctx.db
                            .upsert_account_comment(
                                ctx.email,
                                &id,
                                &data.account_id,
                                data.parent_id.as_deref(),
                                data.author_email.as_deref(),
                                &data.content,
                                data.created_at,
                                updated_at,
                            )
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
                |ctx, id| {
                    Box::pin(async move {
                        ctx.db
                            .delete_account_comment(ctx.email, &id, ctx.server_updated_at)
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
            )
            .await
        }

        // === Account Task ===
        SyncMessage::AccountTask(m) => {
            apply_mutation(
                m,
                &ctx,
                |data, ctx, id, server_ts| {
                    Box::pin(async move {
                        let updated_at = server_ts
                            .map(|ts| (ts / 1000).max(data.updated_at))
                            .unwrap_or(data.updated_at);
                        ctx.db
                            .upsert_account_task(
                                ctx.email,
                                &id,
                                &data.vault_id,
                                &data.account_id,
                                &data.title,
                                data.details.as_deref(),
                                data.due_date.as_deref(),
                                &data.status,
                                data.completed,
                                &data.assignees,
                                data.crdt_state.as_deref(),
                                ctx.device_id,
                                data.created_at,
                                updated_at,
                            )
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
                |ctx, id| {
                    Box::pin(async move {
                        ctx.db
                            .delete_account_task(ctx.email, &id, ctx.server_updated_at)
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
            )
            .await
        }

        // === Session Note ===
        SyncMessage::SessionNote(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let updated_at = m.server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                match ctx
                    .db
                    .upsert_session_note(
                        ctx.email,
                        &m.id,
                        Some(&data.session_id),
                        data.title.as_deref(),
                        &data.content,
                        data.crdt_state.as_deref(),
                        ctx.device_id,
                        data.created_at,
                        updated_at,
                    )
                    .await
                {
                    Ok(note) => {
                        resolved_session_note = Some(note);
                        Ok(())
                    }
                    Err(error) => Err(error.into()),
                }
            }
            (MutationAction::Delete, _) => ctx
                .db
                .delete_session_note(ctx.email, &m.id, ctx.server_updated_at)
                .await
                .map_err(Into::into),
            _ => Err(anyhow::anyhow!("Missing data for mutation")),
        },

        // === Transcription ===
        SyncMessage::Transcription(m) => {
            apply_mutation(
                m,
                &ctx,
                |data, ctx, id, server_ts| {
                    Box::pin(async move {
                        let updated_at = server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                        ctx.db
                            .upsert_transcription(
                                ctx.email,
                                &id,
                                &data.session_id,
                                &data.speaker,
                                &data.content,
                                data.timestamp,
                                updated_at,
                            )
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
                |ctx, id| {
                    Box::pin(async move {
                        ctx.db
                            .delete_transcription(ctx.email, &id, ctx.server_updated_at)
                            .await
                            .map(|_| ())
                            .map_err(Into::into)
                    })
                },
            )
            .await
        }

        // === Pinned Resource ===
        SyncMessage::PinnedResource(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let updated_at = m.server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                match ctx
                    .db
                    .upsert_pinned_resource(
                        ctx.email,
                        &m.id,
                        data.session_id.as_deref(),
                        data.account_id.as_deref(),
                        &data.resource_type,
                        &data.title,
                        &data.content,
                        data.url.as_deref(),
                        data.timestamp,
                        updated_at,
                    )
                    .await
                {
                    Ok(persisted) => {
                        resolved_pinned_resource = Some(persisted);
                        Ok(())
                    }
                    Err(error) => Err(error),
                }
            }
            (MutationAction::Delete, _) => {
                ctx.db
                    .delete_pinned_resource(ctx.email, &m.id, ctx.server_updated_at)
                    .await
            }
            _ => Err(anyhow::anyhow!("Missing data for pinned resource mutation")),
        },

        // === Talk Track ===
        SyncMessage::TalkTrack(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                match data
                    .vault_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                {
                    Some(vault_id) => {
                        if !db
                            .can_write_vault(vault_id, email, writable_orgs)
                            .await
                            .unwrap_or(false)
                        {
                            Err(anyhow::anyhow!("No write access to vault"))
                        } else {
                            let can_access_existing = db
                                .can_access_talk_track_for_user(vault_id, &m.id, email)
                                .await
                                .unwrap_or(false);
                            let existing_record = db
                                .get_talk_track_vault_and_owner(&m.id)
                                .await
                                .ok()
                                .flatten();

                            if let Some((existing_vault_id, _owner_email)) = existing_record {
                                if existing_vault_id == vault_id && !can_access_existing {
                                    Err(anyhow::anyhow!("No access to talk track"))
                                } else {
                                    let updated_at =
                                        m.server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                                    db.upsert_talk_track(
                                        email,
                                        &m.id,
                                        &data.title,
                                        &data.content,
                                        data.icon.as_deref(),
                                        data.sort_order,
                                        Some(vault_id),
                                        data.crdt_state.as_deref(),
                                        mutation_device_id.as_deref(),
                                        data.created_at,
                                        updated_at,
                                    )
                                    .await
                                    .map(|_| ())
                                }
                            } else {
                                let updated_at =
                                    m.server_ts.map(|ts| ts / 1000).unwrap_or(data.updated_at);
                                db.upsert_talk_track(
                                    email,
                                    &m.id,
                                    &data.title,
                                    &data.content,
                                    data.icon.as_deref(),
                                    data.sort_order,
                                    Some(vault_id),
                                    data.crdt_state.as_deref(),
                                    mutation_device_id.as_deref(),
                                    data.created_at,
                                    updated_at,
                                )
                                .await
                                .map(|_| ())
                            }
                        }
                    }
                    None => Err(anyhow::anyhow!(
                        "vault_id is required for talk track mutations"
                    )),
                }
            }
            (MutationAction::Delete, _) => match db.get_talk_track_vault_and_owner(&m.id).await {
                Ok(Some((vault_id, _owner_email))) => {
                    if !db
                        .can_write_vault(&vault_id, email, writable_orgs)
                        .await
                        .unwrap_or(false)
                    {
                        Err(anyhow::anyhow!("No write access to vault"))
                    } else if !db
                        .can_access_talk_track_event_for_user(&vault_id, &m.id, email)
                        .await
                        .unwrap_or(false)
                    {
                        Err(anyhow::anyhow!("No access to talk track"))
                    } else {
                        db.delete_talk_track_any_owner(&m.id, server_updated_at)
                            .await
                            .map(|_| ())
                    }
                }
                Ok(None) => Ok(()),
                Err(error) => Err(error.into()),
            },
            _ => Err(anyhow::anyhow!("Missing data for talk track mutation")),
        },

        // === Person (vault-scoped identity) ===
        SyncMessage::Person(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let can_write = db
                    .can_write_vault(&data.vault_id, email, writable_orgs)
                    .await
                    .unwrap_or(false);
                if !can_write {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    let updated_at = m
                        .server_ts
                        .map(|ts| ts / 1000)
                        .unwrap_or_else(|| normalize_unix_seconds(data.updated_at));
                    match db
                        .upsert_person(
                            &m.id,
                            &data.vault_id,
                            &data.canonical_email,
                            data.name.as_deref(),
                            data.title.as_deref(),
                            data.is_internal,
                            data.internal_user_email.as_deref(),
                            normalize_unix_seconds(data.created_at),
                            updated_at,
                        )
                        .await
                    {
                        Ok(resolved_id) => {
                            if resolved_id != m.id {
                                resolved_person_message_id = Some(resolved_id);
                            }
                            Ok(())
                        }
                        Err(error) => Err(error.into()),
                    }
                }
            }
            (MutationAction::Delete, _) => match db.get_person_vault_id(&m.id).await {
                Ok(Some(vault_id)) if !vault_id.is_empty() => {
                    let can_write = db
                        .can_write_vault(&vault_id, email, writable_orgs)
                        .await
                        .unwrap_or(false);
                    if !can_write {
                        Err(anyhow::anyhow!("No write access to vault"))
                    } else {
                        db.delete_person(&m.id, &vault_id).await.map_err(Into::into)
                    }
                }
                Ok(_) => Ok(()),
                Err(e) => Err(e.into()),
            },
            _ => Err(anyhow::anyhow!("Missing data for person mutation")),
        },

        // === AccountPerson (account-context link + overrides) ===
        SyncMessage::AccountPerson(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let can_write = db
                    .can_write_vault(&data.vault_id, email, writable_orgs)
                    .await
                    .unwrap_or(false);
                if !can_write {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    let updated_at = m
                        .server_ts
                        .map(|ts| ts / 1000)
                        .unwrap_or_else(|| normalize_unix_seconds(data.updated_at));
                    db.upsert_account_person(
                        &m.id,
                        &data.vault_id,
                        &data.account_id,
                        &data.person_id,
                        data.override_role.as_deref(),
                        normalize_unix_seconds(data.created_at),
                        updated_at,
                    )
                    .await
                    .map(|id| {
                        resolved_account_person_id = Some(id);
                    })
                    .map_err(Into::into)
                }
            }
            (MutationAction::Delete, _) => match db.get_account_person_vault_id(&m.id).await {
                Ok(Some(vault_id)) if !vault_id.is_empty() => {
                    let can_write = db
                        .can_write_vault(&vault_id, email, writable_orgs)
                        .await
                        .unwrap_or(false);
                    if !can_write {
                        Err(anyhow::anyhow!("No write access to vault"))
                    } else {
                        db.delete_account_person(&m.id, &vault_id)
                            .await
                            .map_err(Into::into)
                    }
                }
                Ok(_) => Ok(()),
                Err(e) => Err(e.into()),
            },
            _ => Err(anyhow::anyhow!("Missing data for account_person mutation")),
        },

        // === SessionPerson (meeting participant snapshot) ===
        SyncMessage::SessionPerson(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let can_write = db
                    .can_write_vault(&data.vault_id, email, writable_orgs)
                    .await
                    .unwrap_or(false);
                if !can_write {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    let updated_at = m
                        .server_ts
                        .map(|ts| ts / 1000)
                        .unwrap_or_else(|| normalize_unix_seconds(data.updated_at));
                    db.upsert_session_person(
                        &m.id,
                        &data.vault_id,
                        &data.session_id,
                        &data.person_id,
                        data.response_status.as_deref(),
                        data.is_self,
                        data.attendees_omitted,
                        data.source_event_id.as_deref(),
                        normalize_unix_seconds(data.created_at),
                        updated_at,
                    )
                    .await
                    .map(|id| {
                        resolved_session_person_id = Some(id);
                    })
                    .map_err(Into::into)
                }
            }
            (MutationAction::Delete, _) => match db.get_session_person_vault_id(&m.id).await {
                Ok(Some(vault_id)) if !vault_id.is_empty() => {
                    let can_write = db
                        .can_write_vault(&vault_id, email, writable_orgs)
                        .await
                        .unwrap_or(false);
                    if !can_write {
                        Err(anyhow::anyhow!("No write access to vault"))
                    } else {
                        db.delete_session_person(&m.id, &vault_id)
                            .await
                            .map_err(Into::into)
                    }
                }
                Ok(_) => Ok(()),
                Err(e) => Err(e.into()),
            },
            _ => Err(anyhow::anyhow!("Missing data for session_person mutation")),
        },

        // === Vault Vocabulary ===
        SyncMessage::VaultVocabulary(m) => match m.vault_id.as_deref() {
            Some(vault_id) => {
                let can_write = db
                    .can_write_vault(vault_id, email, writable_orgs)
                    .await
                    .unwrap_or(false);

                if !can_write {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    match (&m.action, &m.data) {
                        (MutationAction::Create | MutationAction::Update, Some(data)) => db
                            .upsert_vault_vocabulary(vault_id, Some(&m.org_id), &data.terms, email)
                            .await
                            .map(|_| ()),
                        _ => Err(anyhow::anyhow!(
                            "Missing data for vault vocabulary mutation"
                        )),
                    }
                }
            }
            None => Err(anyhow::anyhow!(
                "vault_id is required for vault vocabulary mutation"
            )),
        },

        // === Vault Acronyms ===
        SyncMessage::VaultAcronyms(m) => match m.vault_id.as_deref() {
            Some(vault_id) => {
                let can_write = db
                    .can_write_vault(vault_id, email, writable_orgs)
                    .await
                    .unwrap_or(false);

                if !can_write {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    match (&m.action, &m.data) {
                        (MutationAction::Create | MutationAction::Update, Some(data)) => {
                            let entries: Vec<crate::db::OrgAcronymEntry> = data
                                .entries
                                .iter()
                                .map(|entry| crate::db::OrgAcronymEntry {
                                    acronym: entry.acronym.clone(),
                                    expansion: entry.expansion.clone(),
                                    created_by: entry.created_by.clone(),
                                    updated_at: entry.updated_at,
                                })
                                .collect();
                            db.upsert_vault_acronyms(vault_id, Some(&m.org_id), &entries, email)
                                .await
                                .map(|_| ())
                        }
                        _ => Err(anyhow::anyhow!("Missing data for vault acronyms mutation")),
                    }
                }
            }
            None => Err(anyhow::anyhow!(
                "vault_id is required for vault acronyms mutation"
            )),
        },

        // === Vault Metadata ===
        SyncMessage::Vault(m) => match (&m.action, &m.data) {
            (MutationAction::Create | MutationAction::Update, Some(data)) => {
                let vault_exists = db.vault_exists(&m.id).await.unwrap_or(false);
                let can_write_existing = if vault_exists {
                    db.can_write_vault(&m.id, email, writable_orgs)
                        .await
                        .unwrap_or(false)
                } else {
                    true
                };

                if !can_write_existing {
                    Err(anyhow::anyhow!("No write access to vault"))
                } else {
                    db.register_vault(
                        &m.id,
                        &data.name,
                        None,
                        data.logo_url.as_deref(),
                        email,
                        data.org_id.as_deref(),
                        None,
                        None,
                        data.calendar_domain_rules.as_ref(),
                    )
                    .await
                    .map(|_| ())
                }
            }
            (MutationAction::Delete, _) => {
                const RETENTION_DAYS: i64 = 60;
                let can_delete = db.can_delete_vault(&m.id, email).await.unwrap_or(false);
                if !can_delete {
                    Err(anyhow::anyhow!("No delete access to vault"))
                } else {
                    db.soft_delete_vault(&m.id, email, RETENTION_DAYS, None)
                        .await
                        .map(|_| ())
                }
            }
            _ => Err(anyhow::anyhow!("Missing data for vault mutation")),
        },

        // === Source Metadata ===
        SyncMessage::Source(m) => {
            if !db
                .can_write_vault(&m.vault_id, email, writable_orgs)
                .await
                .unwrap_or(false)
            {
                Err(anyhow::anyhow!("No write access to vault"))
            } else {
                match (&m.action, &m.data) {
                    (MutationAction::Create | MutationAction::Update, Some(data)) => db
                        .update_source_metadata(&m.vault_id, &m.source_id, &data.name)
                        .await
                        .map(|_| ()),
                    (MutationAction::Delete, _) => db
                        .delete_vault_source(&m.vault_id, &m.source_id)
                        .await
                        .map(|_| ()),
                    _ => Err(anyhow::anyhow!("Missing data for source mutation")),
                }
            }
        }

        // === Vault Chunk (no DB persistence - uses HTTP sync for large embeddings) ===
        SyncMessage::Chunk(m) => {
            if !db
                .can_write_vault(&m.vault_id, email, writable_orgs)
                .await
                .unwrap_or(false)
            {
                Err(anyhow::anyhow!("No write access to vault"))
            } else {
                // Just broadcast, no DB persistence for chunks via WebSocket
                if let Ok(message_json) = serde_json::to_string(&enriched_message) {
                    if let Err(e) = db
                        .log_realtime_mutation_with_claim(
                            "vault",
                            Some(&m.vault_id),
                            email,
                            server_seq,
                            &message_json,
                            idempotency_claim.as_deref(),
                        )
                        .await
                    {
                        tracing::error!(error = %e, "Failed to atomically log vault mutation and complete idempotency receipt");
                        if let Some(mutation_id) = idempotency_claim.as_deref() {
                            let _ = db.release_realtime_mutation_claim(email, mutation_id).await;
                        }
                        return;
                    }
                }
                hub.broadcast_to_vault(&m.vault_id, enriched_message.clone())
                    .await;
                return; // Early return - don't broadcast to user
            }
        }

        // Connection messages shouldn't reach here
        _ => Ok(()),
    };

    if let Err(e) = result {
        if let Some(mutation_id) = idempotency_claim.as_deref() {
            if let Err(release_error) = db.release_realtime_mutation_claim(email, mutation_id).await
            {
                tracing::warn!(
                    error = %release_error,
                    email = %email,
                    mutation_id = %mutation_id,
                    "Failed to release rejected realtime mutation claim"
                );
            }
        }
        let error_chain = e
            .chain()
            .map(|cause| cause.to_string())
            .collect::<Vec<_>>()
            .join(" | caused_by: ");
        let root_cause = e.root_cause().to_string();
        let backtrace = e.backtrace().to_string();
        let payload_preview = mutation_payload_preview(&enriched_message, 2048);
        let payload_size_bytes = serde_json::to_vec(&enriched_message)
            .map(|bytes| bytes.len())
            .unwrap_or_default();

        match &enriched_message {
            SyncMessage::Session(m) => {
                tracing::error!(
                    error = %e,
                    error_chain = %error_chain,
                    root_cause = %root_cause,
                    backtrace = %backtrace,
                    payload_preview = ?payload_preview,
                    payload_size_bytes,
                    mutation = %description,
                    email = %email,
                    connection_id = %connection_id,
                    server_seq,
                    server_ts,
                    session_action = ?m.action,
                    session_id = %m.id,
                    mutation_id = ?m.mutation_id,
                    device_id = ?m.device_id,
                    client_ts = ?m.client_ts,
                    origin_connection_id = ?m.origin_connection_id,
                    has_data = m.data.is_some(),
                    raw_vault_id = ?m.data.as_ref().map(|d| d.vault_id.as_str()),
                    trimmed_vault_id = ?m.data.as_ref().map(|d| d.vault_id.trim()),
                    "Failed to persist mutation"
                );
            }
            _ => {
                tracing::error!(
                    error = %e,
                    error_chain = %error_chain,
                    root_cause = %root_cause,
                    backtrace = %backtrace,
                    payload_preview = ?payload_preview,
                    payload_size_bytes,
                    mutation = %description,
                    email = %email,
                    connection_id = %connection_id,
                    server_seq,
                    server_ts,
                    "Failed to persist mutation"
                );
            }
        }
        return; // Don't broadcast failed mutations
    }

    // Contact aliases are server-authoritative; old clients and queued edits cannot erase them.
    if let SyncMessage::Account(m) = &mut enriched_message {
        if let Some(vault) = m.data.as_ref().and_then(|data| data.vault_id.as_deref()) {
            if let Some(account) = db
                .get_vault_account_by_route_identifier(vault, &m.id)
                .await
                .ok()
                .flatten()
            {
                if let Some(SyncMessage::Account(canonical)) =
                    crate::oauth::account_mutation(&account, server_seq, server_ts)
                {
                    m.id = canonical.id;
                    m.data = canonical.data;
                    m.origin_connection_id = None;
                }
            }
        }
    }
    if let SyncMessage::Person(mutation) = &mut enriched_message {
        if let Some(data) = &mutation.data {
            let id = resolved_person_message_id
                .as_deref()
                .unwrap_or(&mutation.id);
            if let Ok(Some(person)) = db.person_identity_record(&data.vault_id, id).await {
                mutation.id = person.id;
                mutation.data = Some(ida_sync::PersonData {
                    vault_id: person.vault_id,
                    canonical_email: person.canonical_email,
                    person_identity: person.person_identity,
                    name: person.name,
                    title: person.title,
                    is_internal: person.is_internal,
                    internal_user_email: person.internal_user_email,
                    created_at: person.created_at,
                    updated_at: person.updated_at,
                });
                mutation.origin_connection_id = None;
            }
        }
    }

    // Replayed links to merged people must echo their persisted survivor, not the stale request.
    if let (SyncMessage::AccountPerson(m), Some(id)) =
        (&mut enriched_message, resolved_account_person_id)
    {
        if let Ok(Some((
            id,
            vault_id,
            account_id,
            person_id,
            override_role,
            created_at,
            updated_at,
        ))) = db.get_account_person_by_id(&id).await
        {
            m.id = id;
            m.data = Some(ida_sync::AccountPersonData {
                vault_id,
                account_id,
                person_id,
                override_role,
                created_at,
                updated_at,
            });
            m.origin_connection_id = None;
        }
    }
    if let (SyncMessage::SessionPerson(m), Some(id)) =
        (&mut enriched_message, resolved_session_person_id)
    {
        if let Ok(Some((
            id,
            vault_id,
            session_id,
            person_id,
            response_status,
            is_self,
            attendees_omitted,
            source_event_id,
            created_at,
            updated_at,
        ))) = db.get_session_person_by_id(&id).await
        {
            m.id = id;
            m.data = Some(ida_sync::SessionPersonData {
                vault_id,
                session_id,
                person_id,
                response_status,
                is_self,
                attendees_omitted,
                source_event_id,
                created_at,
                updated_at,
            });
            m.origin_connection_id = None;
        }
    }

    // A session note is identified by (vault_id, session_id), not by a UUID
    // independently minted on each device. Fan out the persisted canonical row
    // so every client converges on both the same ID and the same merged content.
    if let Some(note) = resolved_session_note {
        if let SyncMessage::SessionNote(mutation) = &mut enriched_message {
            let proposed_id = mutation.id.clone();
            let Some(session_id) = note.session_id.clone() else {
                tracing::error!(canonical_id = %note.id, "Canonical session note lost its session identity");
                return;
            };

            mutation.id = note.id.clone();
            mutation.data = Some(SessionNoteData {
                session_id,
                title: note.title,
                content: note.content,
                crdt_state: note.crdt_state,
                created_at: note.created_at,
                updated_at: note.updated_at,
            });

            if proposed_id != mutation.id {
                // The origin normally ignores its own echo. Clear the origin
                // marker when its proposed ID was canonicalized so it also
                // applies the authoritative ID and removes the local alias.
                mutation.origin_connection_id = None;
            }
        }
    }

    // Legacy clients can omit pin parents. Broadcast the persisted scope and
    // content so receiving clients do not erase associations or replay stale data.
    if let Some(data) = resolved_pinned_resource {
        if let SyncMessage::PinnedResource(mutation) = &mut enriched_message {
            mutation.data = Some(data);
        }
    }

    // All vault-backed user mutations must fan out by vault channel to prevent
    // cross-vault bleed when a user has multiple clients in different workspaces.
    if enriched_message.is_user_mutation() {
        if let Some(vault_id) =
            resolve_vault_scope_for_user_mutation(db, &enriched_message, email).await
        {
            if let Ok(message_json) = serde_json::to_string(&enriched_message) {
                if let Err(e) = db
                    .log_realtime_mutation_with_claim(
                        "vault",
                        Some(vault_id.as_str()),
                        email,
                        server_seq,
                        &message_json,
                        idempotency_claim.as_deref(),
                    )
                    .await
                {
                    tracing::error!(error = %e, vault_id = %vault_id, "Failed to atomically log vault-scoped mutation and complete idempotency receipt");
                    if let Some(mutation_id) = idempotency_claim.as_deref() {
                        let _ = db.release_realtime_mutation_claim(email, mutation_id).await;
                    }
                    return;
                }

                tracing::info!(
                    mutation = %enriched_message.description(),
                    vault_id = %vault_id,
                    server_seq = server_seq,
                    connection_id = %connection_id,
                    email = %email,
                    "Broadcasting vault-scoped user mutation"
                );

                hub.broadcast_to_vault(&vault_id, enriched_message.clone())
                    .await;

                if let Err(e) = db
                    .notify_realtime_broadcast_scope_from_instance(
                        &state.instance_id,
                        "vault",
                        None,
                        Some(&vault_id),
                        &message_json,
                    )
                    .await
                {
                    tracing::warn!(error = %e, vault_id = %vault_id, "Failed to send vault-scoped user mutation PostgreSQL NOTIFY");
                }
            }
            // If this Account mutation produced a stage transition, fan it out
            // AFTER the main account broadcast so clients apply the account row
            // update first (with its lower server_seq) before the transition
            // advances their realtime cursor. Broadcasting the transition first
            // would cause clients that gate by `seq <= last_seq` to silently drop
            // the account mutation as a replay. Best-effort; errors are non-fatal.
            broadcast_pending_stage_transition(
                db,
                hub,
                state,
                email,
                server_ts,
                pending_stage_transition.take(),
            )
            .await;
            return;
        } else {
            tracing::warn!(
                mutation = %enriched_message.description(),
                email = %email,
                "Vault scope resolution failed for user mutation, falling through to user-scoped broadcast"
            );
        }
    }

    // Always broadcast locally first for immediate feedback
    if enriched_message.is_user_mutation() {
        if let Ok(message_json) = serde_json::to_string(&enriched_message) {
            if let Err(e) = db
                .log_realtime_mutation_with_claim(
                    "user",
                    None,
                    email,
                    server_seq,
                    &message_json,
                    idempotency_claim.as_deref(),
                )
                .await
            {
                tracing::error!(error = %e, "Failed to atomically log user mutation and complete idempotency receipt");
                if let Some(mutation_id) = idempotency_claim.as_deref() {
                    let _ = db.release_realtime_mutation_claim(email, mutation_id).await;
                }
                return;
            }
        }
        hub.broadcast_to_user(email, enriched_message.clone()).await;

        // Also send via PostgreSQL NOTIFY for cross-instance sync (best effort)
        // The PgListener on other instances will receive this and broadcast locally
        let message_json = match serde_json::to_string(&enriched_message) {
            Ok(json) => json,
            Err(e) => {
                tracing::warn!(error = %e, "Failed to serialize mutation for cross-instance broadcast");
                return;
            }
        };

        if let Some(resolved_id) = resolved_person_message_id {
            if let SyncMessage::Person(m) = &mut enriched_message {
                m.id = resolved_id;
            }
        }

        if let Err(e) = db
            .notify_realtime_broadcast_from_instance(&state.instance_id, email, &message_json)
            .await
        {
            // Non-fatal - local broadcast already happened, cross-instance sync just won't work
            tracing::warn!(error = %e, "Failed to send PostgreSQL NOTIFY (cross-instance sync unavailable)");
        }
    } else if enriched_message.is_vault_mutation() {
        if let Ok(message_json) = serde_json::to_string(&enriched_message) {
            let mut vault_id = match &enriched_message {
                SyncMessage::VaultVocabulary(m) => m.vault_id.as_deref().unwrap_or(""),
                SyncMessage::VaultAcronyms(m) => m.vault_id.as_deref().unwrap_or(""),
                SyncMessage::Chunk(m) => &m.vault_id,
                SyncMessage::Vault(m) => &m.id,
                SyncMessage::Source(m) => &m.vault_id,
                SyncMessage::TalkTrack(m) => m
                    .data
                    .as_ref()
                    .and_then(|data| data.vault_id.as_deref())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(""),
                SyncMessage::Person(m) => {
                    m.data.as_ref().map(|d| d.vault_id.as_str()).unwrap_or("")
                }
                SyncMessage::AccountPerson(m) => {
                    m.data.as_ref().map(|d| d.vault_id.as_str()).unwrap_or("")
                }
                SyncMessage::SessionPerson(m) => {
                    m.data.as_ref().map(|d| d.vault_id.as_str()).unwrap_or("")
                }
                _ => "",
            }
            .to_string();

            if vault_id.is_empty() {
                if let SyncMessage::TalkTrack(m) = &enriched_message {
                    vault_id = db
                        .get_talk_track_vault_and_owner(&m.id)
                        .await
                        .ok()
                        .flatten()
                        .map(|(value, _owner_email)| value)
                        .unwrap_or_default();
                }
            }

            if let Err(e) = db
                .log_realtime_mutation_with_claim(
                    "vault",
                    if vault_id.is_empty() {
                        None
                    } else {
                        Some(vault_id.as_str())
                    },
                    email,
                    server_seq,
                    &message_json,
                    idempotency_claim.as_deref(),
                )
                .await
            {
                tracing::error!(error = %e, "Failed to atomically log vault mutation and complete idempotency receipt");
                if let Some(mutation_id) = idempotency_claim.as_deref() {
                    let _ = db.release_realtime_mutation_claim(email, mutation_id).await;
                }
                return;
            }
            if !vault_id.is_empty() {
                hub.broadcast_to_vault(&vault_id, enriched_message.clone())
                    .await;
                if let Err(e) = db
                    .notify_realtime_broadcast_scope_from_instance(
                        &state.instance_id,
                        "vault",
                        None,
                        Some(&vault_id),
                        &message_json,
                    )
                    .await
                {
                    tracing::warn!(error = %e, "Failed to send vault PostgreSQL NOTIFY");
                }
            }
        }
    }

    // Fan out any pending stage transition AFTER the main account broadcast so
    // clients apply the account row update first. See notes in the vault-scoped
    // branch above for the seq-ordering rationale.
    broadcast_pending_stage_transition(
        db,
        hub,
        state,
        email,
        server_ts,
        pending_stage_transition.take(),
    )
    .await;
}

async fn broadcast_pending_stage_transition(
    db: &CloudDB,
    hub: &RealtimeHub,
    state: &RealtimeState,
    email: &str,
    server_ts: i64,
    transition: Option<ida_shared::types::CloudAccountStageTransition>,
) {
    let Some(transition) = transition else {
        return;
    };
    let transition_seq = match db.next_realtime_sequence().await {
        Ok(seq) => seq,
        Err(e) => {
            tracing::warn!(error = %e, "Failed to allocate seq for stage transition broadcast");
            return;
        }
    };
    let transition_msg =
        SyncMessage::AccountStageTransition(ida_sync::AccountStageTransitionMutation {
            action: MutationAction::Create,
            id: transition.id.clone(),
            data: Some(ida_sync::AccountStageTransitionData {
                account_id: transition.account_id.clone(),
                from_stage: transition.from_stage.clone(),
                to_stage: transition.to_stage.clone(),
                transitioned_at: transition.transitioned_at,
                vault_id: transition.vault_id.clone(),
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(transition_seq),
            server_ts: Some(server_ts),
        });
    let transition_json = match serde_json::to_string(&transition_msg) {
        Ok(json) => json,
        Err(e) => {
            tracing::warn!(error = %e, "Failed to serialize stage transition for broadcast");
            return;
        }
    };
    if let Some(vault_id) = transition
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        let _ = db
            .log_realtime_mutation(
                "vault",
                Some(vault_id),
                email,
                transition_seq,
                &transition_json,
            )
            .await;
        hub.broadcast_to_vault(vault_id, transition_msg.clone())
            .await;
        let _ = db
            .notify_realtime_broadcast_scope_from_instance(
                &state.instance_id,
                "vault",
                None,
                Some(vault_id),
                &transition_json,
            )
            .await;
    } else {
        let _ = db
            .log_realtime_mutation("user", None, email, transition_seq, &transition_json)
            .await;
        hub.broadcast_to_user(email, transition_msg.clone()).await;
    }
}

fn add_server_metadata(
    message: SyncMessage,
    server_seq: i64,
    server_ts: i64,
    connection_id: &str,
) -> SyncMessage {
    match message {
        SyncMessage::Account(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Account(m)
        }
        SyncMessage::Session(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Session(m)
        }
        SyncMessage::AccountNote(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::AccountNote(m)
        }
        SyncMessage::AccountComment(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::AccountComment(m)
        }
        SyncMessage::AccountTask(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::AccountTask(m)
        }
        SyncMessage::SessionNote(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::SessionNote(m)
        }
        SyncMessage::Transcription(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Transcription(m)
        }
        SyncMessage::PinnedResource(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::PinnedResource(m)
        }
        SyncMessage::TalkTrack(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::TalkTrack(m)
        }
        SyncMessage::Person(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Person(m)
        }
        SyncMessage::AccountPerson(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::AccountPerson(m)
        }
        SyncMessage::SessionPerson(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::SessionPerson(m)
        }
        SyncMessage::VaultVocabulary(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::VaultVocabulary(m)
        }
        SyncMessage::VaultAcronyms(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::VaultAcronyms(m)
        }
        SyncMessage::Vault(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Vault(m)
        }
        SyncMessage::Source(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Source(m)
        }
        SyncMessage::Chunk(mut m) => {
            m.server_seq = Some(server_seq);
            m.server_ts = Some(server_ts);
            m.origin_connection_id = Some(connection_id.to_string());
            SyncMessage::Chunk(m)
        }
        other => other,
    }
}

fn stamp_session_owner_email(message: &mut SyncMessage, email: &str) {
    if let SyncMessage::Session(mutation) = message {
        if let Some(data) = mutation.data.as_mut() {
            data.owner_email = Some(email.to_string());
        }
    }
}

fn ensure_server_seq(message: SyncMessage, server_seq: i64) -> SyncMessage {
    if message.server_seq().is_some() {
        return message;
    }
    match message {
        SyncMessage::Account(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Account(m)
        }
        SyncMessage::Session(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Session(m)
        }
        SyncMessage::AccountNote(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::AccountNote(m)
        }
        SyncMessage::AccountComment(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::AccountComment(m)
        }
        SyncMessage::AccountTask(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::AccountTask(m)
        }
        SyncMessage::SessionNote(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::SessionNote(m)
        }
        SyncMessage::Transcription(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Transcription(m)
        }
        SyncMessage::PinnedResource(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::PinnedResource(m)
        }
        SyncMessage::TalkTrack(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::TalkTrack(m)
        }
        SyncMessage::Person(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Person(m)
        }
        SyncMessage::AccountPerson(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::AccountPerson(m)
        }
        SyncMessage::SessionPerson(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::SessionPerson(m)
        }
        SyncMessage::VaultVocabulary(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::VaultVocabulary(m)
        }
        SyncMessage::VaultAcronyms(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::VaultAcronyms(m)
        }
        SyncMessage::Vault(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Vault(m)
        }
        SyncMessage::Source(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Source(m)
        }
        SyncMessage::Chunk(mut m) => {
            m.server_seq = Some(server_seq);
            SyncMessage::Chunk(m)
        }
        other => other,
    }
}

fn is_delete_mutation(message: &SyncMessage) -> bool {
    match message {
        SyncMessage::Account(m) => m.action == MutationAction::Delete,
        SyncMessage::Session(m) => m.action == MutationAction::Delete,
        SyncMessage::AccountNote(m) => m.action == MutationAction::Delete,
        SyncMessage::AccountComment(m) => m.action == MutationAction::Delete,
        SyncMessage::AccountTask(m) => m.action == MutationAction::Delete,
        SyncMessage::SessionNote(m) => m.action == MutationAction::Delete,
        SyncMessage::Transcription(m) => m.action == MutationAction::Delete,
        SyncMessage::PinnedResource(m) => m.action == MutationAction::Delete,
        SyncMessage::TalkTrack(m) => m.action == MutationAction::Delete,
        SyncMessage::Person(m) => m.action == MutationAction::Delete,
        SyncMessage::AccountPerson(m) => m.action == MutationAction::Delete,
        SyncMessage::SessionPerson(m) => m.action == MutationAction::Delete,
        SyncMessage::Chunk(m) => m.action == MutationAction::Delete,
        SyncMessage::Vault(m) => m.action == MutationAction::Delete,
        SyncMessage::Source(m) => m.action == MutationAction::Delete,
        SyncMessage::VaultVocabulary(m) => m.action == MutationAction::Delete,
        SyncMessage::VaultAcronyms(m) => m.action == MutationAction::Delete,
        _ => false,
    }
}

fn delete_mutations_disabled() -> bool {
    std::env::var("IDA_DISABLE_DELETE_MUTATIONS")
        .map(|value| matches!(value.as_str(), "1" | "true" | "TRUE" | "yes" | "YES"))
        .unwrap_or(false)
}

/// Authenticate a token and return auth info
async fn authenticate(token: &str, state: &RealtimeState) -> Result<AuthenticatedInfo, String> {
    let (email, name, picture) = validate_google_token(token).await.map_err(|e| e.message)?;

    // Normalize email to lowercase for consistent channel matching
    let email = email.to_lowercase();

    // Get user's organizations
    let org_ids = state
        .db
        .get_user_organizations(&email)
        .await
        .unwrap_or_default();

    let writable_orgs = state
        .db
        .get_user_organizations_with_info(&email)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|org| org.permission == "admin" || org.permission == "write")
        .map(|org| org.id)
        .collect::<Vec<_>>();

    Ok(AuthenticatedInfo {
        email,
        name,
        picture,
        org_ids,
        writable_orgs,
    })
}

// ============================================================================
// PostgreSQL LISTEN/NOTIFY for Cross-Instance Sync
// ============================================================================

/// Notification payload structure
#[derive(Debug, Deserialize)]
struct BroadcastPayload {
    #[serde(default)]
    scope_type: Option<String>,
    #[serde(default)]
    scope_id: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    source_instance_id: Option<String>,
    #[serde(default)]
    server_seq: Option<i64>,
    #[serde(default)]
    message: Option<String>, // JSON-serialized SyncMessage (may be absent for fallback)
}

fn realtime_instance_id() -> String {
    // NOTE: `source_instance_id` is used only to de-dupe the *local* instance's
    // own NOTIFY payloads (since we already broadcast locally before NOTIFY).
    // This id must be unique per running server instance.
    //
    // If `IDA_REALTIME_INSTANCE_ID` is set to a constant across a multi-instance
    // deployment (common misconfiguration), all instances would think every
    // payload is self-originated and would skip it, breaking cross-instance sync.
    // To keep the env var useful as a prefix while still guaranteeing uniqueness,
    // we always suffix it with an instance-unique identifier when available.
    if let Ok(value) = std::env::var("IDA_REALTIME_INSTANCE_ID") {
        let value = value.trim();
        if !value.is_empty() {
            if let Ok(fly_alloc) = std::env::var("FLY_ALLOC_ID") {
                let fly_alloc = fly_alloc.trim();
                if !fly_alloc.is_empty() {
                    return format!("custom:{value}|fly:{fly_alloc}");
                }
            }
            if let Ok(hostname) = std::env::var("HOSTNAME") {
                let hostname = hostname.trim();
                if !hostname.is_empty() {
                    return format!("custom:{value}|host:{hostname}");
                }
            }
            return format!("custom:{value}|pid:{}", std::process::id());
        }
    }

    if let Ok(value) = std::env::var("FLY_ALLOC_ID") {
        let value = value.trim();
        if !value.is_empty() {
            return format!("fly:{value}");
        }
    }
    if let Ok(value) = std::env::var("HOSTNAME") {
        let value = value.trim();
        if !value.is_empty() {
            return format!("host:{value}");
        }
    }
    format!("pid:{}", std::process::id())
}

/// Start the PostgreSQL listener for cross-instance realtime sync
/// This should be called once when the server starts
pub async fn start_pg_listener(hub: Arc<RealtimeHub>, db: Arc<CloudDB>, instance_id: String) {
    tokio::spawn(async move {
        let local_instance_id = instance_id;
        loop {
            match db.create_realtime_listener().await {
                Ok(mut listener) => {
                    tracing::info!("PostgreSQL realtime listener started");

                    loop {
                        match listener.recv().await {
                            Ok(notification) => {
                                let payload_str = notification.payload();

                                // Parse the payload
                                match serde_json::from_str::<BroadcastPayload>(payload_str) {
                                    Ok(payload) => {
                                        if payload.source_instance_id.as_deref()
                                            == Some(local_instance_id.as_str())
                                        {
                                            tracing::debug!(
                                                "Skipping self-originated NOTIFY payload"
                                            );
                                            continue;
                                        }

                                        let message_json = if let Some(message) = payload.message {
                                            Some(message)
                                        } else if let Some(server_seq) = payload.server_seq {
                                            let recovered =
                                                load_realtime_message_with_retry(&db, server_seq)
                                                    .await;
                                            if recovered.is_none() {
                                                tracing::warn!(server_seq, "Realtime fallback requested server_seq but no mutation was found after retries");
                                            }
                                            recovered
                                        } else {
                                            tracing::warn!(payload = %payload_str, "NOTIFY payload missing both message and server_seq");
                                            None
                                        };

                                        if let Some(message_json) = message_json {
                                            match serde_json::from_str::<SyncMessage>(&message_json)
                                            {
                                                Ok(message) => {
                                                    let description = message.description();
                                                    let scope_type = payload
                                                        .scope_type
                                                        .as_deref()
                                                        .unwrap_or("user");
                                                    match scope_type {
                                                        "org" => {}
                                                        "vault" => {
                                                            if let Some(vault_id) =
                                                                payload.scope_id.as_deref()
                                                            {
                                                                tracing::debug!(vault_id = %vault_id, msg = %description, "Received NOTIFY, broadcasting to vault");
                                                                hub.broadcast_to_vault(
                                                                    vault_id, message,
                                                                )
                                                                .await;
                                                            }
                                                        }
                                                        _ => {
                                                            if let Some(email) =
                                                                payload.email.as_deref()
                                                            {
                                                                tracing::debug!(email = %email, msg = %description, "Received NOTIFY, broadcasting to user");
                                                                hub.broadcast_to_user(
                                                                    email, message,
                                                                )
                                                                .await;
                                                            }
                                                        }
                                                    }
                                                }
                                                Err(e) => {
                                                    tracing::warn!(
                                                        error = %e,
                                                        payload = %payload_str,
                                                        "Failed to parse SyncMessage from NOTIFY"
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        tracing::warn!(
                                            error = %e,
                                            payload = %payload_str,
                                            "Failed to parse BroadcastPayload from NOTIFY"
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::error!(error = %e, "PostgreSQL listener error, reconnecting...");
                                break; // Break inner loop to reconnect
                            }
                        }
                    }
                }
                Err(e) => {
                    tracing::error!(error = %e, "Failed to create PostgreSQL listener, retrying in 5s...");
                }
            }

            // Wait before reconnecting
            tokio::time::sleep(tokio::time::Duration::from_secs(5)).await;
        }
    });
}

// ============================================================================
// Router
// ============================================================================

/// Create the realtime router and start the PostgreSQL listener
pub fn realtime_router(
    hub: Arc<RealtimeHub>,
    db: Arc<CloudDB>,
) -> Router<Arc<crate::auth::AuthState>> {
    let instance_id = realtime_instance_id();

    // Start the PostgreSQL listener for cross-instance sync
    tokio::spawn(start_pg_listener(
        hub.clone(),
        db.clone(),
        instance_id.clone(),
    ));

    let state = RealtimeState {
        db,
        hub,
        instance_id,
    };
    Router::new()
        .route("/api/realtime/ws", get(ws_handler))
        .with_state(state)
}
