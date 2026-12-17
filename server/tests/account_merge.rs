//! Requires an explicitly selected disposable PostgreSQL database.
use ida_server::{
    account_merge::{confirm, ConfirmMerge},
    db::CloudDB,
};
use serde_json::{json, Value};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL"]
async fn confirmed_secondary_domain_merge_preserves_history_and_survives_replay() {
    let db = CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let pool = db.get_pool();
    let vault = Uuid::new_v4().to_string();
    let other = Uuid::new_v4().to_string();
    let owner = format!("{vault}@example.test");
    db.upsert_user_on_login(&owner, "Owner", None, "test")
        .await
        .unwrap();
    for v in [&vault, &other] {
        db.register_vault(
            v,
            "Energy workspace",
            None,
            None,
            &owner,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    }
    let target = format!("{vault}-osp");
    let source = format!("{vault}-onsite");
    let save = |id, name, slug, domain, created, updated| {
        db.upsert_account(
            &owner,
            id,
            name,
            Some(slug),
            Some(&vault),
            Some(domain),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            created,
            updated,
        )
    };
    save(
        &target,
        "Example Energy",
        "example-energy",
        "energy.example.org",
        250,
        250,
    )
    .await
    .unwrap();
    save(
        &source,
        "Example Partners",
        "example-partners",
        "partners.example.org",
        200,
        200,
    )
    .await
    .unwrap();
    sqlx::query("UPDATE vault_accounts SET industry='Energy', priority='High', assignees=$2, custom_properties=$3 WHERE id=$1")
        .bind(&source).bind(json!(["rep@ida.test"]).to_string())
        .bind(json!({"Region":"West"}).to_string()).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO vault_account_comments(id,vault_id,account_id,owner_email,content,created_at,updated_at)
        VALUES ($1,$2,$1,$3,'Keep this comment',201,201)").bind(&source).bind(&vault).bind(&owner).execute(pool).await.unwrap();
    for insert in [
        "INSERT INTO vault_account_notes (id,vault_id,account_id,owner_email,content,created_at,updated_at)
         VALUES ($1,$2,$1,$3,'Original note',201,201)",
        "INSERT INTO vault_account_tasks (id,vault_id,account_id,owner_email,title,created_at,updated_at)
         VALUES ($1,$2,$1,$3,'Follow up',201,201)",
        "INSERT INTO vault_sessions (id,vault_id,account_id,owner_email,created_at,updated_at)
         VALUES ($1,$2,$1,$3,201,201)",
    ] {
        sqlx::query(insert).bind(&source).bind(&vault).bind(&owner).execute(pool).await.unwrap();
    }
    sqlx::query(
        "INSERT INTO vault_people(id,vault_id,canonical_email,created_at,updated_at)
        VALUES ('person',$1,'sponsor@example.test',200,200)",
    )
    .bind(&vault)
    .execute(pool)
    .await
    .unwrap();
    for (id, role) in [(&target, None), (&source, Some("Sponsor"))] {
        sqlx::query("INSERT INTO vault_account_people(id,vault_id,account_id,person_id,override_role,created_at,updated_at)
            VALUES ($1,$2,$1,'person',$3,200,200)").bind(id).bind(&vault).bind(role).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO account_shares VALUES ($1,$2,'shared@example.test',$3,200)")
            .bind(id)
            .bind(&vault)
            .bind(&owner)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO account_email_archive VALUES ($1,$2,$3,'message','thread',101,101,$4)",
        )
        .bind(&vault)
        .bind(id)
        .bind(&owner)
        .bind(if id == &source {
            json!({"body_text":"text"})
        } else {
            json!({"subject":"Hi"})
        })
        .execute(pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO vault_accounts(id,vault_id,owner_email,name,domain,created_at,updated_at)
        VALUES ($1,$2,$3,'Another workspace','partners.example.org',1,1)",
    )
    .bind(&other)
    .bind(&other)
    .bind(&owner)
    .execute(pool)
    .await
    .unwrap();
    save(
        &target,
        "Example Energy",
        "example-energy",
        "energy.example.org, HTTPS://WWW.Partners.example.org/about",
        250,
        300,
    )
    .await
    .unwrap();
    // Both accounts stay active even when the overlapping domain is already saved.
    assert!(db
        .get_account_by_id(&owner, &source)
        .await
        .unwrap()
        .is_some());
    let matches = ida_server::account_merge::matches(
        pool,
        &vault,
        &owner,
        &target,
        "energy.example.org, HTTPS://WWW.Partners.example.org/about",
    )
    .await
    .unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].id, source);
    assert_eq!(matches[0].domains, ["partners.example.org"]);
    let preview = matches[0].preview.as_ref().unwrap();
    assert_eq!(
        (
            preview.people,
            preview.notes,
            preview.comments,
            preview.tasks,
            preview.meetings
        ),
        (1, 1, 1, 1, 1)
    );
    assert_eq!(preview.excerpt_kind.as_deref(), Some("comment"));
    assert_eq!(preview.excerpt.as_deref(), Some("Keep this comment"));
    let rich_note = json!({"root":{"type":"root","children":[
        {"type":"paragraph","children":[{"text":"Renewal"},{"text":" plans"}]},
        {"type":"paragraph","children":[{"text":"é".repeat(130)}]}
    ]}});
    sqlx::query(
        "UPDATE vault_account_notes SET content=$3, updated_at=202 WHERE vault_id=$1 AND id=$2",
    )
    .bind(&vault)
    .bind(&source)
    .bind(rich_note.to_string())
    .execute(pool)
    .await
    .unwrap();
    let shared = ida_server::account_merge::matches(
        pool,
        &vault,
        "shared@example.test",
        &target,
        "partners.example.org",
    )
    .await
    .unwrap();
    let shared_preview = shared[0].preview.as_ref().unwrap();
    assert_eq!(shared_preview.meetings, 0);
    assert_eq!(shared_preview.excerpt_kind.as_deref(), Some("note"));
    let snippet = shared_preview.excerpt.as_ref().unwrap();
    assert!(snippet.starts_with("Renewal plans é"));
    assert!(snippet.ends_with('…'));
    assert_eq!(snippet.chars().count(), 97);
    let outside = ida_server::account_merge::matches(
        pool,
        &vault,
        "outside@example.test",
        &target,
        "partners.example.org",
    )
    .await
    .unwrap();
    assert!(outside.is_empty());
    let request = || ConfirmMerge {
        target_id: target.clone(),
        expected_updated_at: Some(300),
        name: "Example Energy".into(),
        domain: "energy.example.org, HTTPS://WWW.Partners.example.org/about".into(),
        industry: None,
        stage: None,
        estimated_deal_size: None,
        source_ids: vec![source.clone()],
    };
    let mut wrong_domain = request();
    wrong_domain.domain = "wrong.example".into();
    assert!(confirm(pool, &vault, &owner, wrong_domain).await.is_err());
    assert!(confirm(pool, &other, &owner, request()).await.is_err());
    assert!(confirm(pool, &vault, "no-access@example.test", request())
        .await
        .is_err());
    assert!(db
        .get_account_by_id(&owner, &source)
        .await
        .unwrap()
        .is_some());
    confirm(pool, &vault, &owner, request()).await.unwrap();
    confirm(pool, &vault, &owner, request()).await.unwrap();
    let delta = db.get_user_data_since(&owner, 250).await.unwrap();
    let winner = delta.accounts.iter().find(|a| a.id == target).unwrap();
    assert_eq!(winner.industry.as_deref(), Some("Energy"));
    assert_eq!(winner.priority.as_deref(), Some("High"));
    assert_eq!(winner.assignees, ["rep@ida.test"]);
    assert!(winner
        .custom_properties
        .as_deref()
        .unwrap()
        .contains("West"));
    assert_eq!(
        delta
            .account_comments
            .iter()
            .find(|c| c.id == source)
            .unwrap()
            .account_id,
        target
    );
    for table in [
        "vault_account_notes",
        "vault_account_tasks",
        "vault_sessions",
    ] {
        let account_id: String = sqlx::query_scalar(&format!(
            "SELECT account_id FROM {table} WHERE vault_id=$1 AND id=$2"
        ))
        .bind(&vault)
        .bind(&source)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(account_id, target);
    }
    assert!(delta.deleted_account_ids.contains(&source));
    assert!(delta
        .account_merges
        .iter()
        .any(|r| r.source_id == source && r.target_id == target));
    let link: (i64,Option<String>) = sqlx::query_as("SELECT count(*),max(override_role) FROM vault_account_people WHERE vault_id=$1 AND account_id=$2 AND NOT deleted")
        .bind(&vault).bind(&target).fetch_one(pool).await.unwrap();
    assert_eq!(link, (1, Some("Sponsor".to_owned())));
    let archive: Value = sqlx::query_scalar(
        "SELECT message FROM account_email_archive WHERE account_id=$1 AND vault_id=$2",
    )
    .bind(&target)
    .bind(&vault)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(archive, json!({"body_text":"text","subject":"Hi"}));
    assert_eq!(
        db.get_vault_account_by_route_identifier(&vault, "example-partners")
            .await
            .unwrap()
            .unwrap()
            .id,
        target
    );

    save(
        &source,
        "Stale",
        "stale",
        "obsolete.example",
        200,
        chrono::Utc::now().timestamp() + 50,
    )
    .await
    .unwrap();
    assert!(db
        .get_account_by_id(&owner, &source)
        .await
        .unwrap()
        .is_none());
    db.upsert_account_comment(
        &owner,
        &target,
        &source,
        None,
        Some(&owner),
        "Offline comment",
        301,
        301,
    )
    .await
    .unwrap();
    let parent: String =
        sqlx::query_scalar("SELECT account_id FROM vault_account_comments WHERE id=$1")
            .bind(&target)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(parent, target);
    assert!(db
        .get_account_by_id(&owner, &other)
        .await
        .unwrap()
        .is_some());
    let matches: Vec<String> = sqlx::query_scalar("SELECT unnest(ida_account_domain_keys('GMAIL.com, no-domain;not an email,corp.example,www.CORP.example/;sub.corp.example'))").fetch_all(pool).await.unwrap();
    assert_eq!(matches, ["corp.example", "sub.corp.example"]);

    // A new destination can be saved and merged in one confirmation. A third
    // overlapping record is never archived implicitly.
    let fresh_id = Uuid::new_v4().to_string();
    let third = format!("{vault}-third");
    save(&third, "Related", "related", "energy.example.org", 400, 400)
        .await
        .unwrap();
    let result = confirm(
        pool,
        &vault,
        &owner,
        ConfirmMerge {
            target_id: fresh_id.clone(),
            expected_updated_at: None,
            name: "New company".into(),
            domain: "energy.example.org".into(),
            industry: None,
            stage: Some("New".into()),
            estimated_deal_size: None,
            source_ids: vec![target.clone()],
        },
    )
    .await
    .unwrap();
    assert_eq!(result.redirects[0].target_id, fresh_id);
    assert!(db
        .get_account_by_id(&owner, &third)
        .await
        .unwrap()
        .is_some());
    assert_eq!(
        db.get_vault_account_by_route_identifier(&vault, "example-partners")
            .await
            .unwrap()
            .unwrap()
            .id,
        fresh_id
    );
}
