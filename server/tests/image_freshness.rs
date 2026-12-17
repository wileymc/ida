use ida_server::db::CloudDB;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn workspace_logos_and_google_photos_follow_saved_changes() {
    let db =
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").expect("Use a disposable database"))
            .await
            .unwrap();
    let id = Uuid::new_v4().to_string();
    let email = format!("images-{id}@example.test");
    let old_photo = "https://lh3.googleusercontent.com/old";
    let new_photo = "https://lh3.googleusercontent.com/new";
    db.upsert_user_on_login(&email, "Image Test", Some(old_photo), "google")
        .await
        .unwrap();
    let (user, _) = db
        .upsert_user_on_login(&email, "Image Test", Some(new_photo), "google")
        .await
        .unwrap();
    assert_eq!(user.picture.as_deref(), Some(new_photo));
    for missing in [None, Some(" ")] {
        let (user, _) = db
            .upsert_user_on_login(&email, "Image Test", missing, "google")
            .await
            .unwrap();
        assert_eq!(user.picture.as_deref(), Some(new_photo));
    }
    for custom in [
        "https://example.test/custom.png",
        "data:image/png;base64,AAAA",
        "https://googleusercontent.com.example.test/custom.png",
    ] {
        db.update_user_profile(&email, "Custom Name", None, None, Some(custom))
            .await
            .unwrap();
        let (user, _) = db
            .upsert_user_on_login(&email, "Google Name", Some(new_photo), "google")
            .await
            .unwrap();
        assert_eq!(user.picture.as_deref(), Some(custom));
        assert_eq!(user.name, "Custom Name");
    }

    for (requested, expected) in [
        (
            Some("https://example.test/first.png"),
            Some("https://example.test/first.png"),
        ),
        (
            Some("https://example.test/second.png"),
            Some("https://example.test/second.png"),
        ),
        (None, Some("https://example.test/second.png")),
        (Some(""), None),
        (None, None),
    ] {
        let saved = db
            .register_vault(
                &id,
                "Image Test",
                None,
                requested,
                &email,
                None,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(saved.logo_url.as_deref(), expected);
        let stored: Option<String> =
            sqlx::query_scalar("SELECT logo_url FROM vaults WHERE vault_id = $1")
                .bind(&id)
                .fetch_one(db.get_pool())
                .await
                .unwrap();
        assert_eq!(stored.as_deref(), expected);
    }
}
