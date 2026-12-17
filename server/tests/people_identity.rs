use ida_server::{
    db::CloudDB,
    people::{IdentityChange, IdentityQuery, PersonIdentity},
};
use std::collections::HashMap;
use uuid::Uuid;

async fn setup() -> (CloudDB, String, String, String, String) {
    // Never use DATABASE_URL: only an explicitly chosen disposable database.
    let url =
        std::env::var("IDA_TEST_DATABASE_URL").expect("Select a disposable PostgreSQL database");
    let db = CloudDB::new(&url).await.unwrap();
    let vault = Uuid::new_v4().to_string();
    let actor = format!("{vault}@example.test");
    db.upsert_user_on_login(&actor, "Identity Test", None, "test")
        .await
        .unwrap();
    db.register_vault(
        &vault,
        "Identity Test",
        None,
        None,
        &actor,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let target = Uuid::new_v4().to_string();
    let source = Uuid::new_v4().to_string();
    db.upsert_person(
        &target,
        &vault,
        "drodriguez@customer.test",
        Some("Drodriguez"),
        Some("Security"),
        false,
        None,
        1,
        1,
    )
    .await
    .unwrap();
    db.upsert_person(
        &source,
        &vault,
        "daniel.rodriguez@customer.test",
        Some("Daniel Rodriguez"),
        Some("VP Security"),
        false,
        None,
        1,
        1,
    )
    .await
    .unwrap();
    (db, vault, actor, target, source)
}
async fn change(
    db: &CloudDB,
    vault: &str,
    target: &str,
    source: Option<&str>,
    action: &str,
    email: Option<&str>,
) -> IdentityChange {
    let detail = db
        .inspect_person_identity(&IdentityQuery {
            vault_id: vault.into(),
            person_id: target.into(),
            source_person_id: source.map(Into::into),
        })
        .await
        .unwrap();
    IdentityChange {
        vault_id: vault.into(),
        person_id: target.into(),
        source_person_id: source.map(Into::into),
        action: action.into(),
        email: email.map(Into::into),
        previous_email: None,
        name: None,
        title: None,
        expected_revision: detail.revision,
        resolutions: HashMap::new(),
    }
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn addresses_are_unique_retire_without_losing_history_and_reject_stale_changes() {
    let (db, vault, actor, target, source) = setup().await;
    let add = change(
        &db,
        &vault,
        &target,
        None,
        "add_email",
        Some("  D.RODRIGUEZ@CUSTOMER.TEST "),
    )
    .await;
    let snapshot = db.change_person_identity(&add, &actor).await.unwrap();
    assert_eq!(snapshot.people.len(), 1);
    assert!(
        db.change_person_identity(&add, &actor).await.is_err(),
        "stale revision rejected"
    );
    assert_eq!(
        db.get_person_id_by_email(&vault, "D.RODRIGUEZ@CUSTOMER.TEST")
            .await
            .unwrap(),
        Some(target.clone())
    );
    let collision = change(
        &db,
        &vault,
        &source,
        None,
        "add_email",
        Some("d.rodriguez@customer.test"),
    )
    .await;
    assert!(db.change_person_identity(&collision, &actor).await.is_err());
    let primary = change(
        &db,
        &vault,
        &target,
        None,
        "set_primary",
        Some("d.rodriguez@customer.test"),
    )
    .await;
    db.change_person_identity(&primary, &actor).await.unwrap();
    let retire = change(
        &db,
        &vault,
        &target,
        None,
        "retire_email",
        Some("drodriguez@customer.test"),
    )
    .await;
    let result = db.change_person_identity(&retire, &actor).await.unwrap();
    let identity: PersonIdentity =
        serde_json::from_str(result.people[0].person_identity.as_ref().unwrap()).unwrap();
    assert_eq!(identity.avatar_seed, "drodriguez@customer.test");
    assert!(
        identity
            .emails
            .iter()
            .find(|e| e.email == "drodriguez@customer.test")
            .unwrap()
            .retired
    );
    assert_eq!(
        db.upsert_person(
            "calendar-new-id",
            &vault,
            "drodriguez@customer.test",
            None,
            None,
            false,
            None,
            2,
            2
        )
        .await
        .unwrap(),
        target
    );
    let retire_primary = change(
        &db,
        &vault,
        &target,
        None,
        "retire_email",
        Some("d.rodriguez@customer.test"),
    )
    .await;
    assert!(db
        .change_person_identity(&retire_primary, &actor)
        .await
        .is_err());
    let wrong_vault = IdentityQuery {
        vault_id: "another-vault".into(),
        person_id: target,
        source_person_id: None,
    };
    assert!(db.inspect_person_identity(&wrong_vault).await.is_err());
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn merge_preserves_links_requires_choices_and_old_clients_cannot_resurrect_duplicate() {
    let (db, vault, actor, target, source) = setup().await;
    let a = Uuid::new_v4().to_string();
    let b = Uuid::new_v4().to_string();
    let s = Uuid::new_v4().to_string();
    let t = Uuid::new_v4().to_string();
    for id in [&a, &b] {
        sqlx::query("INSERT INTO vault_accounts (id, vault_id, owner_email, name, created_at, updated_at) VALUES ($1,$2,$3,'Test',1,1)").bind(id).bind(&vault).bind(&actor).execute(db.get_pool()).await.unwrap();
    }
    for id in [&s, &t] {
        sqlx::query("INSERT INTO vault_sessions (id, vault_id, owner_email, title, created_at, updated_at) VALUES ($1,$2,$3,'Test',1,1)").bind(id).bind(&vault).bind(&actor).execute(db.get_pool()).await.unwrap();
    }
    let account_target = db
        .upsert_account_person(
            &Uuid::new_v4().to_string(),
            &vault,
            &a,
            &target,
            Some("Champion"),
            1,
            1,
        )
        .await
        .unwrap();
    let account_source = db
        .upsert_account_person(
            &Uuid::new_v4().to_string(),
            &vault,
            &a,
            &source,
            Some("Decision maker"),
            1,
            1,
        )
        .await
        .unwrap();
    let moved_account = db
        .upsert_account_person(&Uuid::new_v4().to_string(), &vault, &b, &source, None, 1, 1)
        .await
        .unwrap();
    let session_target = db
        .upsert_session_person(
            &Uuid::new_v4().to_string(),
            &vault,
            &s,
            &target,
            None,
            false,
            false,
            None,
            1,
            1,
        )
        .await
        .unwrap();
    let session_source = db
        .upsert_session_person(
            &Uuid::new_v4().to_string(),
            &vault,
            &s,
            &source,
            Some("accepted"),
            false,
            false,
            Some("event"),
            1,
            1,
        )
        .await
        .unwrap();
    let moved_session = db
        .upsert_session_person(
            &Uuid::new_v4().to_string(),
            &vault,
            &t,
            &source,
            Some("tentative"),
            false,
            false,
            None,
            1,
            1,
        )
        .await
        .unwrap();
    let mut request = change(&db, &vault, &target, Some(&source), "merge", None).await;
    assert!(db.change_person_identity(&request, &actor).await.is_err());
    assert!(
        db.person_identity_record(&vault, &source)
            .await
            .unwrap()
            .is_some(),
        "failed merge is atomic"
    );
    request.resolutions = HashMap::from([
        ("name".into(), "source".into()),
        ("title".into(), "source".into()),
        (format!("role:{a}"), "target".into()),
    ]);
    let result = db.change_person_identity(&request, &actor).await.unwrap();
    assert_eq!(result.deleted_person_ids, vec![source.clone()]);
    assert_eq!(
        result.deleted_account_person_ids,
        vec![account_source.clone()]
    );
    assert_eq!(
        result.deleted_session_person_ids,
        vec![session_source.clone()]
    );
    assert_eq!(result.account_people.len(), 2);
    assert_eq!(result.session_people.len(), 2);
    assert!(result.account_people.iter().all(|p| p.person_id == target));
    assert!(result.session_people.iter().all(|p| p.person_id == target));
    assert!(result.account_people.iter().any(|p| p.id == moved_account));
    assert!(result.session_people.iter().any(|p| p.id == moved_session));
    assert_eq!(result.people[0].name.as_deref(), Some("Daniel Rodriguez"));
    assert_eq!(result.people[0].canonical_email, "drodriguez@customer.test");
    assert_eq!(
        db.upsert_person(
            &source,
            &vault,
            "daniel.rodriguez@customer.test",
            Some("STALE NAME"),
            Some("STALE TITLE"),
            false,
            None,
            1,
            2000000000
        )
        .await
        .unwrap(),
        target
    );
    assert_eq!(
        db.upsert_account_person(
            &account_source,
            &vault,
            &a,
            &source,
            Some("STALE ROLE"),
            1,
            2000000000
        )
        .await
        .unwrap(),
        account_target
    );
    assert_eq!(
        db.upsert_session_person(
            &session_source,
            &vault,
            &s,
            &source,
            Some("declined"),
            false,
            false,
            None,
            1,
            2000000000
        )
        .await
        .unwrap(),
        session_target
    );
    assert_eq!(
        db.person_identity_record(&vault, &target)
            .await
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some("Daniel Rodriguez")
    );
    assert_eq!(
        db.get_account_person_by_id(&account_target)
            .await
            .unwrap()
            .unwrap()
            .4
            .as_deref(),
        Some("Champion")
    );
    assert_eq!(
        db.get_session_person_by_id(&session_target)
            .await
            .unwrap()
            .unwrap()
            .4
            .as_deref(),
        Some("accepted")
    );
    assert!(db
        .person_identity_record(&vault, &source)
        .await
        .unwrap()
        .is_none());
    let primary = change(
        &db,
        &vault,
        &target,
        None,
        "set_primary",
        Some("daniel.rodriguez@customer.test"),
    )
    .await;
    db.change_person_identity(&primary, &actor).await.unwrap();
    let full = db
        .get_full_sync_for_vault(&vault, &actor, true)
        .await
        .unwrap();
    assert_eq!(full.people.len(), 1);
    assert!(full.people[0]
        .person_identity
        .as_ref()
        .unwrap()
        .contains(&source));
    let delta = db.get_user_data_since(&actor, 0).await.unwrap();
    assert!(delta.deleted_person_ids.contains(&source));
    let audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM vault_person_merge_audit WHERE vault_id=$1 AND source_id=$2",
    )
    .bind(&vault)
    .bind(&source)
    .fetch_one(db.get_pool())
    .await
    .unwrap();
    assert_eq!(audit, 1);
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn concurrent_address_claims_have_exactly_one_winner() {
    let (db, vault, actor, target, source) = setup().await;
    let one = change(
        &db,
        &vault,
        &target,
        None,
        "add_email",
        Some("same@customer.test"),
    )
    .await;
    let two = change(
        &db,
        &vault,
        &source,
        None,
        "add_email",
        Some("same@customer.test"),
    )
    .await;
    let (a, b) = tokio::join!(
        db.change_person_identity(&one, &actor),
        db.change_person_identity(&two, &actor)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn source_tombstone_syncs_even_when_all_its_links_move_to_survivor() {
    let (db, vault, actor, target, source) = setup().await;
    let account = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO vault_accounts (id,vault_id,owner_email,name,created_at,updated_at) VALUES ($1,$2,$3,'Only source account',1,1)")
        .bind(&account).bind(&vault).bind(&actor).execute(db.get_pool()).await.unwrap();
    db.upsert_account_person(
        &Uuid::new_v4().to_string(),
        &vault,
        &account,
        &source,
        None,
        1,
        1,
    )
    .await
    .unwrap();
    let mut request = change(&db, &vault, &target, Some(&source), "merge", None).await;
    request.resolutions = HashMap::from([
        ("name".into(), "source".into()),
        ("title".into(), "source".into()),
    ]);
    db.change_person_identity(&request, &actor).await.unwrap();
    let delta = db.get_user_data_since(&actor, 0).await.unwrap();
    assert!(delta.deleted_person_ids.contains(&source));
    assert!(delta.people.iter().any(|p| p.id == target));
    assert_eq!(delta.account_people[0].person_id, target);
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn editing_primary_and_alias_preserves_history_and_rejects_collisions() {
    let (db, vault, actor, target, source) = setup().await;
    let mut edit = change(
        &db,
        &vault,
        &target,
        None,
        "edit_email",
        Some("  GABBY@CUSTOMER.TEST "),
    )
    .await;
    edit.previous_email = Some("drodriguez@customer.test".into());
    let result = db.change_person_identity(&edit, &actor).await.unwrap();
    assert_eq!(result.people[0].canonical_email, "gabby@customer.test");
    let identity: PersonIdentity =
        serde_json::from_str(result.people[0].person_identity.as_ref().unwrap()).unwrap();
    assert_eq!(identity.avatar_seed, "drodriguez@customer.test");
    assert!(identity
        .emails
        .iter()
        .any(|e| e.email == "drodriguez@customer.test" && e.retired));
    assert_eq!(
        db.get_person_id_by_email(&vault, "drodriguez@customer.test")
            .await
            .unwrap(),
        Some(target.clone())
    );
    assert!(db.change_person_identity(&edit, &actor).await.is_err());

    for (previous, replacement) in [
        ("gabby@customer.test", "daniel.rodriguez@customer.test"),
        ("gabby@customer.test", "drodriguez@customer.test"),
        ("missing@customer.test", "new@customer.test"),
        ("gabby@customer.test", "invalid"),
        ("gabby@customer.test", "gabby@customer.test"),
    ] {
        let mut edit = change(&db, &vault, &target, None, "edit_email", Some(replacement)).await;
        edit.previous_email = Some(previous.into());
        assert!(db.change_person_identity(&edit, &actor).await.is_err());
        assert_eq!(
            db.person_identity_record(&vault, &target)
                .await
                .unwrap()
                .unwrap()
                .canonical_email,
            "gabby@customer.test"
        );
    }
    let add = change(
        &db,
        &vault,
        &target,
        None,
        "add_email",
        Some("alias@customer.test"),
    )
    .await;
    db.change_person_identity(&add, &actor).await.unwrap();
    let mut edit = change(
        &db,
        &vault,
        &target,
        None,
        "edit_email",
        Some("new-alias@customer.test"),
    )
    .await;
    edit.previous_email = Some("alias@customer.test".into());
    let result = db.change_person_identity(&edit, &actor).await.unwrap();
    assert_eq!(result.people[0].canonical_email, "gabby@customer.test");
    assert_eq!(
        db.get_person_id_by_email(&vault, "new-alias@customer.test")
            .await
            .unwrap(),
        Some(target.clone())
    );
    let collision = change(
        &db,
        &vault,
        &source,
        None,
        "add_email",
        Some("alias@customer.test"),
    )
    .await;
    assert!(db.change_person_identity(&collision, &actor).await.is_err());
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn profile_edits_preserve_identity_and_links_and_check_revision() {
    let (db, vault, actor, target, _) = setup().await;
    let account = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO vault_accounts (id, vault_id, owner_email, name, created_at, updated_at) VALUES ($1,$2,$3,'Test',1,1)")
        .bind(&account).bind(&vault).bind(&actor).execute(db.get_pool()).await.unwrap();
    db.upsert_account_person(
        &Uuid::new_v4().to_string(),
        &vault,
        &account,
        &target,
        Some("Champion"),
        1,
        1,
    )
    .await
    .unwrap();
    let mut edit = change(&db, &vault, &target, None, "update_profile", None).await;
    edit.name = Some("  Gabby Yates  ".into());
    edit.title = Some("VP Operations".into());
    let result = db.change_person_identity(&edit, &actor).await.unwrap();
    assert_eq!(result.people[0].name.as_deref(), Some("Gabby Yates"));
    assert_eq!(result.people[0].title.as_deref(), Some("VP Operations"));
    assert_eq!(result.people[0].canonical_email, "drodriguez@customer.test");
    assert_eq!(
        result.account_people[0].override_role.as_deref(),
        Some("Champion")
    );
    assert!(db.change_person_identity(&edit, &actor).await.is_err());
    let mut clear = change(&db, &vault, &target, None, "update_profile", None).await;
    clear.title = Some("  ".into());
    let result = db.change_person_identity(&clear, &actor).await.unwrap();
    assert_eq!(result.people[0].title, None);
    assert_eq!(result.people[0].name.as_deref(), Some("Gabby Yates"));
    let mut invalid = change(&db, &vault, &target, None, "update_profile", None).await;
    invalid.name = Some("x".repeat(501));
    assert!(db.change_person_identity(&invalid, &actor).await.is_err());
    db.get_pool().close().await;
}
