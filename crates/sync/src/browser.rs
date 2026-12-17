//! Rust browser adapter: IndexedDB persistence, HTTP transport, retry and recovery.
//! JavaScript consumers only render snapshots and invoke commands.
use crate::{Changes, ClientState, Command, Event, MutationAction, Registry, PROTOCOL_VERSION};
use futures_channel::oneshot;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::{spawn_local, JsFuture};
use web_sys::{
    IdbDatabase, IdbRequest, IdbTransaction, IdbTransactionMode, Request, RequestCredentials,
    RequestInit, Response,
};

type Result<T> = std::result::Result<T, JsValue>;
fn err(value: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&value.to_string())
}
fn window() -> Result<web_sys::Window> {
    web_sys::window().ok_or_else(|| err("Browser window required"))
}

async fn request_result(request: &IdbRequest) -> Result<JsValue> {
    let (send, receive) = oneshot::channel();
    let send = Rc::new(RefCell::new(Some(send)));
    let sender = send.clone();
    let req = request.clone();
    let success = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
        if let Some(send) = sender.borrow_mut().take() {
            let _ = send.send(req.result());
        }
    });
    let sender = send;
    let req = request.clone();
    let failure = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
        if let Some(send) = sender.borrow_mut().take() {
            let message = req
                .error()
                .ok()
                .flatten()
                .map(|e| e.message())
                .unwrap_or_else(|| "IndexedDB request failed".into());
            let _ = send.send(Err(err(message)));
        }
    });
    request.set_onsuccess(Some(success.as_ref().unchecked_ref()));
    request.set_onerror(Some(failure.as_ref().unchecked_ref()));
    let result = receive.await.map_err(err)?;
    request.set_onsuccess(None);
    request.set_onerror(None);
    result
}

struct Completion {
    receive: oneshot::Receiver<Result<()>>,
    transaction: IdbTransaction,
    _success: Closure<dyn FnMut(web_sys::Event)>,
    _failure: Closure<dyn FnMut(web_sys::Event)>,
}
impl Completion {
    fn watch(transaction: &IdbTransaction) -> Self {
        let (send, receive) = oneshot::channel();
        let send = Rc::new(RefCell::new(Some(send)));
        let sender = send.clone();
        let success = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
            if let Some(send) = sender.borrow_mut().take() {
                let _ = send.send(Ok(()));
            }
        });
        let failure = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
            if let Some(send) = send.borrow_mut().take() {
                let _ = send.send(Err(err(
                    "IndexedDB transaction aborted; change was not saved",
                )));
            }
        });
        transaction.set_oncomplete(Some(success.as_ref().unchecked_ref()));
        transaction.set_onabort(Some(failure.as_ref().unchecked_ref()));
        Self {
            receive,
            transaction: transaction.clone(),
            _success: success,
            _failure: failure,
        }
    }
    async fn wait(self) -> Result<()> {
        let result = self.receive.await.map_err(err)?;
        self.transaction.set_oncomplete(None);
        self.transaction.set_onabort(None);
        result
    }
}

async fn open_database(namespace: &str) -> Result<IdbDatabase> {
    let factory = window()?
        .indexed_db()?
        .ok_or_else(|| err("IndexedDB is unavailable"))?;
    let request = factory.open_with_u32(&format!("foundation:{namespace}"), 1)?;
    let upgrade_request = request.clone();
    let upgrade = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
        if let Ok(value) = upgrade_request.result() {
            let db: IdbDatabase = value.unchecked_into();
            if !db.object_store_names().contains("clients") {
                let _ = db.create_object_store("clients");
            }
        }
    });
    request.set_onupgradeneeded(Some(upgrade.as_ref().unchecked_ref()));
    let value = request_result(request.unchecked_ref()).await?;
    request.set_onupgradeneeded(None);
    Ok(value.unchecked_into())
}

#[derive(Clone, Deserialize, Serialize)]
struct Identity {
    actor: String,
    scope: String,
}

/// A handle owns one authenticated app/scope context. IndexedDB transactions
/// reload the latest persisted state before every transition, so two tabs never
/// overwrite each other's outbox or cursor. Context switches fail closed.
pub struct BrowserClient {
    namespace: String,
    base: String,
    identity: Identity,
    registry: Registry,
    db: IdbDatabase,
    busy: Cell<bool>,
    stopped: Cell<bool>,
    status: RefCell<String>,
}

