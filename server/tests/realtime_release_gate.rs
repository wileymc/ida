use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use once_cell::sync::Lazy;
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

use ida_server::db::CloudDB;
use ida_server::realtime::{start_pg_listener, ws_handler, RealtimeHub, RealtimeState};
use ida_sync::{
    AccountData, AccountNoteData, ChunkData, ChunkMutation, Mutation, MutationAction, SyncMessage,
};

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");

    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

static SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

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

async fn subscribe_to_vault_and_wait(
    stream: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    vault_id: &str,
) {
    let subscribe = SyncMessage::Subscribe {
        vault_id: vault_id.to_string(),
    };
    stream
        .send(Message::Text(
            serde_json::to_string(&subscribe)
                .expect("serialize subscribe")
                .into(),
        ))
        .await
        .expect("send subscribe");

    loop {
        match recv_sync_message(stream).await {
            SyncMessage::Subscribed {
                vault_id: subscribed_id,
            } if subscribed_id == vault_id => break,
            _ => continue,
        }
    }
}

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

async fn setup_db_users(emails: &[&str]) -> Arc<CloudDB> {
    let _guard = SETUP_LOCK.lock().await;
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    for email in emails {
        db.upsert_user_on_login(email, "Test User", None, "test")
            .await
            .expect("Failed to upsert user");
    }

    Arc::new(db)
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

async fn wait_for_account_set(db: &CloudDB, email: &str, expected: &HashSet<String>) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let data = match db.get_user_data_since(email, 0).await {
            Ok(d) => d,
            Err(_) => {
                // Deadlock or transient DB error — back off and retry
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            }
        };
        let received: HashSet<String> = data.accounts.into_iter().map(|a| a.id).collect();

        if expected.iter().all(|id| received.contains(id)) {
            return;
        }

        if tokio::time::Instant::now() >= deadline {
            for id in expected {
                assert!(received.contains(id), "Missing account id {id}");
            }
            return;
        }

        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_integration_broadcasts_between_clients() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr, server) = spawn_realtime_server(db.clone()).await;

    let mut client_a = connect_ws(addr, &token).await;
    let mut client_b = connect_ws(addr, &token).await;

    wait_for_auth(&mut client_a).await;
    wait_for_auth(&mut client_b).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client_a, &vault_id).await;
    subscribe_to_vault_and_wait(&mut client_b, &vault_id).await;

    let account_id = format!("acct-{}", Uuid::new_v4());
    let mutation = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&mutation).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            assert_eq!(m.id, account_id);
            break;
        }
    }

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_multi_instance_fanout() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr_a, server_a) = spawn_realtime_server(db.clone()).await;
    let (addr_b, server_b) = spawn_realtime_server(db.clone()).await;

    let mut client_a = connect_ws(addr_a, &token).await;
    let mut client_b = connect_ws(addr_b, &token).await;

    wait_for_auth(&mut client_a).await;
    wait_for_auth(&mut client_b).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client_a, &vault_id).await;
    subscribe_to_vault_and_wait(&mut client_b, &vault_id).await;

    let account_id = format!("acct-{}", Uuid::new_v4());
    let mutation = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&mutation).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            assert_eq!(m.id, account_id);
            break;
        }
    }

    server_a.abort();
    server_b.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_multi_instance_large_account_note_fanout() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr_a, server_a) = spawn_realtime_server(db.clone()).await;
    let (addr_b, server_b) = spawn_realtime_server(db.clone()).await;

    let mut client_a = connect_ws(addr_a, &token).await;
    let mut client_b = connect_ws(addr_b, &token).await;

    wait_for_auth(&mut client_a).await;
    wait_for_auth(&mut client_b).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client_a, &vault_id).await;
    subscribe_to_vault_and_wait(&mut client_b, &vault_id).await;

    let account_id = format!("acct-{}", Uuid::new_v4());
    let create_account = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client_a
        .send(Message::Text(
            serde_json::to_string(&create_account)
                .expect("serialize account create")
                .into(),
        ))
        .await
        .expect("send account create");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            if m.action == MutationAction::Create && m.id == account_id {
                break;
            }
        }
    }

    let note_id = format!("anote-{}", Uuid::new_v4());
    let oversized_content = "x".repeat(30_000);
    let large_note_mutation = SyncMessage::AccountNote(Mutation {
        action: MutationAction::Create,
        id: note_id.clone(),
        data: Some(AccountNoteData {
            account_id: account_id.clone(),
            title: Some("Large note".to_string()),
            content: oversized_content.clone(),
            crdt_state: None,
            created_at: 2,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    client_a
        .send(Message::Text(
            serde_json::to_string(&large_note_mutation)
                .expect("serialize oversized account note")
                .into(),
        ))
        .await
        .expect("send oversized account note mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::AccountNote(m) = msg {
            if m.action == MutationAction::Create && m.id == note_id {
                let data = m.data.expect("account note payload");
                assert_eq!(data.account_id, account_id);
                assert_eq!(data.content.len(), oversized_content.len());
                assert_eq!(data.content, oversized_content);
                break;
            }
        }
    }

    server_a.abort();
    server_b.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_fanout_account_assignees_update_single_instance() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr, server) = spawn_realtime_server(db.clone()).await;

    let mut client_a = connect_ws(addr, &token).await;
    let mut client_b = connect_ws(addr, &token).await;

    wait_for_auth(&mut client_a).await;
    wait_for_auth(&mut client_b).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client_a, &vault_id).await;
    subscribe_to_vault_and_wait(&mut client_b, &vault_id).await;

    let account_id = format!("acct-{}", Uuid::new_v4());
    let create = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&create).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            if m.action == MutationAction::Create && m.id == account_id {
                break;
            }
        }
    }

    let assignees = vec![
        "owner@example.com".to_string(),
        "rep@example.com".to_string(),
    ];
    let update = SyncMessage::Account(Mutation {
        action: MutationAction::Update,
        id: account_id.clone(),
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
            assignees: assignees.clone(),
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&update).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            if m.action == MutationAction::Update && m.id == account_id {
                let data = m.data.expect("Missing account data on update");
                assert_eq!(data.assignees, assignees);
                break;
            }
        }
    }

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_fanout_account_assignees_update_multi_instance() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr_a, server_a) = spawn_realtime_server(db.clone()).await;
    let (addr_b, server_b) = spawn_realtime_server(db.clone()).await;

    let mut client_a = connect_ws(addr_a, &token).await;
    let mut client_b = connect_ws(addr_b, &token).await;

    wait_for_auth(&mut client_a).await;
    wait_for_auth(&mut client_b).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client_a, &vault_id).await;
    subscribe_to_vault_and_wait(&mut client_b, &vault_id).await;

    let account_id = format!("acct-{}", Uuid::new_v4());
    let create = SyncMessage::Account(Mutation {
        action: MutationAction::Create,
        id: account_id.clone(),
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
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&create).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            if m.action == MutationAction::Create && m.id == account_id {
                break;
            }
        }
    }

    let assignees = vec![
        "owner@example.com".to_string(),
        "rep@example.com".to_string(),
    ];
    let update = SyncMessage::Account(Mutation {
        action: MutationAction::Update,
        id: account_id.clone(),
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
            assignees: assignees.clone(),
            vault_id: Some(vault_id.clone()),
            created_at: 1,
            updated_at: 2,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let payload = serde_json::to_string(&update).expect("Failed to serialize mutation");
    client_a
        .send(Message::Text(payload.into()))
        .await
        .expect("Failed to send mutation");

    loop {
        let msg = recv_sync_message(&mut client_b).await;
        if let SyncMessage::Account(m) = msg {
            if m.action == MutationAction::Update && m.id == account_id {
                let data = m.data.expect("Missing account data on update");
                assert_eq!(data.assignees, assignees);
                break;
            }
        }
    }

    server_a.abort();
    server_b.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_load_soak_integrity() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let token = format!("test-token:{}", email);
    let db = setup_db(&email).await;

    let (addr, server) = spawn_realtime_server(db.clone()).await;
    let mut client = connect_ws(addr, &token).await;
    wait_for_auth(&mut client).await;

    let vault_id = ensure_test_vault(&db, &email).await;
    subscribe_to_vault_and_wait(&mut client, &vault_id).await;

    let mut ids = HashSet::new();
    for i in 0..50 {
        let account_id = format!("acct-{}-{i}", Uuid::new_v4());
        ids.insert(account_id.clone());
        let mutation = SyncMessage::Account(Mutation {
            action: MutationAction::Create,
            id: account_id.clone(),
            data: Some(AccountData {
                name: format!("Acme {i}"),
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
                created_at: 1 + i as i64,
                updated_at: 1 + i as i64,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });

        let payload = serde_json::to_string(&mutation).expect("Failed to serialize mutation");
        client
            .send(Message::Text(payload.into()))
            .await
            .expect("Failed to send mutation");
    }

    wait_for_account_set(&db, &email, &ids).await;

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_unauthorized_vault_subscribe_is_rejected() {
    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let attacker_email = format!("attacker-{}@example.com", Uuid::new_v4());
    let owner_token = format!("test-token:{}", owner_email);
    let attacker_token = format!("test-token:{}", attacker_email);
    let vault_id = format!("vault-{}", Uuid::new_v4());

    let db = setup_db_users(&[&owner_email, &attacker_email]).await;
    db.register_vault(
        &vault_id,
        "Private Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register private vault");

    let (addr, server) = spawn_realtime_server(db).await;

    let mut owner = connect_ws(addr, &owner_token).await;
    let mut attacker = connect_ws(addr, &attacker_token).await;
    wait_for_auth(&mut owner).await;
    wait_for_auth(&mut attacker).await;

    let subscribe = SyncMessage::Subscribe {
        vault_id: vault_id.clone(),
    };
    attacker
        .send(Message::Text(
            serde_json::to_string(&subscribe)
                .expect("serialize subscribe")
                .into(),
        ))
        .await
        .expect("send subscribe");

    let maybe_msg = timeout(Duration::from_millis(1200), attacker.next()).await;
    assert!(
        maybe_msg.is_err(),
        "Unauthorized subscribe unexpectedly received a websocket message: {:?}",
        maybe_msg
    );

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn realtime_unauthorized_chunk_mutation_not_broadcast() {
    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let attacker_email = format!("attacker-{}@example.com", Uuid::new_v4());
    let owner_token = format!("test-token:{}", owner_email);
    let attacker_token = format!("test-token:{}", attacker_email);
    let vault_id = format!("vault-{}", Uuid::new_v4());

    let db = setup_db_users(&[&owner_email, &attacker_email]).await;
    db.register_vault(
        &vault_id,
        "Private Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register private vault");

    let (addr, server) = spawn_realtime_server(db).await;

    let mut owner = connect_ws(addr, &owner_token).await;
    let mut attacker = connect_ws(addr, &attacker_token).await;
    wait_for_auth(&mut owner).await;
    wait_for_auth(&mut attacker).await;

    let subscribe = SyncMessage::Subscribe {
        vault_id: vault_id.clone(),
    };
    owner
        .send(Message::Text(
            serde_json::to_string(&subscribe)
                .expect("serialize subscribe")
                .into(),
        ))
        .await
        .expect("send subscribe");

    let subscribed = recv_sync_message(&mut owner).await;
    match subscribed {
        SyncMessage::Subscribed {
            vault_id: subscribed_id,
        } => {
            assert_eq!(subscribed_id, vault_id, "Subscribed to unexpected vault");
        }
        other => panic!("Expected Subscribed confirmation, got {other:?}"),
    }

    // Drain any setup-related messages (e.g. vault metadata update triggers from register_vault)
    while let Ok(Some(_)) = timeout(Duration::from_millis(500), owner.next()).await {
        // discard setup noise
    }

    let chunk_msg = SyncMessage::Chunk(ChunkMutation {
        action: MutationAction::Create,
        vault_id: vault_id.clone(),
        chunk_id: format!("chunk-{}", Uuid::new_v4()),
        data: Some(ChunkData {
            source_id: format!("source-{}", Uuid::new_v4()),
            file_path: "unauthorized.md".to_string(),
            title: "Unauthorized".to_string(),
            heading: "Attempt".to_string(),
            content: "should not broadcast".to_string(),
            chunk_index: 0,
            url: None,
            created_at: 1,
            updated_at: 1,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    attacker
        .send(Message::Text(
            serde_json::to_string(&chunk_msg)
                .expect("serialize chunk mutation")
                .into(),
        ))
        .await
        .expect("send unauthorized chunk mutation");

    let maybe_owner_msg = timeout(Duration::from_millis(1500), owner.next()).await;
    assert!(
        maybe_owner_msg.is_err(),
        "Owner unexpectedly received vault message from unauthorized mutation: {:?}",
        maybe_owner_msg
    );

    server.abort();
}
