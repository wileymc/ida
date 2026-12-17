use serde_json::{json, Value};
use sync::*;
struct Item;
impl Entity for Item {
    fn name(&self) -> &'static str {
        "item"
    }
    fn validate(&self, value: &Value) -> Result<()> {
        if value["quantity"].as_u64().is_none_or(|n| n == 0) {
            Err(Error::Invalid("positive quantity required".into()))
        } else {
            Ok(())
        }
    }
}
fn registry() -> Registry {
    let mut r = Registry::default();
    r.register(Item).unwrap();
    r
}
fn state() -> ClientState {
    ClientState::new("app-a", "alice", "desk-a").unwrap()
}
fn command(id: &str) -> Command {
    Command {
        protocol_version: PROTOCOL_VERSION,
        mutation_id: format!("m-{id}"),
        actor: "alice".into(),
        entity: "item".into(),
        id: id.into(),
        scope: "desk-a".into(),
        action: MutationAction::Create,
        base_revision: 0,
        data: Some(json!({"quantity": 3})),
    }
}
fn event(id: &str, revision: u64) -> Event {
    Event {
        protocol_version: PROTOCOL_VERSION,
        mutation_id: format!("m-{id}"),
        entity: "item".into(),
        id: id.into(),
        scope: "desk-a".into(),
        revision,
        data: Some(json!({"quantity": 3})),
    }
}
fn page(events: Vec<Event>, cursor: u64) -> Changes {
    Changes {
        protocol_version: PROTOCOL_VERSION,
        events,
        cursor,
        has_more: false,
    }
}

#[test]
fn offline_restart_preserves_outbox_and_optimistic_rows_until_acceptance() {
    let r = registry();
    let mut s = state();
    s.enqueue(&r, command("a")).unwrap();
    let mut restored: ClientState =
        serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
    assert_eq!(restored.rows("item")[0]["pending"], true);
    assert_eq!(restored.pending.len(), 1);
    restored.accept(&r, event("a", 12)).unwrap();
    assert!(restored.pending.is_empty());
    assert_eq!(restored.rows("item")[0]["pending"], false);
    assert_eq!(
        restored.cursor, 0,
        "an acknowledgement cannot skip intervening changes"
    );
}
#[test]
fn duplicate_and_out_of_order_events_never_overwrite_newer_rows_or_tombstones() {
    let r = registry();
    let mut s = state();
    s.accept(&r, event("a", 3)).unwrap();
    let mut deleted = event("a", 5);
    deleted.data = None;
    s.accept(&r, deleted.clone()).unwrap();
    s.accept(&r, event("a", 2)).unwrap();
    s.accept(&r, deleted).unwrap();
    assert!(s.rows("item").is_empty());
    assert_eq!(s.records.len(), 1);
}
#[test]
fn page_validation_is_atomic_and_never_advances_past_unapplied_data() {
    let r = registry();
    let mut s = state();
    let mut bad = event("b", 2);
    bad.entity = "account".into();
    assert!(s
        .apply_changes(&r, page(vec![event("a", 1), bad], 2))
        .is_err());
    assert_eq!(s.cursor, 0);
    assert!(s.records.is_empty());
    assert!(s
        .apply_changes(&r, page(vec![event("a", 2), event("b", 1)], 2))
        .is_err());
    assert!(s.apply_changes(&r, page(vec![event("a", 3)], 2)).is_err());
}
#[test]
fn catchup_and_snapshot_converge_with_pending_local_edits() {
    let r = registry();
    let mut s = state();
    s.enqueue(&r, command("local")).unwrap();
    s.apply_changes(&r, page(vec![event("remote", 5)], 5))
        .unwrap();
    assert_eq!(s.rows("item").len(), 2);
    assert_eq!(s.pending.len(), 1);
    s.apply_changes(&r, page(vec![event("local", 6)], 6))
        .unwrap();
    assert!(s.pending.is_empty());
    assert_eq!(s.cursor, 6);
    s.apply_changes(&r, page(vec![event("remote", 5)], 5))
        .unwrap();
    assert_eq!(s.cursor, 6);
}
#[test]
fn namespaces_actors_scopes_and_protocols_are_fenced() {
    let r = registry();
    let mut s = state();
    for (app, actor, scope) in [
        ("other", "alice", "desk-a"),
        ("app-a", "bob", "desk-a"),
        ("app-a", "alice", "desk-b"),
    ] {
        assert!(s.check_identity(app, actor, scope).is_err());
    }
    let mut c = command("a");
    c.actor = "bob".into();
    assert!(s.enqueue(&r, c).is_err());
    let mut e = event("a", 1);
    e.scope = "desk-b".into();
    assert!(s.accept(&r, e).is_err());
    let mut c = command("a");
    c.protocol_version = 2;
    assert!(s.enqueue(&r, c).is_err());
}
#[test]
fn rejected_change_remains_actionable_and_does_not_replace_canonical_row() {
    let r = registry();
    let mut s = state();
    s.accept(&r, event("a", 1)).unwrap();
    let mut c = command("a");
    c.action = MutationAction::Update;
    c.base_revision = 1;
    c.mutation_id = "edit".into();
    c.data = Some(json!({"quantity": 99}));
    s.enqueue(&r, c).unwrap();
    assert_eq!(s.rows("item")[0]["data"]["quantity"], 99);
    s.reject("edit", "conflict".into());
    assert_eq!(s.rows("item")[0]["data"]["quantity"], 3);
    assert_eq!(s.pending.len(), 1);
    s.discard("edit");
    assert!(s.pending.is_empty());
}
#[test]
fn registry_is_explicit_and_pending_record_changes_are_serialized() {
    let mut r = registry();
    assert!(r.register(Item).is_err());
    assert!(r.validate("trade", None).is_err());
    let mut s = state();
    s.enqueue(&r, command("a")).unwrap();
    let mut c = command("a");
    c.mutation_id = "different".into();
    assert!(s.enqueue(&r, c).is_err());
    let mut c = command("b");
    c.data = Some(json!({"quantity":0}));
    assert!(s.enqueue(&r, c).is_err());
    assert_eq!(s.pending.len(), 1);
}
#[test]
fn wrong_receipt_cannot_acknowledge_another_record() {
    let r = registry();
    let mut s = state();
    s.enqueue(&r, command("a")).unwrap();
    let mut e = event("b", 1);
    e.mutation_id = "m-a".into();
    assert!(s.accept(&r, e).is_err());
    assert_eq!(s.pending.len(), 1);
    assert!(s.records.is_empty());
}