impl BrowserClient {
    pub async fn open(namespace: &str, base: &str, registry: Registry) -> Result<Rc<Self>> {
        if namespace.is_empty() {
            return Err(err("Application namespace required"));
        }
        let identity_key = format!("foundation:{namespace}:identity");
        let storage = window()?
            .session_storage()?
            .ok_or_else(|| err("Session storage unavailable"))?;
        let identity: Identity = if window()?.navigator().on_line() {
            let (_, body) = http(base, "/api/session", None).await?;
            let identity: Identity = serde_json::from_value(body).map_err(err)?;
            let (_, manifest) = http(base, "/api/sync/manifest", None).await?;
            let names: Vec<String> =
                serde_json::from_value(manifest["entities"].clone()).map_err(err)?;
            if manifest["protocol_version"] != PROTOCOL_VERSION || names != registry.names() {
                return Err(err(
                    "Server protocol or registered entities do not match this application",
                ));
            }
            storage.set_item(
                &identity_key,
                &serde_json::to_string(&identity).map_err(err)?,
            )?;
            identity
        } else {
            // Cached identity permits offline viewing only. Before replay, sync_inner
            // reauthenticates, and every server command also fences actor + scope.
            serde_json::from_str(
                &storage
                    .get_item(&identity_key)?
                    .ok_or_else(|| err("Connect once before working offline"))?,
            )
            .map_err(err)?
        };
        let db = open_database(namespace).await?;
        let client = Rc::new(Self {
            namespace: namespace.into(),
            base: base.into(),
            identity,
            registry,
            db,
            busy: Cell::new(false),
            stopped: Cell::new(false),
            status: RefCell::new("syncing".into()),
        });
        client.update(|_| Ok(())).await?;
        let weak = Rc::downgrade(&client);
        spawn_local(async move {
            loop {
                let Some(client) = weak.upgrade() else {
                    break;
                };
                if client.stopped.get() {
                    break;
                }
                let _ = client.sync().await;
                drop(client);
                gloo_timers::future::TimeoutFuture::new(1500).await;
            }
        });
        Ok(client)
    }

    pub fn stop(&self) {
        self.stopped.set(true);
    }

    async fn update<T>(
        &self,
        change: impl FnOnce(&mut ClientState) -> crate::Result<T>,
    ) -> Result<T> {
        let tx = self
            .db
            .transaction_with_str_and_mode("clients", IdbTransactionMode::Readwrite)?;
        let complete = Completion::watch(&tx);
        let result: Result<T> = async {
            let store = tx.object_store("clients")?;
            let key = JsValue::from_str(
                &serde_json::to_string(&(&self.identity.actor, &self.identity.scope))
                    .map_err(err)?,
            );
            let raw = request_result(&store.get(&key)?).await?;
            let mut state = if let Some(raw) = raw.as_string() {
                serde_json::from_str::<ClientState>(&raw).map_err(err)?
            } else {
                ClientState::new(&self.namespace, &self.identity.actor, &self.identity.scope)
                    .map_err(err)?
            };
            state
                .check_identity(&self.namespace, &self.identity.actor, &self.identity.scope)
                .map_err(err)?;
            let result = change(&mut state).map_err(err)?;
            let write = store.put_with_key(
                &JsValue::from_str(&serde_json::to_string(&state).map_err(err)?),
                &key,
            )?;
            request_result(&write).await?;
            Ok(result)
        }
        .await;
        // Retain callbacks until completion even on malformed state/quota errors.
        if result.is_err() {
            let _ = tx.abort();
        }
        let committed = complete.wait().await;
        let result = result?;
        committed?;
        Ok(result)
    }

    pub async fn view(&self, entity: &str) -> Result<String> {
        self.registry.validate(entity, None).map_err(err)?;
        self.update(|state| Ok(json!({"rows": state.rows(entity), "pending": state.pending,
            "cursor": state.cursor, "status": *self.status.borrow(), "actor": state.actor, "scope": state.scope}).to_string())).await
    }

    pub async fn save(
        &self,
        entity: &str,
        id: &str,
        revision: u64,
        data: Option<Value>,
        create: bool,
    ) -> Result<()> {
        let action = if data.is_none() {
            MutationAction::Delete
        } else if create {
            MutationAction::Create
        } else {
            MutationAction::Update
        };
        let mutation_id = window()?.crypto()?.random_uuid();
        let command = Command {
            protocol_version: PROTOCOL_VERSION,
            mutation_id,
            actor: self.identity.actor.clone(),
            entity: entity.into(),
            id: id.into(),
            scope: self.identity.scope.clone(),
            action,
            base_revision: revision,
            data,
        };
        self.update(|state| state.enqueue(&self.registry, command))
            .await?;
        *self.status.borrow_mut() = "pending".into();
        Ok(())
    }

