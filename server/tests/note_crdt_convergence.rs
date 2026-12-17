use std::net::SocketAddr;
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use once_cell::sync::Lazy;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

use ida_server::db::{CloudAccount, CloudAccountNote, CloudDB, PushUserDataRequest};
use ida_server::note_crdt::{self, NoteCrdtState};
use ida_server::realtime::{start_pg_listener, ws_handler, RealtimeHub, RealtimeState};
use ida_sync::{
    AccountData, AccountNoteData, Mutation, MutationAction, SyncMessage, TalkTrackData,
};

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");

    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

static SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

async fn setup_db(email: &str) -> Arc<CloudDB> {
    let _guard = SETUP_LOCK.lock().await;
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    db.upsert_user_on_login(email, "Test User", None, "test")
        .await
        .expect("Failed to upsert user");

    let org_id = format!("org-{}", Uuid::new_v4());
    db.create_organization(&org_id, "Test Org")
        .await
        .expect("Failed to create org");
    db.add_user_permission(email, &org_id, true, true, true)
        .await
        .expect("Failed to add user permission");

    Arc::new(db)
}

async fn ensure_test_vault(db: &CloudDB, owner_email: &str) -> String {
    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Test Vault",
        None,
        None,
        owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register test vault");
    vault_id
}

async fn spawn_realtime_server(db: Arc<CloudDB>) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let hub = Arc::new(RealtimeHub::new());
    let instance_id = format!("test:{}", Uuid::new_v4());
    let state = RealtimeState {
        db: db.clone(),
        hub: hub.clone(),
        instance_id: instance_id.clone(),
    };
    tokio::spawn(start_pg_listener(hub, db, instance_id));

    let router = axum::Router::new()
        .route("/api/realtime/ws", axum::routing::get(ws_handler))
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("Failed to bind test listener");
    let addr = listener.local_addr().expect("Failed to get local addr");

    let handle = tokio::spawn(async move {
        axum::serve(listener, router).await.expect("Server crashed");
    });

    tokio::time::sleep(Duration::from_millis(100)).await;

    (addr, handle)
}

async fn connect_ws(
    addr: SocketAddr,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let url = format!("ws://{}/api/realtime/ws?token={}", addr, token);
    let (stream, _) = connect_async(url)
        .await
        .expect("Failed to connect websocket");
    stream
}

