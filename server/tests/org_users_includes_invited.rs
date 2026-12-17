use uuid::Uuid;

use ida_server::db::CloudDB;

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn list_org_users_includes_invited_without_login() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let admin_email = format!("admin-{}@example.com", Uuid::new_v4());
    let invited_email = format!("invited-{}@example.com", Uuid::new_v4());
    let org_id = format!("org-{}", Uuid::new_v4());

    db.upsert_user_on_login(&admin_email, "Test Admin", None, "test")
        .await
        .expect("Failed to upsert admin");

    db.create_organization(&org_id, "Test Org")
        .await
        .expect("Failed to create organization");

    db.add_user_permission(&admin_email, &org_id, true, true, true)
        .await
        .expect("Failed to add admin permission");

    db.add_user_permission(&invited_email, &org_id, true, true, false)
        .await
        .expect("Failed to add invited user permission");

    let org_users = db
        .list_org_users_with_profile(&org_id)
        .await
        .expect("Failed to list org users");

    let invited = org_users
        .iter()
        .find(|user| user.email.eq_ignore_ascii_case(&invited_email))
        .expect("Invited user should be included even before first login");

    assert!(invited.can_read);
    assert!(invited.can_write);
    assert!(!invited.can_admin);
    assert!(invited.email.eq_ignore_ascii_case(&invited_email));
    assert!(!invited.name.trim().is_empty());
}