    pub async fn discard(&self, id: &str) -> Result<()> {
        self.update(|state| {
            state.discard(id);
            Ok(())
        })
        .await
    }

    pub async fn sync(&self) -> Result<()> {
        if self.stopped.get() || self.busy.replace(true) {
            return Ok(());
        }
        let result = self.sync_inner().await;
        self.busy.set(false);
        match &result {
            Ok(()) => {
                let state = self.update(|s| Ok(s.clone())).await?;
                *self.status.borrow_mut() = if state.pending.iter().any(|p| p.error.is_some()) {
                    "attention"
                } else if state.pending.is_empty() {
                    "synced"
                } else {
                    "pending"
                }
                .into();
            }
            Err(error) => {
                *self.status.borrow_mut() =
                    format!("offline: {}", error.as_string().unwrap_or_default())
            }
        }
        result
    }

    async fn sync_inner(&self) -> Result<()> {
        // Validate identity before transmitting anything from a durable outbox.
        let (_, body) = http(&self.base, "/api/session", None).await?;
        let identity: Identity = serde_json::from_value(body).map_err(err)?;
        if identity.actor != self.identity.actor || identity.scope != self.identity.scope {
            self.stopped.set(true);
            return Err(err(
                "Session changed. Reopen the application before syncing.",
            ));
        }
        let pending = self.update(|s| Ok(s.pending.clone())).await?;
        for item in pending.into_iter().filter(|p| p.error.is_none()) {
            let (status, body) = http(
                &self.base,
                "/api/sync/mutations",
                Some(serde_json::to_value(&item.command).map_err(err)?),
            )
            .await?;
            if status == 409 || status == 422 || status == 400 || status == 403 {
                self.update(|s| {
                    s.reject(
                        &item.command.mutation_id,
                        body["error"].as_str().unwrap_or("Change rejected").into(),
                    );
                    Ok(())
                })
                .await?;
            } else if (200..300).contains(&status) {
                let event: Event = serde_json::from_value(body).map_err(err)?;
                self.update(|s| s.accept(&self.registry, event)).await?;
            } else {
                return Err(err(format!("Sync returned HTTP {status}")));
            }
        }
        loop {
            let cursor = self.update(|s| Ok(s.cursor)).await?;
            let path = if cursor == 0 {
                "/api/sync/snapshot".into()
            } else {
                format!("/api/sync/changes?since={cursor}")
            };
            let (_, body) = http(&self.base, &path, None).await?;
            let changes: Changes = serde_json::from_value(body).map_err(err)?;
            let more = changes.has_more;
            self.update(|s| s.apply_changes(&self.registry, changes))
                .await?;
            if !more {
                break;
            }
        }
        Ok(())
    }
}
impl Drop for BrowserClient {
    fn drop(&mut self) {
        self.db.close();
    }
}

async fn http(base: &str, path: &str, body: Option<Value>) -> Result<(u16, Value)> {
    let options = RequestInit::new();
    options.set_credentials(RequestCredentials::SameOrigin);
    options.set_method(if body.is_some() { "POST" } else { "GET" });
    if let Some(body) = body {
        options.set_body(&JsValue::from_str(&body.to_string()));
    }
    let controller = web_sys::AbortController::new()?;
    options.set_signal(Some(&controller.signal()));
    let timeout = gloo_timers::callback::Timeout::new(15_000, move || controller.abort());
    let request = Request::new_with_str_and_init(&format!("{base}{path}"), &options)?;
    request.headers().set("Content-Type", "application/json")?;
    let response: Response = JsFuture::from(window()?.fetch_with_request(&request))
        .await?
        .dyn_into()?;
    let status = response.status();
    let text = JsFuture::from(response.text()?)
        .await?
        .as_string()
        .unwrap_or_default();
    drop(timeout);
    if status == 401 {
        return Err(err("Authentication required"));
    }
    if status >= 500 {
        return Err(err(format!("Server unavailable (HTTP {status})")));
    }
    let body = serde_json::from_str(&text).map_err(err)?;
    Ok((status, body))
}
