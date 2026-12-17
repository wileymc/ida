// ============================================================================
// Realtime WebSocket Sync Client
// ============================================================================
//
// This module provides WebSocket-based realtime sync following the Linear/Figma
// pattern. It maintains a persistent connection to the server and receives/sends
// mutations in realtime.
//
// Features:
// - Automatic connection management with reconnection
// - Authentication via access token
// - Mutation broadcasting to/from server
// - Connection state tracking for UI
// - Automatic local database updates from remote mutations
//
// ============================================================================
// HOW TO ADD A NEW SYNCABLE ENTITY
// ============================================================================
//
// 1. Define YourEntityData struct in the shared wire protocol crate:
//    - sync/src/lib.rs
//    - Include created_at, updated_at timestamps
//    - Use Option<T> with #[serde(skip_serializing_if = "Option::is_none")] for optional fields
//
// 2. Define YourEntityMutation type alias:
//    pub type YourEntityMutation = Mutation<YourEntityData>;
//    (or a struct with action, id, data like the others)
//
// 3. Add variant to SyncMessage enum:
//    YourEntity(YourEntityMutation),
//
// 4. Add handler in handle_incoming_message() below to apply remote mutations:
//    SyncMessage::YourEntity(mutation) => { ... }
//
// 5. In lib.rs, when the entity changes locally, send the mutation:
//    let mutation = realtime::SyncMessage::YourEntity(realtime::YourEntityMutation { ... });
//    realtime::send_mutation(&app_handle, mutation).await;
//
// 6. On the server (server/src/):
//    - Implement db methods: upsert_your_entity(), delete_your_entity()
//    - Add handler arm in realtime.rs handle_mutation()
//
// ============================================================================

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tokio::sync::{broadcast, mpsc, Mutex, Notify, RwLock};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::oauth;
use crate::sessions;
use crate::sync::{CloudSyncClient, SyncConfig};
use crate::telemetry::TelemetryTracker;
use crate::AppState;

const MAX_PENDING_MUTATIONS: usize = 100;

// ============================================================================
// Message Types (single source of truth)
// ============================================================================

#[allow(unused_imports)]
pub use ida_sync::{
    AccountCommentData, AccountCommentMutation, AccountData, AccountMutation, AccountNoteData,
    AccountNoteMutation, AccountTaskData, AccountTaskMutation, ChunkData, ChunkMutation,
    ClientMutationMeta, Mutation, MutationAction, OrgAcronymEntry, OrgAcronymsData,
    OrgAcronymsMutation, OrgVocabularyData, OrgVocabularyMutation, PinnedResourceData,
    PinnedResourceMutation, PresenceUser, SessionData, SessionMutation, SessionNoteData,
    SessionNoteMutation, SourceData, SourceMutation, SyncMessage, TalkTrackData, TalkTrackMutation,
    TranscriptionData, TranscriptionMutation, VaultCatchUp, VaultData, VaultMutation,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresenceUpdate {
    pub vault_id: String,
    pub view_id: String,
    pub users: Vec<PresenceUser>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateAvailablePayload {
    pub version: String,
    pub notes: Option<String>,
    pub url: Option<String>,
}

// ============================================================================
// Connection State
// ============================================================================

/// WebSocket connection status
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    Disconnected,
    Connecting,
    Connected,
    Authenticated,
    Reconnecting,
    Error,
}

/// Realtime connection state (managed by Tauri)
pub struct RealtimeState {
    /// Current connection status
    pub status: RwLock<ConnectionStatus>,
    /// Connection ID from server
    pub connection_id: RwLock<Option<String>>,
    /// User email when authenticated
    pub user_email: RwLock<Option<String>>,
    /// Organization IDs when authenticated
    pub org_ids: RwLock<Vec<String>>,
    /// Active authorized vault IDs for realtime presence and as a fallback vault.
    pub active_vault_ids: RwLock<Vec<String>>,
    /// Last error message
    pub last_error: RwLock<Option<String>>,
    /// Timestamp of last successful message
    pub last_message_at: AtomicI64,
    /// Whether realtime sync is enabled
    pub enabled: AtomicBool,
    /// Channel to send messages to WebSocket
    pub outbound_tx: Mutex<Option<mpsc::Sender<SyncMessage>>>,
    /// Broadcast channel for incoming mutations (for local handling)
    pub inbound_tx: broadcast::Sender<SyncMessage>,
    /// Reconnection attempt count
    pub reconnect_attempts: AtomicI64,
    /// Last server-assigned sequence seen
    pub last_server_seq: AtomicI64,
    /// Queue of mutations pending to be sent when reconnected
    pending_mutations: Mutex<Vec<PendingMutation>>,
    /// Monotonic fence that invalidates a socket when the active profile changes.
    identity_generation: AtomicI64,
    identity_changed: Arc<Notify>,

    /// Pending chunk IDs to fetch bodies for (vault-scoped), batched to avoid one HTTP call per chunk.
    pending_chunk_fetches: Mutex<HashMap<String, Vec<String>>>,
    chunk_fetch_scheduled: AtomicBool,
}

#[derive(Debug, Clone)]
pub(crate) struct PendingMutation {
    id: Option<i64>,
    message: SyncMessage,
    owner_context: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    Queued,
}

fn emit_event_all_windows<T>(handle: &tauri::AppHandle, event: &str, payload: T)
where
    T: Serialize + Clone,
{
    crate::sync_events::emit_event_all_windows(handle, event, payload);
}

fn emit_unit_event_all_windows(handle: &tauri::AppHandle, event: &str) {
    crate::sync_events::emit_unit_event_all_windows(handle, event);
}

fn emit_unit_events_all_windows(handle: &tauri::AppHandle, events: &[&str]) {
    for event in events {
        emit_unit_event_all_windows(handle, event);
    }
}

fn publish_inbound_message(handle: &tauri::AppHandle, message: SyncMessage) {
    if let Some(state) = handle.try_state::<RealtimeState>() {
        let _ = state.inbound_tx.send(message);
    }
}

impl RealtimeState {
    pub fn new() -> Self {
        let (inbound_tx, _) = broadcast::channel(256);
        Self {
            status: RwLock::new(ConnectionStatus::Disconnected),
            connection_id: RwLock::new(None),
            user_email: RwLock::new(None),
            org_ids: RwLock::new(vec![]),
            active_vault_ids: RwLock::new(vec![]),
            last_error: RwLock::new(None),
            last_message_at: AtomicI64::new(0),
            enabled: AtomicBool::new(true),
            outbound_tx: Mutex::new(None),
            inbound_tx,
            reconnect_attempts: AtomicI64::new(0),
            last_server_seq: AtomicI64::new(0),
            pending_mutations: Mutex::new(Vec::new()),
            identity_generation: AtomicI64::new(0),
            identity_changed: Arc::new(Notify::new()),
            pending_chunk_fetches: Mutex::new(HashMap::new()),
            chunk_fetch_scheduled: AtomicBool::new(false),
        }
    }

    pub async fn set_status(&self, status: ConnectionStatus) {
        *self.status.write().await = status;
    }

    pub async fn get_status(&self) -> ConnectionStatus {
        *self.status.read().await
    }
}

async fn enqueue_chunk_fetch(handle: &tauri::AppHandle, vault_id: String, chunk_id: String) {
    let Some(state) = handle.try_state::<RealtimeState>() else {
        return;
    };

    {
        let mut guard = state.pending_chunk_fetches.lock().await;
        guard.entry(vault_id).or_default().push(chunk_id);
    }

    // Schedule a single background flush to batch multiple incoming chunk mutations.
    if state
        .chunk_fetch_scheduled
        .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }

    let handle_clone = handle.clone();
    tauri::async_runtime::spawn(async move {
        // Small debounce window to batch bursts (e.g., an indexing push).
        tokio::time::sleep(tokio::time::Duration::from_millis(350)).await;

        loop {
            let Some(state) = handle_clone.try_state::<RealtimeState>() else {
                return;
            };

            let pending: HashMap<String, Vec<String>> = {
                let mut guard = state.pending_chunk_fetches.lock().await;
                if guard.is_empty() {
                    break;
                }
                std::mem::take(&mut *guard)
            };

            let access_token = match CloudSyncClient::get_valid_access_token(&handle_clone).await {
                Ok(token) => token,
                Err(error) => {
                    debug!(error = %error, "Skipping realtime chunk body fetch: not authenticated");
                    break;
                }
            };

            let client = CloudSyncClient::new(SyncConfig::default());

            for (vault_id, mut ids) in pending {
                // If this vault isn't present locally, skip applying chunk bodies.
                let db: Option<std::sync::Arc<std::sync::Mutex<crate::vectordb::VectorDB>>> =
                    match handle_clone.try_state::<AppState>() {
                        Some(app_state) => match app_state.vault_manager.lock() {
                            Ok(manager_guard) => manager_guard
                                .as_ref()
                                .and_then(|manager| manager.get_vault_db(&vault_id).ok()),
                            Err(_) => None,
                        },
                        None => None,
                    };

                let Some(db) = db else {
                    continue;
                };

                // Deduplicate to avoid refetching the same chunk repeatedly during bursts.
                ids.sort();
                ids.dedup();

                const MAX_IDS_PER_FETCH: usize = 200;
                while !ids.is_empty() {
                    let take = ids.len().min(MAX_IDS_PER_FETCH);
                    let batch_ids: Vec<String> = ids.drain(0..take).collect();

                    match client
                        .fetch_vault_chunks_by_ids(&access_token, &vault_id, batch_ids)
                        .await
                    {
                        Ok(chunks) => {
                            let _ = crate::sync::store_cloud_chunks(
                                &handle_clone,
                                &db,
                                &vault_id,
                                chunks,
                                Vec::new(),
                            )
                            .await;
                        }
                        Err(error) => {
                            debug!(error = %error, vault_id = %vault_id, "Failed to fetch vault chunks by ids for realtime apply");
                            break;
                        }
                    }
                }
            }

            // Now that chunk bodies are applied (and sources may be upserted), refresh all windows.
            emit_unit_event_all_windows(&handle_clone, "sources-updated");
            emit_unit_event_all_windows(&handle_clone, "chunks-updated");
        }

        if let Some(state) = handle_clone.try_state::<RealtimeState>() {
            state.chunk_fetch_scheduled.store(false, Ordering::Relaxed);
        }
    });
}