async fn recv_sync_message(
    stream: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> SyncMessage {
    let msg = timeout(Duration::from_secs(10), stream.next())
        .await
        .expect("Timed out waiting for message")
        .expect("Stream closed")
        .expect("Websocket error");

    match msg {
        Message::Text(text) => serde_json::from_str(&text).expect("Failed to parse SyncMessage"),
        other => panic!("Unexpected websocket message: {other:?}"),
    }
}

async fn wait_for_auth(
    stream: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    loop {
        let msg = recv_sync_message(stream).await;
        if matches!(msg, SyncMessage::AuthOk { .. }) {
            break;
        }
    }
}

fn assert_has_actor(state: &str, field: &str, actor: &str) {
    let parsed: NoteCrdtState = serde_json::from_str(state).expect("valid crdt state json");
    let meta = parsed
        .fields
        .get(field)
        .unwrap_or_else(|| panic!("missing field metadata for {field}"));
    assert_eq!(meta.actor, actor, "unexpected actor for field {field}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn http_push_account_note_concurrent_field_edits_converge() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let db = setup_db(&email).await;
    let vault_id = ensure_test_vault(&db, &email).await;
    let writable_vault_ids: Vec<String> = vec![vault_id.clone()];

    let account_id = format!("acct-{}", Uuid::new_v4());
    let note_id = format!("note-{}", Uuid::new_v4());

    let base_state =
        note_crdt::bump_fields(None, &["account_id", "title", "content"], "device-base", 1)
            .expect("base state");

    db.upsert_user_data(
        &email,
        &PushUserDataRequest {
            device_id: Some("device-base".to_string()),
            accounts: vec![CloudAccount {
                id: account_id.clone(),
                name: "Seed Account".to_string(),
                slug: None,
                domain: None,
                industry: None,
                stage: None,
                disqualified_reason: None,
                estimated_deal_size: None,
                priority: None,
                people_overrides: None,
                custom_properties: None,
                assignees: Vec::new(),
                vault_id: Some(vault_id.clone()),
                created_at: 1,
                updated_at: 1,
            }],
            account_notes: vec![CloudAccountNote {
                id: note_id.clone(),
                account_id: account_id.clone(),
                title: Some("Base title".to_string()),
                content: "Base content".to_string(),
                crdt_state: Some(base_state.clone()),
                created_at: 1,
                updated_at: 1,
            }],
            account_comments: vec![],
            account_tasks: vec![],
            sessions: vec![],
            session_notes: vec![],
            transcriptions: vec![],
            pinned_resources: vec![],
            people: vec![],
            account_people: vec![],
            session_people: vec![],
            deleted_account_ids: vec![],
            deleted_note_ids: vec![],
            deleted_comment_ids: vec![],
            deleted_task_ids: vec![],
            deleted_session_ids: vec![],
            deleted_session_note_ids: vec![],
            deleted_transcription_ids: vec![],
            deleted_pinned_resource_ids: vec![],
            deleted_person_ids: vec![],
            deleted_account_person_ids: vec![],
            deleted_session_person_ids: vec![],
        },
        &writable_vault_ids,
    )
    .await
    .expect("seed note");

    let title_state =
        note_crdt::bump_fields(Some(&base_state), &["title"], "device-a", 2).expect("title state");
    let content_state = note_crdt::bump_fields(Some(&base_state), &["content"], "device-b", 2)
        .expect("content state");

    // Apply content edit first.
    db.upsert_user_data(
        &email,
        &PushUserDataRequest {
            device_id: Some("device-b".to_string()),
            accounts: vec![],
            account_notes: vec![CloudAccountNote {
                id: note_id.clone(),
                account_id: account_id.clone(),
                title: Some("Base title".to_string()),
                content: "Content from B".to_string(),
                crdt_state: Some(content_state),
                created_at: 1,
                updated_at: 2,
            }],
            account_comments: vec![],
            account_tasks: vec![],
            sessions: vec![],
            session_notes: vec![],
            transcriptions: vec![],
            pinned_resources: vec![],
            people: vec![],
            account_people: vec![],
            session_people: vec![],
            deleted_account_ids: vec![],
            deleted_note_ids: vec![],
            deleted_comment_ids: vec![],
            deleted_task_ids: vec![],
            deleted_session_ids: vec![],
            deleted_session_note_ids: vec![],
            deleted_transcription_ids: vec![],
            deleted_pinned_resource_ids: vec![],
            deleted_person_ids: vec![],
            deleted_account_person_ids: vec![],
            deleted_session_person_ids: vec![],
        },
        &writable_vault_ids,
    )
    .await
    .expect("apply content edit");

    // Apply title edit second.
    db.upsert_user_data(
        &email,
        &PushUserDataRequest {
            device_id: Some("device-a".to_string()),
            accounts: vec![],
            account_notes: vec![CloudAccountNote {
                id: note_id.clone(),
                account_id: account_id.clone(),
                title: Some("Title from A".to_string()),
                content: "Base content".to_string(),
                crdt_state: Some(title_state),
                created_at: 1,
                updated_at: 2,
            }],
            account_comments: vec![],
            account_tasks: vec![],
            sessions: vec![],
            session_notes: vec![],
            transcriptions: vec![],
            pinned_resources: vec![],
            people: vec![],
            account_people: vec![],
            session_people: vec![],
            deleted_account_ids: vec![],
            deleted_note_ids: vec![],
            deleted_comment_ids: vec![],
            deleted_task_ids: vec![],
            deleted_session_ids: vec![],
            deleted_session_note_ids: vec![],
            deleted_transcription_ids: vec![],
            deleted_pinned_resource_ids: vec![],
            deleted_person_ids: vec![],
            deleted_account_person_ids: vec![],
            deleted_session_person_ids: vec![],
        },
        &writable_vault_ids,
    )
    .await
    .expect("apply title edit");

    let merged = db
        .get_account_note_by_id(&email, &note_id)
        .await
        .expect("fetch merged note")
        .expect("note must exist");

    assert_eq!(merged.title.as_deref(), Some("Title from A"));
    assert_eq!(merged.content, "Content from B");

    let state = merged.crdt_state.expect("merged state present");
    assert_has_actor(&state, "title", "device-a");
    assert_has_actor(&state, "content", "device-b");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_talk_track_concurrent_field_edits_converge() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let vault_id = ensure_test_vault(&db, &email).await;

    let (addr, server) = spawn_realtime_server(db.clone()).await;
    let mut client = connect_ws(addr, &token).await;
    wait_for_auth(&mut client).await;

    let talk_track_id = format!("tt-{}", Uuid::new_v4());
    let base_state = note_crdt::bump_fields(
        None,
        &["title", "content", "icon", "sort_order", "vault_id"],
        "device-base",
        1,
    )
    .expect("base state");

    let create_mutation = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Create,
        id: talk_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Base title".to_string(),
            content: "Base content".to_string(),
            icon: None,
            sort_order: 0,
            vault_id: Some(vault_id.clone()),
            crdt_state: Some(base_state.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: Some("device-base".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client
        .send(Message::Text(
            serde_json::to_string(&create_mutation)
                .expect("serialize create")
                .into(),
        ))
        .await
        .expect("send create mutation");

    let title_state =
        note_crdt::bump_fields(Some(&base_state), &["title"], "device-a", 2).expect("title state");
    let content_state = note_crdt::bump_fields(Some(&base_state), &["content"], "device-b", 2)
        .expect("content state");

    let content_update = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Update,
        id: talk_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Base title".to_string(),
            content: "Content from B".to_string(),
            icon: None,
            sort_order: 0,
            vault_id: Some(vault_id.clone()),
            crdt_state: Some(content_state),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: Some("device-b".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let title_update = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Update,
        id: talk_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Title from A".to_string(),
            content: "Base content".to_string(),
            icon: None,
            sort_order: 0,
            vault_id: Some(vault_id.clone()),
            crdt_state: Some(title_state),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: Some("device-a".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    // Apply content then title in reverse order to ensure convergence.
    client
        .send(Message::Text(
            serde_json::to_string(&content_update)
                .expect("serialize content update")
                .into(),
        ))
        .await
        .expect("send content update");

    client
        .send(Message::Text(
            serde_json::to_string(&title_update)
                .expect("serialize title update")
                .into(),
        ))
        .await
        .expect("send title update");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut final_row: Option<(String, String, Option<String>)> = None;

    while tokio::time::Instant::now() < deadline {
        final_row = sqlx::query_as::<_, (String, String, Option<Value>)>(
            "SELECT title, content, crdt_state
             FROM vault_talk_tracks
             WHERE owner_email = $1 AND id = $2 AND deleted = false
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(&email)
        .bind(&talk_track_id)
        .fetch_optional(db.get_pool())
        .await
        .expect("query talk track")
        .map(|(title, content, state)| (title, content, state.map(|raw| raw.to_string())));

        if let Some((title, content, _)) = &final_row {
            if title == "Title from A" && content == "Content from B" {
                break;
            }
        }

        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    let (title, content, state) = final_row.expect("talk track row must exist");
    assert_eq!(title, "Title from A");
    assert_eq!(content, "Content from B");

    let state_json = state.expect("state must exist");
    assert_has_actor(&state_json, "title", "device-a");
    assert_has_actor(&state_json, "content", "device-b");

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_account_note_concurrent_field_edits_converge() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let vault_id = ensure_test_vault(&db, &email).await;

    let (addr, server) = spawn_realtime_server(db.clone()).await;
    let mut client = connect_ws(addr, &token).await;
    wait_for_auth(&mut client).await;

    let note_id = format!("note-{}", Uuid::new_v4());
    let account_id = format!("acct-{}", Uuid::new_v4());

    // Seed the owning account so account_note upserts can derive vault_id.
    let account_create = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
        data: Some(AccountData {
            name: "Seed Account".to_string(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: Some("device-base".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client
        .send(Message::Text(
            serde_json::to_string(&account_create)
                .expect("serialize account create")
                .into(),
        ))
        .await
        .expect("send account create mutation");

    let base_state =
        note_crdt::bump_fields(None, &["account_id", "title", "content"], "device-base", 1)
            .expect("base state");

    let create_mutation = SyncMessage::AccountNote(Mutation {
        action: MutationAction::Create,
        id: note_id.clone(),
        data: Some(AccountNoteData {
            account_id: account_id.clone(),
            title: Some("Base title".to_string()),
            content: "Base content".to_string(),
            crdt_state: Some(base_state.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: Some("device-base".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client
        .send(Message::Text(
            serde_json::to_string(&create_mutation)
                .expect("serialize create")
                .into(),
        ))
        .await
        .expect("send create mutation");

    let title_state =
        note_crdt::bump_fields(Some(&base_state), &["title"], "device-a", 2).expect("title state");
    let content_state = note_crdt::bump_fields(Some(&base_state), &["content"], "device-b", 2)
        .expect("content state");

    let content_update = SyncMessage::AccountNote(Mutation {
        action: MutationAction::Update,
        id: note_id.clone(),
        data: Some(AccountNoteData {
            account_id: account_id.clone(),
            title: Some("Base title".to_string()),
            content: "Content from B".to_string(),
            crdt_state: Some(content_state),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: Some("device-b".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let title_update = SyncMessage::AccountNote(Mutation {
        action: MutationAction::Update,
        id: note_id.clone(),
        data: Some(AccountNoteData {
            account_id,
            title: Some("Title from A".to_string()),
            content: "Base content".to_string(),
            crdt_state: Some(title_state),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: Some("device-a".to_string()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client
        .send(Message::Text(
            serde_json::to_string(&content_update)
                .expect("serialize content update")
                .into(),
        ))
        .await
        .expect("send content update");

    client
        .send(Message::Text(
            serde_json::to_string(&title_update)
                .expect("serialize title update")
                .into(),
        ))
        .await
        .expect("send title update");

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut final_row: Option<(Option<String>, String, Option<String>)> = None;

    while tokio::time::Instant::now() < deadline {
        final_row = sqlx::query_as::<_, (Option<String>, String, Option<Value>)>(
            "SELECT title, content, crdt_state
             FROM vault_account_notes
             WHERE owner_email = $1 AND id = $2 AND deleted = false
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(&email)
        .bind(&note_id)
        .fetch_optional(db.get_pool())
        .await
        .expect("query account note")
        .map(|(title, content, state)| (title, content, state.map(|raw| raw.to_string())));

        if let Some((title, content, _)) = &final_row {
            if title.as_deref() == Some("Title from A") && content == "Content from B" {
                break;
            }
        }

        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    let (title, content, state) = final_row.expect("account note row must exist");
    assert_eq!(title.as_deref(), Some("Title from A"));
    assert_eq!(content, "Content from B");

    let state_json = state.expect("state must exist");
    assert_has_actor(&state_json, "title", "device-a");
    assert_has_actor(&state_json, "content", "device-b");

    server.abort();
}