impl Default for RealtimeState {
    fn default() -> Self {
        Self::new()
    }
}

/// Status returned to frontend
#[derive(Debug, Clone, Serialize)]
pub struct RealtimeStatus {
    pub status: ConnectionStatus,
    pub connection_id: Option<String>,
    pub user_email: Option<String>,
    pub org_ids: Vec<String>,
    pub active_vault_ids: Vec<String>,
    pub last_error: Option<String>,
    pub last_message_at: i64,
    pub enabled: bool,
    pub reconnect_attempts: i64,
    pub pending_mutations_count: usize,
}

// ============================================================================
// WebSocket Client
// ============================================================================

/// Start the realtime sync connection
pub fn start_realtime_sync(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        info!("Realtime sync task started");

        // Wait for app to initialize
        tokio::time::sleep(tokio::time::Duration::from_secs(5)).await;

        // Load any persisted offline mutations into memory
        load_persisted_mutations(&handle).await;

        // Initialize last_server_seq from durable cursor (so catch-up is incremental across restarts)
        if let Some(app_state) = handle.try_state::<crate::AppState>() {
            if let Ok(db_guard) = app_state.session_db.lock() {
                if let Some(db) = db_guard.as_ref() {
                    if let Ok(seq) = db.get_realtime_last_server_seq() {
                        if let Some(state) = handle.try_state::<RealtimeState>() {
                            state.last_server_seq.store(seq, Ordering::Relaxed);
                        }
                    }
                }
            }
        }

        let config = SyncConfig::default();
        let ws_url = get_ws_url(&config.server_url);

        loop {
            // Check if realtime sync is enabled
            let enabled = handle
                .try_state::<RealtimeState>()
                .map(|s| s.enabled.load(Ordering::Relaxed))
                .unwrap_or(false);

            if !enabled {
                debug!("Realtime sync disabled, waiting");
                tokio::time::sleep(tokio::time::Duration::from_secs(10)).await;
                continue;
            }

            let identity_generation = handle
                .try_state::<RealtimeState>()
                .map(|state| state.identity_generation.load(Ordering::SeqCst))
                .unwrap_or(0);

            // Get access token for the currently active profile.
            let access_token = match oauth::get_valid_access_token(&handle).await {
                Ok(token) => token,
                Err(e) => {
                    debug!(error = %e, "No valid access token for realtime sync");
                    tokio::time::sleep(tokio::time::Duration::from_secs(30)).await;
                    continue;
                }
            };

            if handle.try_state::<RealtimeState>().is_some_and(|state| {
                state.identity_generation.load(Ordering::SeqCst) != identity_generation
            }) {
                info!("Active profile changed while resolving realtime credentials; restarting");
                continue;
            }

            // Update status
            if let Some(state) = handle.try_state::<RealtimeState>() {
                state.set_status(ConnectionStatus::Connecting).await;
                let _ = handle.emit("realtime-status-changed", ());
            }

            // Connect with token in query string
            let url_with_token = format!("{}?token={}", ws_url, access_token);

            match connect_and_run(&handle, &url_with_token, identity_generation).await {
                Ok(()) => {
                    info!("Realtime connection closed normally");
                }
                Err(e) => {
                    warn!(error = %e, "Realtime connection error");
                    if let Some(state) = handle.try_state::<RealtimeState>() {
                        state.set_status(ConnectionStatus::Error).await;
                        *state.last_error.write().await = Some(e.to_string());
                        state.reconnect_attempts.fetch_add(1, Ordering::Relaxed);
                        let _ = handle.emit("realtime-status-changed", ());
                    }
                }
            }

            // Update status to reconnecting
            if let Some(state) = handle.try_state::<RealtimeState>() {
                state.set_status(ConnectionStatus::Reconnecting).await;
                let _ = handle.emit("realtime-status-changed", ());
            }

            // Exponential backoff for reconnection (max 60 seconds)
            let attempts = handle
                .try_state::<RealtimeState>()
                .map(|s| s.reconnect_attempts.load(Ordering::Relaxed))
                .unwrap_or(0);
            let delay = std::cmp::min(60, 2_i64.pow(attempts as u32));
            info!(delay_secs = delay, "Reconnecting in...");
            tokio::time::sleep(tokio::time::Duration::from_secs(delay as u64)).await;
        }
    });
}

/// Convert HTTP URL to WebSocket URL
fn get_ws_url(server_url: &str) -> String {
    let ws_url = server_url
        .replace("https://", "wss://")
        .replace("http://", "ws://");
    format!("{}/api/realtime/ws", ws_url)
}

/// Connect to WebSocket and run message loop
async fn connect_and_run(
    handle: &tauri::AppHandle,
    url: &str,
    identity_generation: i64,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    info!(url = %url.split('?').next().unwrap_or(url), "Connecting to realtime server");

    let (ws_stream, _) = connect_async(url).await?;
    let (mut write, mut read) = ws_stream.split();

    let identity_changed = handle
        .try_state::<RealtimeState>()
        .map(|state| state.identity_changed.clone())
        .ok_or("Realtime state unavailable")?;

    info!("WebSocket connected");

    // Create channel for outbound messages
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<SyncMessage>(64);

    // Store the sender in state
    if let Some(state) = handle.try_state::<RealtimeState>() {
        *state.outbound_tx.lock().await = Some(outbound_tx);
        state.set_status(ConnectionStatus::Connected).await;
        state.reconnect_attempts.store(0, Ordering::Relaxed);
        let _ = handle.emit("realtime-status-changed", ());
    }

    // Ping interval
    let mut ping_interval = tokio::time::interval(tokio::time::Duration::from_secs(30));

    loop {
        if handle.try_state::<RealtimeState>().is_some_and(|state| {
            state.identity_generation.load(Ordering::SeqCst) != identity_generation
        }) {
            info!("Closing stale realtime socket after profile switch");
            break;
        }

        tokio::select! {
            _ = identity_changed.notified() => {
                info!("Realtime identity context changed; reconnecting with fresh credentials");
                break;
            }
            // Handle incoming messages
            msg = read.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(sync_msg) = serde_json::from_str::<SyncMessage>(&text) {
                            handle_incoming_message(handle, sync_msg).await;
                        }
                    }
                    Some(Ok(Message::Close(_))) => {
                        info!("Server closed connection");
                        break;
                    }
                    Some(Err(e)) => {
                        error!(error = %e, "WebSocket receive error");
                        break;
                    }
                    None => {
                        info!("WebSocket stream ended");
                        break;
                    }
                    _ => {}
                }
            }
            // Handle outbound messages
            msg = outbound_rx.recv() => {
                if let Some(sync_msg) = msg {
                    if let Ok(json) = serde_json::to_string(&sync_msg) {
                        if let Err(e) = write.send(Message::Text(json.into())).await {
                            error!(error = %e, "Failed to send message");
                            break;
                        }
                    }
                }
            }
            // Send periodic pings
            _ = ping_interval.tick() => {
                let ping_msg = SyncMessage::Ping;
                if let Ok(json) = serde_json::to_string(&ping_msg) {
                    if let Err(e) = write.send(Message::Text(json.into())).await {
                        error!(error = %e, "Failed to send ping");
                        break;
                    }
                }
            }
        }
    }

    // Cleanup
    if let Some(state) = handle.try_state::<RealtimeState>() {
        *state.outbound_tx.lock().await = None;
        state.set_status(ConnectionStatus::Disconnected).await;
        let _ = handle.emit("realtime-status-changed", ());
    }

    Ok(())
}

/// Handle incoming message from server
async fn handle_incoming_message(handle: &tauri::AppHandle, message: SyncMessage) {
    if crate::active_admin_workspace_id(handle).is_some()
        && (is_realtime_data_mutation(&message) || matches!(&message, SyncMessage::CalendarChanged))
    {
        warn!("Admin guard active: ignored ordinary realtime/calendar data while viewing snapshot");
        return;
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    if let Some(state) = handle.try_state::<RealtimeState>() {
        state.last_message_at.store(now, Ordering::Relaxed);
        if let Some(seq) = message.server_seq() {
            let current = state.last_server_seq.load(Ordering::Relaxed);
            if seq <= current && !matches!(message, SyncMessage::AccountMerged { .. }) {
                debug!(
                    seq = seq,
                    current_seq = current,
                    "Skipping replayed realtime mutation"
                );
                return;
            }
            if seq > current {
                update_last_server_seq(state.inner(), seq);
            }

            // Persist durable cursor (best-effort)
            if let Some(app_state) = handle.try_state::<crate::AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        let _ = db.set_realtime_last_server_seq(seq);
                    }
                }
            }
        }
    }

    // Skip echo mutations that originated from this exact websocket connection — they've
    // already been applied locally.
    //
    // Prefer origin_connection_id over device_id: device_id is persisted to disk and can
    // be duplicated across machines via Migration Assistant / backups, which would cause
    // cross-device realtime updates to be incorrectly dropped.
    if let Some(origin_connection_id) = message.origin_connection_id() {
        if let Some(state) = handle.try_state::<RealtimeState>() {
            let local_connection_id = state.connection_id.read().await.clone();
            if local_connection_id.as_deref() == Some(origin_connection_id) {
                debug!(origin_connection_id = %origin_connection_id, "Skipping self-originated mutation");
                return;
            }
        }
    } else if let Some(incoming_device_id) = message.device_id() {
        // Fallback for legacy/edge cases where origin_connection_id is missing.
        if let Ok(local_device_id) = TelemetryTracker::get_or_create_device_id() {
            if incoming_device_id == local_device_id {
                debug!(device_id = %incoming_device_id, "Skipping self-originated mutation (device_id fallback)");
                return;
            }
        }
    }

    // Realtime should only apply after local bootstrap is established.
    // For fresh clients, HTTP snapshot/bootstrap is authoritative; websocket data
    // before that point causes noisy replay storms and redundant upserts.
    if is_realtime_data_mutation(&message) {
        let is_bootstrapped = is_local_user_bootstrapped(handle);

        if !is_bootstrapped {
            debug!(
                "Skipping realtime mutation apply because local bootstrap has not completed yet"
            );
            return;
        }
    }

    let mut message = message;
    if let Some(id) = message.account_parent_mut() {
        if let Some(state) = handle.try_state::<AppState>() {
            if let Ok(guard) = state.session_db.lock() {
                if let Some(target) = guard
                    .as_ref()
                    .and_then(|db| db.merged_account_target(id, None).ok().flatten())
                {
                    *id = target;
                }
            }
        }
    }
    match message {
        SyncMessage::AuthOk { email } => {
            // Normalize email to lowercase for consistent matching
            let email = email.to_lowercase();
            let active_context = active_profile_context(handle).ok();
            if active_context.as_deref() != Some(email.as_str()) {
                warn!(
                    authenticated_email = %email,
                    active_profile = ?active_context,
                    "Realtime socket authenticated for a stale profile; closing before any queued writes are flushed"
                );
                mark_identity_context_changed(handle);
                return;
            }
            info!(email = %email, "Realtime authenticated for vault sync");
            if let Some(state) = handle.try_state::<RealtimeState>() {
                *state.user_email.write().await = Some(email.clone());
                *state.org_ids.write().await = Vec::new();
                state.set_status(ConnectionStatus::Authenticated).await;
                let _ = handle.emit("realtime-status-changed", ());

                let mut catchup_seq = state.last_server_seq.load(Ordering::Relaxed);

                // If realtime cursor is unset but local bootstrap has not completed yet,
                // seed cursor to current server head so bootstrap remains authoritative
                // and we avoid replaying the entire historical mutation log on connect.
                if catchup_seq == 0 && !is_local_user_bootstrapped(handle) {
                    if let Some(head_seq) = fetch_realtime_catchup_head_seq(handle).await {
                        catchup_seq = head_seq;
                        update_last_server_seq(state.inner(), head_seq);

                        if let Some(app_state) = handle.try_state::<crate::AppState>() {
                            if let Ok(db_guard) = app_state.session_db.lock() {
                                if let Some(db) = db_guard.as_ref() {
                                    let _ = db.set_realtime_last_server_seq(head_seq);
                                }
                            }
                        }

                        info!(
                            head_seq,
                            "Initialized realtime catch-up cursor to server head before bootstrap"
                        );
                    }
                }

                // We want vault metadata (like name) to live-update even when a vault isn't
                // currently "active" in the workspace UI. Subscribe to all sync-enabled local
                // vaults the user is authorized to access.
                let subscribed_vault_ids = get_authorized_sync_enabled_local_vault_ids(handle)
                    .await
                    .into_iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect::<Vec<_>>();

                // Preserve existing behavior for active vaults (presence + fallbacks).
                let active_vault_ids = get_authorized_active_vault_ids(handle).await;

                // IMPORTANT: Always include active vaults in subscriptions/catch-up.
                // Otherwise, if the user has *any* sync-enabled vault (e.g. an org vault),
                // we would stop subscribing to the currently active personal vault and miss
                // knowledge base source/chunk realtime updates.
                let vault_ids_for_catchup = {
                    let mut set = std::collections::BTreeSet::new();
                    for id in &subscribed_vault_ids {
                        set.insert(id.clone());
                    }
                    for id in &active_vault_ids {
                        set.insert(id.clone());
                    }
                    set.into_iter().collect::<Vec<_>>()
                };

                let vault_catchups = vault_ids_for_catchup
                    .iter()
                    .map(|vault_id| VaultCatchUp {
                        vault_id: vault_id.clone(),
                        since_seq: catchup_seq,
                    })
                    .collect::<Vec<_>>();
                *state.active_vault_ids.write().await = active_vault_ids.clone();

                let _ = send_mutation(
                    handle,
                    SyncMessage::CatchUp {
                        user_since_seq: catchup_seq,
                        vaults: vault_catchups,
                    },
                )
                .await;

                for vault_id in vault_ids_for_catchup {
                    let _ = send_mutation(handle, SyncMessage::Subscribe { vault_id }).await;
                }

                // Flush any pending mutations that were queued while disconnected
                flush_pending_mutations(handle).await;
            }
        }
        SyncMessage::AuthError { message } => {
            error!(error = %message, "Realtime auth failed");
            if let Some(state) = handle.try_state::<RealtimeState>() {
                *state.last_error.write().await = Some(message);
                state.set_status(ConnectionStatus::Error).await;
                let _ = handle.emit("realtime-status-changed", ());
            }
        }
        SyncMessage::Connected { connection_id } => {
            debug!(connection_id = %connection_id, "Received connection ID");
            if let Some(state) = handle.try_state::<RealtimeState>() {
                *state.connection_id.write().await = Some(connection_id);
            }
        }
        SyncMessage::Pong => {
            debug!("Received pong");
        }
        SyncMessage::Subscribed { vault_id } => {
            debug!(vault_id = %vault_id, "Subscribed to vault");
        }
        SyncMessage::Presence {
            vault_id,
            view_id,
            users,
        } => {
            let _ = handle.emit(
                "presence-updated",
                PresenceUpdate {
                    vault_id,
                    view_id,
                    users,
                },
            );
        }
        SyncMessage::CalendarChanged => {
            emit_unit_event_all_windows(handle, "calendar-updated");
        }
        SyncMessage::UpdateAvailable {
            version,
            notes,
            url,
        } => {
            info!(version = %version, "Received UpdateAvailable broadcast");
            emit_event_all_windows(
                handle,
                "update-available",
                UpdateAvailablePayload {
                    version,
                    notes,
                    url,
                },
            );
        }
        SyncMessage::AccountMerged {
            redirect, account, ..
        } => {
            if let Some(state) = handle.try_state::<AppState>() {
                if let Ok(guard) = state.session_db.lock() {
                    if let Some(db) = guard.as_ref() {
                        let result =
                            db.install_account_merges(std::slice::from_ref(&redirect), &account);
                        if let Err(error) = result {
                            warn!(%error, "Failed to apply account merge");
                        }
                    }
                }
            }
            use crate::sync_events::SyncDomain::*;
            crate::sync_events::emit_sync_data_changed(
                handle,
                "account-merge",
                &[
                    Accounts,
                    Sessions,
                    AccountTasks,
                    AccountNotes,
                    AccountComments,
                    AccountStageTransitions,
                    PinnedResources,
                    People,
                ],
            );
        }
        // Handle mutations from other clients - apply to local database
        SyncMessage::Account(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account mutation");

            // If a mutation is missing vault_id (legacy), fall back to the first active vault.
            // accounts.vault_id is enforced at the DB level.
            let fallback_vault_id: Option<String> =
                if let Some(rt_state) = handle.try_state::<RealtimeState>() {
                    rt_state.active_vault_ids.read().await.first().cloned()
                } else {
                    None
                };

            // Apply mutation to local database
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let effective_vault_id = data
                                        .vault_id
                                        .as_deref()
                                        .filter(|v| !v.trim().is_empty())
                                        .or(fallback_vault_id.as_deref());
                                    let Some(effective_vault_id) = effective_vault_id else {
                                        warn!(cloud_id = %mutation.id, "Skipping realtime account upsert missing vault_id (no fallback vault available)");
                                        // Still broadcast inbound message + UI refresh so callers can react.
                                        publish_inbound_message(
                                            handle,
                                            SyncMessage::Account(mutation.clone()),
                                        );
                                        emit_unit_event_all_windows(handle, "accounts-updated");
                                        return;
                                    };
                                    info!(
                                        cloud_id = %mutation.id,
                                        name = %data.name,
                                        stage = ?data.stage,
                                        updated_at = data.updated_at,
                                        "Upserting account from cloud"
                                    );
                                    eprintln!(
                                        "[sync-debug] mutation=inbound_account stage=before-local-apply cloud_id={} assignees={:?} updated_at={} origin_connection_id={:?}",
                                        mutation.id,
                                        data.assignees,
                                        data.updated_at,
                                        mutation.origin_connection_id
                                    );
                                    match db.upsert_account_from_cloud(
                                        &mutation.id,
                                        &data.name,
                                        Some(data.slug.as_str()).filter(|s| !s.is_empty()),
                                        data.domain.as_deref(),
                                        data.industry.as_deref(),
                                        data.stage.as_deref(),
                                        data.disqualified_reason.as_deref(),
                                        data.estimated_deal_size,
                                        data.priority.as_deref(),
                                        data.people_overrides.as_deref(),
                                        data.custom_properties.as_deref(),
                                        effective_vault_id,
                                        Some(data.assignees.as_slice()),
                                        data.created_at,
                                        data.updated_at,
                                    ) {
                                        Ok(id) => {
                                            if let Ok(account) = db.get_account(&id) {
                                                eprintln!(
                                                    "[sync-debug] mutation=inbound_account stage=after-local-apply cloud_id={} local_id={} local_assignees={:?} local_updated_at={}",
                                                    mutation.id,
                                                    id,
                                                    account.assignees,
                                                    account.updated_at
                                                );
                                            }
                                            info!(local_id = %id, "Account upserted successfully")
                                        }
                                        Err(e) => {
                                            warn!(error = %e, "Failed to upsert account from cloud")
                                        }
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                info!(cloud_id = %mutation.id, "Deleting account from realtime mutation");
                                match db.delete_account_by_cloud_id(&mutation.id) {
                                    Ok(deleted) => {
                                        info!(cloud_id = %mutation.id, deleted = deleted, "Account deletion result")
                                    }
                                    Err(e) => {
                                        warn!(cloud_id = %mutation.id, error = %e, "Failed to delete account")
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Broadcast to local handlers
            publish_inbound_message(handle, SyncMessage::Account(mutation));
            // Emit event for UI refresh
            emit_unit_event_all_windows(handle, "accounts-updated");
        }
        SyncMessage::Session(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received session mutation");

            // Apply mutation to local database
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    info!(
                                        cloud_id = %mutation.id,
                                        title = ?data.title,
                                        account_id = ?data.account_id,
                                        vault_id = ?data.vault_id,
                                        calendar_event_id = ?data.calendar_event_id,
                                        calendar_event_summary = ?data.calendar_event_summary,
                                        updated_at = data.updated_at,
                                        "Upserting session from cloud"
                                    );
                                    match db.upsert_session_from_cloud(
                                        &mutation.id,
                                        data.account_id.as_deref(),
                                        Some(data.vault_id.as_str()),
                                        data.title.as_deref(),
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
                                        data.updated_at,
                                        data.owner_email.as_deref(),
                                    ) {
                                        Ok(id) => {
                                            info!(local_id = id, "Session upserted successfully")
                                        }
                                        Err(e) => {
                                            warn!(error = %e, "Failed to upsert session from cloud")
                                        }
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_session_by_cloud_id(&mutation.id);
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::Session(mutation));
            // Emit both sessions and accounts updated since session-account links affect both
            emit_unit_events_all_windows(handle, &["sessions-updated", "accounts-updated"]);
        }
        SyncMessage::AccountNote(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account note mutation");

            // Apply mutation to local database
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    if !data.account_id.is_empty() {
                                        info!(
                                            cloud_id = %mutation.id,
                                            account_cloud_id = %data.account_id,
                                            content_len = data.content.len(),
                                            updated_at = data.updated_at,
                                            "Upserting account note from cloud"
                                        );
                                        match db.upsert_account_note_from_cloud(
                                            &mutation.id,
                                            &data.account_id,
                                            data.title.as_deref(),
                                            &data.content,
                                            data.crdt_state.as_deref(),
                                            data.created_at,
                                            data.updated_at,
                                            mutation.device_id.as_deref(),
                                        ) {
                                            Ok(id) => info!(
                                                local_id = id,
                                                "Account note upserted successfully"
                                            ),
                                            Err(e) => {
                                                warn!(error = %e, "Failed to upsert account note from cloud")
                                            }
                                        }
                                    } else {
                                        warn!(cloud_id = %mutation.id, "Account note mutation has empty account_id, skipping");
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_account_note_by_cloud_id(&mutation.id);
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::AccountNote(mutation));
            emit_unit_event_all_windows(handle, "account-notes-updated");
        }

        SyncMessage::AccountComment(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account comment mutation");

            let mut local_account_id_for_event: Option<String> = None;

            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    if !data.account_id.is_empty() {
                                        match db.upsert_account_comment_from_cloud(
                                            &mutation.id,
                                            &data.account_id,
                                            data.parent_id.as_deref(),
                                            data.author_email.as_deref(),
                                            &data.content,
                                            data.created_at,
                                            data.updated_at,
                                        ) {
                                            Ok((_comment_local_id, account_local_id)) => {
                                                local_account_id_for_event = Some(account_local_id);
                                            }
                                            Err(e) => {
                                                warn!(error = %e, "Failed to upsert account comment from cloud");
                                            }
                                        }
                                    } else {
                                        warn!(cloud_id = %mutation.id, "Account comment mutation has empty account_id, skipping");
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                match db.delete_account_comment_by_cloud_id(&mutation.id) {
                                    Ok(account_id_opt) => {
                                        local_account_id_for_event = account_id_opt;
                                    }
                                    Err(e) => {
                                        warn!(cloud_id = %mutation.id, error = %e, "Failed to delete account comment");
                                    }
                                }
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::AccountComment(mutation));

            if let Some(account_id) = local_account_id_for_event {
                emit_event_all_windows(handle, "account-comments-updated", account_id);
            } else {
                // Fallback: refresh higher-level caches if we can't map to a local account_id
                emit_unit_event_all_windows(handle, "accounts-updated");
            }
        }

        SyncMessage::AccountTask(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account task mutation");

            let mut local_account_id_for_event: Option<String> = None;

            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    // account_id may be empty for accountless
                                    // (inbox) tasks — still apply the upsert.
                                    match db.upsert_account_task_from_cloud(
                                        &mutation.id,
                                        &data.vault_id,
                                        &data.account_id,
                                        &data.title,
                                        data.details.as_deref(),
                                        data.due_date.as_deref(),
                                        &data.status,
                                        data.completed,
                                        &data.assignees,
                                        data.crdt_state.as_deref(),
                                        mutation.device_id.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                    ) {
                                        Ok((_task_local_id, account_local_id)) => {
                                            if !account_local_id.is_empty() {
                                                local_account_id_for_event = Some(account_local_id);
                                            }
                                        }
                                        Err(e) => {
                                            warn!(error = %e, "Failed to upsert account task from cloud");
                                        }
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                match db.delete_account_task_by_cloud_id(&mutation.id) {
                                    Ok(account_id_opt) => {
                                        local_account_id_for_event = account_id_opt;
                                    }
                                    Err(e) => {
                                        warn!(cloud_id = %mutation.id, error = %e, "Failed to delete account task");
                                    }
                                }
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::AccountTask(mutation));

            emit_unit_event_all_windows(handle, "account-tasks-updated");
            if let Some(account_id) = local_account_id_for_event {
                emit_event_all_windows(handle, "account-updated", account_id);
            } else {
                emit_unit_event_all_windows(handle, "accounts-updated");
            }
        }
        SyncMessage::AccountStageTransition(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account stage transition mutation");

            // Transitions are server-authored and append-only, so only
            // Create is meaningful. Delete/Update are ignored.
            let mut local_account_id_for_event: Option<String> = None;
            if matches!(
                mutation.action,
                MutationAction::Create | MutationAction::Update
            ) {
                if let Some(data) = &mutation.data {
                    if let Some(app_state) = handle.try_state::<AppState>() {
                        if let Ok(db_guard) = app_state.session_db.lock() {
                            if let Some(db) = db_guard.as_ref() {
                                if let Err(e) = db.upsert_account_stage_transition_from_cloud(
                                    &mutation.id,
                                    &data.account_id,
                                    data.from_stage.as_deref(),
                                    data.to_stage.as_deref(),
                                    data.transitioned_at,
                                ) {
                                    warn!(error = %e, "Failed to upsert account stage transition from cloud");
                                } else {
                                    local_account_id_for_event = Some(data.account_id.clone());
                                }
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::AccountStageTransition(mutation));

            emit_unit_event_all_windows(handle, "account-stage-transitions-updated");
            if let Some(account_id) = local_account_id_for_event {
                emit_event_all_windows(handle, "account-updated", account_id);
            }
        }
        SyncMessage::SessionNote(mutation) => {
            // Log content length to help debug sync issues
            let content_len = mutation.data.as_ref().map(|d| d.content.len()).unwrap_or(0);
            info!(action = ?mutation.action, id = %mutation.id, content_len = content_len, "Received session note mutation");

            // Apply mutation to local database
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let session_cloud_id = if data.session_id.is_empty() {
                                        None
                                    } else {
                                        Some(data.session_id.as_str())
                                    };
                                    let content_preview: String =
                                        data.content.chars().take(100).collect();
                                    info!(
                                        id = %mutation.id,
                                        session_cloud_id = ?session_cloud_id,
                                        content_len = data.content.len(),
                                        content_preview = %content_preview,
                                        "Upserting session note from realtime"
                                    );
                                    match db.upsert_session_note_from_cloud(
                                        &mutation.id,
                                        session_cloud_id,
                                        data.title.as_deref(),
                                        &data.content,
                                        data.crdt_state.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                        mutation.device_id.as_deref(),
                                    ) {
                                        Ok(local_id) => {
                                            info!(id = %mutation.id, local_id = local_id, "Session note upserted successfully");
                                        }
                                        Err(e) => {
                                            error!(id = %mutation.id, error = %e, "Failed to upsert session note");
                                        }
                                    }
                                }
                            }
                            MutationAction::Delete => {
                                if let Err(e) = db.delete_session_note_by_cloud_id(&mutation.id) {
                                    error!(id = %mutation.id, error = %e, "Failed to delete session note");
                                }
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::SessionNote(mutation));
            emit_unit_event_all_windows(handle, "session-notes-updated");
        }
        SyncMessage::Chunk(mutation) => {
            info!(action = ?mutation.action, vault_id = %mutation.vault_id, "Received chunk mutation");
            // Queue chunk body fetch + local apply so documentation sources appear immediately
            // without requiring a manual reload/sync.
            match mutation.action {
                MutationAction::Create | MutationAction::Update => {
                    let handle_clone = handle.clone();
                    let vault_id = mutation.vault_id.clone();
                    let chunk_id = mutation.chunk_id.clone();
                    tauri::async_runtime::spawn(async move {
                        enqueue_chunk_fetch(&handle_clone, vault_id, chunk_id).await;
                    });
                }
                MutationAction::Delete => {
                    if let Some(app_state) = handle.try_state::<AppState>() {
                        if let Ok(manager_guard) = app_state.vault_manager.lock() {
                            if let Some(manager) = manager_guard.as_ref() {
                                if let Ok(db) = manager.get_vault_db(&mutation.vault_id) {
                                    if let Ok(db_guard) = db.lock() {
                                        let _ = db_guard
                                            .delete_chunks_by_ids(&vec![mutation.chunk_id.clone()]);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::Chunk(mutation));

            let _ = handle.emit("chunks-updated", ());
        }
        SyncMessage::Transcription(mutation) => {
            debug!(action = ?mutation.action, id = %mutation.id, "Received transcription mutation");
            publish_inbound_message(handle, SyncMessage::Transcription(mutation));
        }
        SyncMessage::PinnedResource(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received pinned resource mutation");

            // Apply mutation to local database
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let _ = db.upsert_pinned_resource_from_cloud(
                                        &mutation.id,
                                        data.session_id.as_deref(),
                                        data.account_id.as_deref(),
                                        &data.resource_type,
                                        &data.title,
                                        &data.content,
                                        data.url.as_deref(),
                                        data.timestamp,
                                    );
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_pinned_resource_by_id(&mutation.id);
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::PinnedResource(mutation));
            emit_unit_event_all_windows(handle, "pinned-resources-updated");
        }
        SyncMessage::TalkTrack(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received talk track mutation");

            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let _ = db.upsert_talk_track_from_cloud(
                                        &mutation.id,
                                        &data.title,
                                        &data.content,
                                        data.icon.as_deref(),
                                        data.sort_order,
                                        data.vault_id.as_deref(),
                                        data.crdt_state.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                        mutation.device_id.as_deref(),
                                    );
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_talk_track_by_cloud_id(&mutation.id);
                            }
                        }
                    }
                }
            }

            publish_inbound_message(handle, SyncMessage::TalkTrack(mutation));
            emit_unit_event_all_windows(handle, "talk-tracks-updated");
        }
        // === Person (vault-scoped identity) ===
        SyncMessage::Person(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received person mutation");
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let _ = db.upsert_person(
                                        &mutation.id,
                                        &data.vault_id,
                                        &data.canonical_email,
                                        data.name.as_deref(),
                                        data.title.as_deref(),
                                        data.is_internal,
                                        data.internal_user_email.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                    );
                                    let _ = db.set_person_identity_from_cloud(
                                        &mutation.id,
                                        data.person_identity.as_deref(),
                                        data.updated_at,
                                    );
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_person(&mutation.id);
                            }
                        }
                    }
                }
            }
            publish_inbound_message(handle, SyncMessage::Person(mutation));
            emit_unit_event_all_windows(handle, "people-updated");
        }

        // === AccountPerson (account-context link + overrides) ===
        SyncMessage::AccountPerson(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received account_person mutation");
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let _ = db.upsert_account_person(
                                        &mutation.id,
                                        &data.vault_id,
                                        &data.account_id,
                                        &data.person_id,
                                        data.override_role.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                    );
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_account_person(&mutation.id);
                            }
                        }
                    }
                }
            }
            publish_inbound_message(handle, SyncMessage::AccountPerson(mutation));
            emit_unit_event_all_windows(handle, "people-updated");
        }

        // === SessionPerson (meeting participant snapshot) ===
        SyncMessage::SessionPerson(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received session_person mutation");
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(db_guard) = app_state.session_db.lock() {
                    if let Some(db) = db_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = &mutation.data {
                                    let _ = db.upsert_session_person(
                                        &mutation.id,
                                        &data.vault_id,
                                        &data.session_id,
                                        &data.person_id,
                                        data.response_status.as_deref(),
                                        data.is_self,
                                        data.attendees_omitted,
                                        data.source_event_id.as_deref(),
                                        data.created_at,
                                        data.updated_at,
                                    );
                                }
                            }
                            MutationAction::Delete => {
                                let _ = db.delete_session_person(&mutation.id);
                            }
                        }
                    }
                }
            }
            publish_inbound_message(handle, SyncMessage::SessionPerson(mutation));
            emit_unit_event_all_windows(handle, "people-updated");
        }

        SyncMessage::VaultVocabulary(mutation) => {
            info!(org_id = %mutation.org_id, "Received vault vocabulary update");
            let target_vault_id = mutation
                .vault_id
                .clone()
                .or_else(|| get_active_vault_ids(handle).first().cloned());

            if let Some(vault_id) = target_vault_id.clone() {
                crate::vocabulary::set_active_vault(Some(vault_id.clone()));
            }

            let mut merged = crate::vocabulary::get_vocabulary();
            let terms = mutation.data.map(|d| d.terms).unwrap_or_default();
            for term in terms {
                merged.add(term);
            }
            crate::vocabulary::set_vocabulary(merged.clone());
            if let Some(app_data_dir) = crate::get_workspace_app_data_dir(handle) {
                if let Err(e) = crate::vocabulary::persist_vocabulary_for_vault(
                    &app_data_dir,
                    target_vault_id.as_deref(),
                )
                .await
                {
                    warn!(error = %e, "Failed to persist vault vocabulary");
                }
            }
            let _ = handle.emit("vocabulary-updated", ());
        }
        SyncMessage::VaultAcronyms(mutation) => {
            info!(org_id = %mutation.org_id, "Received vault acronyms update");
            let target_vault_id = mutation
                .vault_id
                .clone()
                .or_else(|| get_active_vault_ids(handle).first().cloned());

            if let Some(vault_id) = target_vault_id.clone() {
                crate::acronyms::set_active_vault(Some(vault_id.clone()));
            }

            let mut merged = crate::acronyms::get_acronyms();
            let entries = mutation.data.map(|d| d.entries).unwrap_or_default();
            for entry in entries {
                if !entry.acronym.trim().is_empty() && !entry.expansion.trim().is_empty() {
                    merged.add(entry.acronym, entry.expansion);
                }
            }
            crate::acronyms::set_acronyms(merged.clone());
            if let Some(app_data_dir) = crate::get_workspace_app_data_dir(handle) {
                if let Err(e) = crate::acronyms::persist_acronyms_for_vault(
                    &app_data_dir,
                    target_vault_id.as_deref(),
                )
                .await
                {
                    warn!(error = %e, "Failed to persist vault acronyms");
                }
            }
            let _ = handle.emit("acronyms-updated", ());
        }
        SyncMessage::Vault(mutation) => {
            info!(action = ?mutation.action, id = %mutation.id, "Received vault mutation");
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(manager_guard) = app_state.vault_manager.lock() {
                    if let Some(manager) = manager_guard.as_ref() {
                        match mutation.action {
                            MutationAction::Delete => {
                                const RETENTION_DAYS: i64 = 60;
                                let _ = manager.soft_delete_vault(&mutation.id, RETENTION_DAYS);

                                // If we were in this workspace, switch away and notify UI.
                                let next_active_vault_id =
                                    manager.get_workspace_config().ok().and_then(|cfg| {
                                        cfg.active_vaults.first().map(|v| v.vault_id.clone())
                                    });

                                if let Ok(mut current) = app_state.current_session_id.lock() {
                                    *current = None;
                                }

                                emit_event_all_windows(
                                    handle,
                                    "workspace-vault-changed",
                                    serde_json::json!({
                                        "active_vault_id": next_active_vault_id,
                                    }),
                                );
                                emit_unit_event_all_windows(handle, "sessions-updated");
                                emit_unit_event_all_windows(handle, "vaults-updated");
                                emit_unit_event_all_windows(handle, "sources-updated");
                            }
                            MutationAction::Create | MutationAction::Update => {
                                if let Some(data) = mutation.data {
                                    let _ = manager.update_vault(
                                        &mutation.id,
                                        crate::vaults::VaultUpdate {
                                            name: Some(data.name.clone()),
                                            org_id: data.org_id,
                                            logo_url: data.logo_url,
                                            ..Default::default()
                                        },
                                    );
                                    // Apply account_stages if present in the mutation
                                    if let Some(stages_value) = data.account_stages {
                                        if let Ok(stages) = serde_json::from_value::<
                                            Vec<crate::vaults::StageConfig>,
                                        >(
                                            stages_value
                                        ) {
                                            let _ = manager.update_account_stages_for_vault(
                                                &mutation.id,
                                                stages,
                                            );
                                            emit_unit_event_all_windows(
                                                handle,
                                                "workspace-config-updated",
                                            );
                                        }
                                    }
                                    if let Some(domain_rules_value) = data.calendar_domain_rules {
                                        if let Ok(domain_rules) = serde_json::from_value::<
                                            crate::vaults::CalendarDomainRules,
                                        >(
                                            domain_rules_value
                                        ) {
                                            let _ = manager.update_calendar_domain_rules_for_vault(
                                                &mutation.id,
                                                domain_rules,
                                            );
                                            emit_unit_event_all_windows(
                                                handle,
                                                "workspace-config-updated",
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            emit_unit_event_all_windows(handle, "vaults-updated");
        }
        SyncMessage::Source(mutation) => {
            info!(action = ?mutation.action, vault_id = %mutation.vault_id, source_id = %mutation.source_id, "Received source mutation");
            if let Some(app_state) = handle.try_state::<AppState>() {
                if let Ok(manager_guard) = app_state.vault_manager.lock() {
                    if let Some(manager) = manager_guard.as_ref() {
                        if let Ok(db) = manager.get_vault_db(&mutation.vault_id) {
                            let db_guard = db.lock().unwrap();
                            match mutation.action {
                                MutationAction::Create | MutationAction::Update => {
                                    if let Some(data) = mutation.data {
                                        let _ = db_guard
                                            .update_source_name(&mutation.source_id, &data.name);
                                    }
                                }
                                MutationAction::Delete => {
                                    let _ = db_guard.delete_source(&mutation.source_id);
                                }
                            }
                        }
                    }
                }
            }
            emit_unit_event_all_windows(handle, "sources-updated");
        }
        SyncMessage::VaultAccessChanged(event) => {
            info!(action = ?event.action, vault_id = %event.vault_id, "Received vault access change");
            emit_event_all_windows(
                handle,
                "vault-access-changed",
                serde_json::json!({
                    "action": format!("{:?}", event.action).to_lowercase(),
                    "vault_id": event.vault_id,
                    "vault_name": event.vault_name,
                    "actor_email": event.actor_email,
                }),
            );
            emit_unit_event_all_windows(handle, "vaults-updated");
        }
        _ => {}
    }
}

/// Apply a server-provided realtime message (used by HTTP catch-up).
pub async fn apply_sync_message_from_server(handle: &tauri::AppHandle, message: SyncMessage) {
    handle_incoming_message(handle, message).await;
}

fn is_realtime_data_mutation(message: &SyncMessage) -> bool {
    matches!(
        message,
        SyncMessage::AccountMerged { .. }
            | SyncMessage::Account(_)
            | SyncMessage::Session(_)
            | SyncMessage::AccountNote(_)
            | SyncMessage::AccountComment(_)
            | SyncMessage::AccountTask(_)
            | SyncMessage::AccountStageTransition(_)
            | SyncMessage::SessionNote(_)
            | SyncMessage::Transcription(_)
            | SyncMessage::PinnedResource(_)
            | SyncMessage::Chunk(_)
            | SyncMessage::Source(_)
            | SyncMessage::TalkTrack(_)
            | SyncMessage::Vault(_)
            | SyncMessage::Person(_)
            | SyncMessage::AccountPerson(_)
            | SyncMessage::SessionPerson(_)
    )
}

fn is_local_user_bootstrapped(handle: &tauri::AppHandle) -> bool {
    let Some(app_state) = handle.try_state::<crate::AppState>() else {
        return false;
    };
    let Ok(db_guard) = app_state.session_db.lock() else {
        return false;
    };
    let Some(db) = db_guard.as_ref() else {
        return false;
    };
    db.get_user_data_sync_version().unwrap_or(0) > 0
}

async fn fetch_realtime_catchup_head_seq(handle: &tauri::AppHandle) -> Option<i64> {
    let access_token = match oauth::get_valid_access_token(handle).await {
        Ok(token) => token,
        Err(e) => {
            debug!(error = %e, "Failed to get access token for realtime catch-up head");
            return None;
        }
    };

    let client = CloudSyncClient::new(SyncConfig::default());
    match client.catchup_head(&access_token).await {
        Ok(head) => Some(head.head_seq),
        Err(e) => {
            debug!(error = %e, "Failed to fetch realtime catch-up head");
            None
        }
    }
}

fn update_last_server_seq(state: &RealtimeState, seq: i64) {
    let mut current = state.last_server_seq.load(Ordering::Relaxed);
    while seq > current {
        match state.last_server_seq.compare_exchange(
            current,
            seq,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(next) => current = next,
        }
    }
}

fn get_active_vault_ids(handle: &tauri::AppHandle) -> Vec<String> {
    let state = match handle.try_state::<AppState>() {
        Some(s) => s,
        None => return Vec::new(),
    };

    let manager_guard = match state.vault_manager.lock() {
        Ok(guard) => guard,
        Err(_) => return Vec::new(),
    };

    let manager = match manager_guard.as_ref() {
        Some(mgr) => mgr,
        None => return Vec::new(),
    };

    match manager.get_workspace_config() {
        Ok(config) => config
            .active_vaults
            .into_iter()
            .map(|v| v.vault_id)
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn get_sync_enabled_local_vault_ids(handle: &tauri::AppHandle) -> Vec<String> {
    let state = match handle.try_state::<AppState>() {
        Some(s) => s,
        None => return Vec::new(),
    };

    let manager_guard = match state.vault_manager.lock() {
        Ok(guard) => guard,
        Err(_) => return Vec::new(),
    };

    let manager = match manager_guard.as_ref() {
        Some(mgr) => mgr,
        None => return Vec::new(),
    };

    match manager.list_vaults() {
        // Subscribe to all local vaults so account/session realtime updates are not
        // accidentally dropped when a vault's sync_enabled flag is off locally.
        Ok(vaults) => vaults.into_iter().map(|v| v.id).collect(),
        Err(_) => Vec::new(),
    }
}

async fn filter_authorized_vault_ids(
    handle: &tauri::AppHandle,
    local_vault_ids: Vec<String>,
) -> Vec<String> {
    if local_vault_ids.is_empty() {
        return local_vault_ids;
    }

    let access_token = match oauth::get_valid_access_token(handle).await {
        Ok(token) => token,
        Err(_) => return local_vault_ids,
    };

    let client = CloudSyncClient::new(SyncConfig::default());
    let cloud_vaults = match client.list_vaults(&access_token).await {
        Ok(vaults) => vaults,
        Err(_) => return local_vault_ids,
    };

    let allowed: std::collections::HashSet<String> =
        cloud_vaults.into_iter().map(|v| v.vault_id).collect();

    local_vault_ids
        .into_iter()
        .filter(|vault_id| allowed.contains(vault_id))
        .collect()
}

async fn get_authorized_sync_enabled_local_vault_ids(handle: &tauri::AppHandle) -> Vec<String> {
    filter_authorized_vault_ids(handle, get_sync_enabled_local_vault_ids(handle)).await
}

async fn get_authorized_active_vault_ids(handle: &tauri::AppHandle) -> Vec<String> {
    filter_authorized_vault_ids(handle, get_active_vault_ids(handle)).await
}

fn get_session_db(handle: &tauri::AppHandle) -> Option<sessions::SessionDB> {
    if let Some(app_state) = handle.try_state::<AppState>() {
        match app_state.session_db.lock() {
            Ok(guard) => guard.as_ref().cloned(),
            Err(_) => None,
        }
    } else {
        None
    }
}

fn active_profile_context(handle: &tauri::AppHandle) -> Result<String, String> {
    crate::get_active_profile_email(handle)
        .map(|email| email.trim().to_lowercase())
        .filter(|email| !email.is_empty())
        .ok_or_else(|| "No active profile identity is available for sync".to_string())
}

/// Fence the live socket and in-memory outbox immediately after a profile switch.
/// Disk rows remain intact and are reloaded only for the profile that created them.
pub fn mark_identity_context_changed(handle: &tauri::AppHandle) {
    let Some(state) = handle.try_state::<RealtimeState>() else {
        return;
    };

    state.identity_generation.fetch_add(1, Ordering::SeqCst);
    state.identity_changed.notify_waiters();
    state.last_server_seq.store(0, Ordering::SeqCst);
    if let Some(session_db) = get_session_db(handle) {
        if let Err(error) = session_db.set_realtime_last_server_seq(0) {
            warn!(error = %error, "Failed to reset realtime cursor after profile switch");
        }
    }

    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = handle.try_state::<RealtimeState>() {
            *state.outbound_tx.lock().await = None;
            *state.connection_id.write().await = None;
            *state.user_email.write().await = None;
            *state.org_ids.write().await = Vec::new();
            *state.active_vault_ids.write().await = Vec::new();
            state.pending_mutations.lock().await.clear();
            state.set_status(ConnectionStatus::Reconnecting).await;
        }
        load_persisted_mutations(&handle).await;
        let _ = handle.emit("realtime-status-changed", ());
    });
}

// ============================================================================
// Public API for sending mutations
// ============================================================================

/// Send a mutation to the server, or queue it if disconnected
pub async fn send_mutation(handle: &tauri::AppHandle, message: SyncMessage) -> Result<(), String> {
    crate::ensure_admin_workspace_writes_disabled(handle, "realtime mutation")?;
    let session_db = get_session_db(handle);
    let owner_context = active_profile_context(handle)?;

    let state = match handle.try_state::<RealtimeState>() {
        Some(state) => state,
        None => {
            // Calendar/bootstrap flows can emit mutations before realtime state
            // is initialized. Persist to disk so they flush once realtime comes up.
            if let Some(db) = session_db {
                let mut queued_message = message;
                queued_message.fill_client_meta(&ClientMutationMeta {
                    mutation_id: Some(Uuid::new_v4().to_string()),
                    device_id: TelemetryTracker::get_or_create_device_id().ok(),
                    client_ts: Some(chrono::Utc::now().timestamp_millis()),
                    origin_connection_id: None,
                });

                let payload = serde_json::to_string(&queued_message)
                    .map_err(|e| format!("Failed to serialize queued mutation: {}", e))?;
                let now = chrono::Utc::now().timestamp();
                db.enqueue_realtime_mutation(&payload, now, &owner_context)
                    .map_err(|e| {
                        format!("Failed to enqueue mutation without realtime state: {}", e)
                    })?;
                warn!("Realtime state not initialized; queued mutation to disk for later flush");
                return Ok(());
            }

            return Err("Realtime state not initialized".to_string());
        }
    };

    let authenticated_context = state.user_email.read().await.clone();
    let context_matches = authenticated_context.as_deref() == Some(owner_context.as_str());
    let message = enrich_outgoing_mutation(state.inner(), message, context_matches).await;

    // A successful channel write is not a server persistence acknowledgement.
    // Keep the entity dirty until the HTTP sync receives a successful response;
    // that path is what advances cloud_sync_version and repairs rejected or
    // disconnected realtime writes.
    match send_mutation_with_state(&state, message, session_db, owner_context, context_matches)
        .await?
    {
        SendOutcome::Sent | SendOutcome::Queued => Ok(()),
    }
}

async fn enrich_outgoing_mutation(
    state: &RealtimeState,
    message: SyncMessage,
    include_connection_origin: bool,
) -> SyncMessage {
    let now = chrono::Utc::now().timestamp_millis();
    let device_id = TelemetryTracker::get_or_create_device_id().ok();
    let connection_id = if include_connection_origin {
        state.connection_id.read().await.clone()
    } else {
        None
    };

    let meta = ClientMutationMeta {
        mutation_id: Some(Uuid::new_v4().to_string()),
        device_id,
        client_ts: Some(now),
        origin_connection_id: connection_id,
    };

    let mut message = message;
    message.fill_client_meta(&meta);
    message
}

/// Flush pending mutations after reconnection
async fn flush_pending_mutations(handle: &tauri::AppHandle) {
    let state = match handle.try_state::<RealtimeState>() {
        Some(s) => s,
        None => return,
    };

    let session_db = get_session_db(handle);

    flush_pending_mutations_with_state(&state, session_db).await;
}

#[allow(dead_code)]
pub async fn flush_pending_mutations_now(handle: &tauri::AppHandle) -> usize {
    flush_pending_mutations(handle).await;
    if let Some(state) = handle.try_state::<RealtimeState>() {
        state.pending_mutations.lock().await.len()
    } else {
        0
    }
}

async fn send_mutation_with_state(
    state: &RealtimeState,
    message: SyncMessage,
    session_db: Option<sessions::SessionDB>,
    owner_context: String,
    context_matches: bool,
) -> Result<SendOutcome, String> {
    let mutation_type = message.description();

    if !context_matches {
        warn!(
            owner_context = %owner_context,
            mutation = %mutation_type,
            "Realtime identity does not match the active profile; queuing mutation behind identity fence"
        );
        queue_pending_mutation(state, session_db, message, &mutation_type, owner_context).await;
        return Ok(SendOutcome::Queued);
    }

    let tx = state.outbound_tx.lock().await;
    if let Some(ref sender) = *tx {
        match sender.try_send(message.clone()) {
            Ok(()) => {
                info!(mutation = %mutation_type, "Sent mutation over WebSocket");
                Ok(SendOutcome::Sent)
            }
            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                // Avoid blocking command handlers on websocket backpressure.
                warn!(mutation = %mutation_type, "WebSocket outbound channel full, queuing mutation");
                drop(tx); // Release lock before acquiring pending_mutations lock
                queue_pending_mutation(state, session_db, message, &mutation_type, owner_context)
                    .await;
                Ok(SendOutcome::Queued)
            }
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                warn!(mutation = %mutation_type, "WebSocket channel closed, queuing mutation");
                drop(tx); // Release lock before acquiring pending_mutations lock
                queue_pending_mutation(state, session_db, message, &mutation_type, owner_context)
                    .await;
                Ok(SendOutcome::Queued)
            }
        }
    } else {
        // Not connected, queue the mutation for later
        drop(tx); // Release lock before acquiring pending_mutations lock
        queue_pending_mutation(state, session_db, message, &mutation_type, owner_context).await;
        Ok(SendOutcome::Queued) // Return Ok since we queued it successfully
    }
}

async fn flush_pending_mutations_with_state(
    state: &RealtimeState,
    session_db: Option<sessions::SessionDB>,
) {
    let Some(authenticated_context) = state.user_email.read().await.clone() else {
        return;
    };

    // Take only rows owned by the identity authenticated on this socket.
    let mutations: Vec<PendingMutation> = {
        let mut pending = state.pending_mutations.lock().await;
        let all = std::mem::take(&mut *pending);
        let (matching, quarantined): (Vec<_>, Vec<_>) = all
            .into_iter()
            .partition(|item| item.owner_context == authenticated_context);
        *pending = quarantined;
        matching
    };

    if mutations.is_empty() {
        return;
    }

    info!(count = mutations.len(), "Flushing pending mutations");

    // Get the sender
    let tx = state.outbound_tx.lock().await;
    if let Some(ref sender) = *tx {
        let mut iter = mutations.into_iter();
        let mut flushed_ids: Vec<i64> = Vec::new();
        while let Some(pending_mutation) = iter.next() {
            if let Err(e) = sender.send(pending_mutation.message.clone()).await {
                // Re-queue failed mutation and any remaining mutations
                warn!(error = %e, "Failed to flush mutation, re-queuing");
                drop(tx);
                let mut pending = state.pending_mutations.lock().await;
                pending.push(pending_mutation);
                pending.extend(iter);
                return; // Stop flushing if we hit an error
            }
            if let Some(id) = pending_mutation.id {
                flushed_ids.push(id);
            }
            debug!(
                "Flushed queued mutation: {:?}",
                std::mem::discriminant(&pending_mutation.message)
            );
        }
        if let Some(db) = session_db {
            if let Err(e) = db.delete_realtime_mutations(&flushed_ids) {
                warn!(error = %e, count = flushed_ids.len(), "Failed to clear flushed mutations from disk queue");
            }
        }
        info!("Successfully flushed all pending mutations");
    } else {
        // Connection lost during flush, re-queue all
        warn!("Connection lost during flush, re-queuing all mutations");
        drop(tx);
        let mut pending = state.pending_mutations.lock().await;
        pending.extend(mutations);
    }
}

async fn queue_pending_mutation(
    state: &RealtimeState,
    session_db: Option<sessions::SessionDB>,
    message: SyncMessage,
    mutation_type: &str,
    owner_context: String,
) {
    let mut pending = state.pending_mutations.lock().await;

    if pending.len() >= MAX_PENDING_MUTATIONS {
        warn!(queue_size = pending.len(), mutation = %mutation_type, "Mutation queue full, dropping oldest mutations");
        // Remove oldest mutations to make room (keep the newest ones)
        let excess = pending.len() - MAX_PENDING_MUTATIONS + 1;
        pending.drain(0..excess);
    }

    let mut pending_entry = PendingMutation {
        id: None,
        message,
        owner_context,
    };
    if let Some(db) = session_db {
        match serde_json::to_string(&pending_entry.message) {
            Ok(payload) => {
                let now = chrono::Utc::now().timestamp();
                match db.enqueue_realtime_mutation(&payload, now, &pending_entry.owner_context) {
                    Ok(id) => pending_entry.id = Some(id),
                    Err(e) => warn!(error = %e, "Failed to persist realtime mutation"),
                }
            }
            Err(e) => warn!(error = %e, "Failed to serialize realtime mutation for persistence"),
        }
    }

    pending.push(pending_entry);
    warn!(queue_size = pending.len(), mutation = %mutation_type, "WebSocket not connected, mutation queued");
}

async fn load_persisted_mutations(handle: &tauri::AppHandle) {
    let state = match handle.try_state::<RealtimeState>() {
        Some(s) => s,
        None => return,
    };
    let session_db = get_session_db(handle);
    let session_db = match session_db {
        Some(db) => db,
        None => return,
    };
    let owner_context = match active_profile_context(handle) {
        Ok(context) => context,
        Err(error) => {
            warn!(error = %error, "Cannot load persisted mutations without an active profile");
            return;
        }
    };

    let mut rows = match session_db.list_realtime_mutations(&owner_context) {
        Ok(rows) => rows,
        Err(e) => {
            warn!(error = %e, "Failed to load realtime mutation queue from disk");
            return;
        }
    };

    if rows.is_empty() {
        return;
    }

    if rows.len() > MAX_PENDING_MUTATIONS {
        let drop_count = rows.len() - MAX_PENDING_MUTATIONS;
        let dropped_ids: Vec<i64> = rows.iter().take(drop_count).map(|(id, _)| *id).collect();
        rows = rows.into_iter().skip(drop_count).collect();
        if let Err(e) = session_db.delete_realtime_mutations(&dropped_ids) {
            warn!(error = %e, dropped = dropped_ids.len(), "Failed to trim persisted realtime mutation queue");
        } else {
            warn!(
                dropped = dropped_ids.len(),
                kept = rows.len(),
                "Trimmed oversized persisted realtime mutation queue"
            );
        }
    }

    let mut pending = state.pending_mutations.lock().await;
    for (id, payload) in rows {
        if pending.iter().any(|entry| entry.id == Some(id)) {
            continue;
        }
        match serde_json::from_str::<SyncMessage>(&payload) {
            Ok(message) => pending.push(PendingMutation {
                id: Some(id),
                message,
                owner_context: owner_context.clone(),
            }),
            Err(e) => warn!(error = %e, mutation_id = id, "Failed to deserialize queued mutation"),
        }
    }
    info!(count = pending.len(), "Loaded persisted realtime mutations");
}

/// Subscribe to a vault's updates
#[allow(dead_code, unused)]
pub async fn subscribe_to_vault(handle: &tauri::AppHandle, vault_id: &str) -> Result<(), String> {
    send_mutation(
        handle,
        SyncMessage::Subscribe {
            vault_id: vault_id.to_string(),
        },
    )
    .await
}

/// Send a presence update to the server (view-scoped)
async fn send_presence_update(
    handle: &tauri::AppHandle,
    vault_id: &str,
    view_id: &str,
) -> Result<(), String> {
    let state = handle
        .try_state::<RealtimeState>()
        .ok_or("Realtime state not initialized")?;

    let tx = state.outbound_tx.lock().await;
    if let Some(ref sender) = *tx {
        sender
            .send(SyncMessage::PresenceUpdate {
                vault_id: vault_id.to_string(),
                view_id: view_id.to_string(),
            })
            .await
            .map_err(|e| format!("Failed to send presence update: {e}"))?;
    }

    Ok(())
}

// ============================================================================
// Tauri Commands
// ============================================================================

/// Get realtime sync status
#[tauri::command]
pub async fn get_realtime_status(handle: tauri::AppHandle) -> Result<RealtimeStatus, String> {
    let state = handle
        .try_state::<RealtimeState>()
        .ok_or("Realtime state not initialized")?;

    // Read all values first to avoid borrow issues
    let status = state.get_status().await;
    let connection_id = state.connection_id.read().await.clone();
    let user_email = state.user_email.read().await.clone();
    let org_ids = state.org_ids.read().await.clone();
    let active_vault_ids = state.active_vault_ids.read().await.clone();
    let last_error = state.last_error.read().await.clone();
    let last_message_at = state.last_message_at.load(Ordering::Relaxed);
    let enabled = state.enabled.load(Ordering::Relaxed);
    let reconnect_attempts = state.reconnect_attempts.load(Ordering::Relaxed);
    let pending_mutations_count = state.pending_mutations.lock().await.len();

    Ok(RealtimeStatus {
        status,
        connection_id,
        user_email,
        org_ids,
        active_vault_ids,
        last_error,
        last_message_at,
        enabled,
        reconnect_attempts,
        pending_mutations_count,
    })
}

/// Enable or disable realtime sync
#[tauri::command]
pub async fn set_realtime_enabled(handle: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let state = handle
        .try_state::<RealtimeState>()
        .ok_or("Realtime state not initialized")?;

    state.enabled.store(enabled, Ordering::Relaxed);
    info!(enabled = enabled, "Realtime sync enabled changed");

    let _ = handle.emit("realtime-status-changed", ());
    Ok(())
}

/// Update the current view for presence tracking
#[tauri::command]
pub async fn set_presence_view(
    handle: tauri::AppHandle,
    vault_id: String,
    view_id: String,
) -> Result<(), String> {
    if vault_id.is_empty() || view_id.is_empty() {
        return Ok(());
    }

    send_presence_update(&handle, &vault_id, &view_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;
    use tokio::time::{timeout, Duration};

    fn build_account_mutation(id: &str, updated_at: i64) -> SyncMessage {
        SyncMessage::Account(AccountMutation {
            action: MutationAction::Create,
            id: id.to_string(),
            data: Some(AccountData {
                name: "Acme".to_string(),
                slug: String::new(),
                domain: None,
                industry: None,
                stage: None,
                disqualified_reason: None,
                estimated_deal_size: None,
                priority: None,
                people_overrides: None,
                custom_properties: None,
                assignees: Vec::new(),
                vault_id: None,
                created_at: 1,
                updated_at,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        })
    }

    #[test]
    fn test_get_ws_url_conversion() {
        assert_eq!(
            get_ws_url("https://example.com"),
            "wss://example.com/api/realtime/ws"
        );
        assert_eq!(
            get_ws_url("http://localhost:3000"),
            "ws://localhost:3000/api/realtime/ws"
        );
    }

    #[tokio::test]
    async fn test_realtime_state_defaults() {
        let state = RealtimeState::new();
        assert_eq!(state.get_status().await, ConnectionStatus::Disconnected);
        assert!(state.enabled.load(Ordering::Relaxed));
        assert_eq!(state.last_message_at.load(Ordering::Relaxed), 0);
        assert_eq!(state.reconnect_attempts.load(Ordering::Relaxed), 0);
        assert_eq!(state.pending_mutations.lock().await.len(), 0);
    }

    #[test]
    fn test_sync_message_serde_tagging() {
        let msg = SyncMessage::AuthOk {
            email: "a@example.com".to_string(),
        };

        let json = serde_json::to_string(&msg).expect("serialize auth_ok");
        assert!(json.contains("\"type\":\"auth_ok\""));
        assert!(json.contains("\"email\":\"a@example.com\""));

        let roundtrip: SyncMessage = serde_json::from_str(&json).expect("deserialize auth_ok");
        match roundtrip {
            SyncMessage::AuthOk { email } => {
                assert_eq!(email, "a@example.com");
            }
            _ => panic!("unexpected message variant"),
        }
    }

    #[tokio::test]
    async fn test_send_mutation_queues_when_disconnected() {
        let state = RealtimeState::new();
        let message = build_account_mutation("acct-1", 10);

        send_mutation_with_state(&state, message, None, "a@example.com".to_string(), false)
            .await
            .expect("send mutation");

        assert_eq!(state.pending_mutations.lock().await.len(), 1);
    }

    #[tokio::test]
    async fn test_send_mutation_caps_queue() {
        let state = RealtimeState::new();

        for i in 0..120 {
            let message = build_account_mutation(&format!("acct-{i}"), i as i64);
            send_mutation_with_state(&state, message, None, "a@example.com".to_string(), false)
                .await
                .expect("send mutation");
        }

        assert_eq!(state.pending_mutations.lock().await.len(), 100);
    }

    #[tokio::test]
    async fn test_flush_pending_mutations_preserves_order() {
        let state = RealtimeState::new();
        let (tx, mut rx) = mpsc::channel(10);

        *state.outbound_tx.lock().await = Some(tx);
        *state.user_email.write().await = Some("a@example.com".to_string());

        let messages = vec![
            PendingMutation {
                id: None,
                message: build_account_mutation("acct-a", 1),
                owner_context: "a@example.com".to_string(),
            },
            PendingMutation {
                id: None,
                message: build_account_mutation("acct-b", 2),
                owner_context: "a@example.com".to_string(),
            },
            PendingMutation {
                id: None,
                message: build_account_mutation("acct-c", 3),
                owner_context: "a@example.com".to_string(),
            },
        ];

        {
            let mut pending = state.pending_mutations.lock().await;
            pending.extend(messages);
        }

        flush_pending_mutations_with_state(&state, None).await;
        assert_eq!(state.pending_mutations.lock().await.len(), 0);

        for expected in ["acct-a", "acct-b", "acct-c"] {
            let received = timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("receive mutation")
                .expect("mutation present");

            match received {
                SyncMessage::Account(mutation) => {
                    assert_eq!(mutation.id, expected);
                }
                _ => panic!("unexpected message variant"),
            }
        }
    }

    #[tokio::test]
    async fn test_flush_pending_mutations_requeues_on_failure() {
        let state = RealtimeState::new();
        let (tx, rx) = mpsc::channel(1);
        drop(rx);

        *state.outbound_tx.lock().await = Some(tx);
        *state.user_email.write().await = Some("a@example.com".to_string());

        let messages = vec![
            PendingMutation {
                id: None,
                message: build_account_mutation("acct-a", 1),
                owner_context: "a@example.com".to_string(),
            },
            PendingMutation {
                id: None,
                message: build_account_mutation("acct-b", 2),
                owner_context: "a@example.com".to_string(),
            },
        ];

        {
            let mut pending = state.pending_mutations.lock().await;
            pending.extend(messages);
        }

        flush_pending_mutations_with_state(&state, None).await;

        let pending = state.pending_mutations.lock().await;
        assert_eq!(pending.len(), 2);
        match &pending[0].message {
            SyncMessage::Account(mutation) => assert_eq!(mutation.id, "acct-a"),
            _ => panic!("unexpected message variant"),
        }
        match &pending[1].message {
            SyncMessage::Account(mutation) => assert_eq!(mutation.id, "acct-b"),
            _ => panic!("unexpected message variant"),
        }
    }

    #[tokio::test]
    async fn test_flush_quarantines_mutations_owned_by_another_profile() {
        let state = RealtimeState::new();
        let (tx, mut rx) = mpsc::channel(10);
        *state.outbound_tx.lock().await = Some(tx);
        *state.user_email.write().await = Some("active@example.com".to_string());

        {
            let mut pending = state.pending_mutations.lock().await;
            pending.push(PendingMutation {
                id: None,
                message: build_account_mutation("active-account", 1),
                owner_context: "active@example.com".to_string(),
            });
            pending.push(PendingMutation {
                id: None,
                message: build_account_mutation("other-account", 2),
                owner_context: "other@example.com".to_string(),
            });
        }

        flush_pending_mutations_with_state(&state, None).await;

        let sent = timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("receive active profile mutation")
            .expect("mutation present");
        match sent {
            SyncMessage::Account(mutation) => assert_eq!(mutation.id, "active-account"),
            _ => panic!("unexpected message variant"),
        }

        let pending = state.pending_mutations.lock().await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].owner_context, "other@example.com");
        match &pending[0].message {
            SyncMessage::Account(mutation) => assert_eq!(mutation.id, "other-account"),
            _ => panic!("unexpected message variant"),
        }
    }
}
