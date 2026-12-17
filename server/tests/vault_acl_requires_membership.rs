use std::sync::Arc;

use uuid::Uuid;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use ida_server::auth::{AuthState, AuthenticatedUser};
use ida_server::db::CloudDB;
use ida_server::sync::{catchup_vault, grant_account_share, CatchUpQuery, ShareMutationRequest};
use ida_sync::{Mutation, MutationAction, SyncMessage, TalkTrackData};

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn owner_without_vault_member_cannot_write() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");

    sqlx::query(
        "INSERT INTO vaults (vault_id, name, owner_email, org_id, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, EXTRACT(EPOCH FROM NOW())::BIGINT, EXTRACT(EPOCH FROM NOW())::BIGINT)",
    )
    .bind(&vault_id)
    .bind("Legacy Vault")
    .bind(&owner_email)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert legacy vault row");

    let can_write = db
        .can_write_vault(&vault_id, &owner_email, &[])
        .await
        .expect("can_write_vault query failed");

    assert!(
        !can_write,
        "Owner without explicit vault_members ACL must not have write access"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn explicit_vault_member_can_write() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Team Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    let can_write = db
        .can_write_vault(&vault_id, &member_email, &[])
        .await
        .expect("can_write_vault query failed");
    let can_write_direct = db
        .can_write_vault_direct(&vault_id, &member_email)
        .await
        .expect("can_write_vault_direct query failed");

    assert!(
        can_write,
        "Explicit vault member with write access should be allowed"
    );
    assert!(
        can_write_direct,
        "Explicit vault member should be allowed to run high-risk integrations"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn workspace_invite_creates_pending_user_without_login() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let invited_email = format!("INVITED-{}@EXAMPLE.COM", Uuid::new_v4());
    let normalized_invited_email = invited_email.to_ascii_lowercase();
    let vault_id = format!("vault-{}", Uuid::new_v4());

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.register_vault(
        &vault_id,
        "Pending Invite Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    db.add_vault_member(&vault_id, &invited_email, true, false)
        .await
        .expect("Failed to invite workspace member");

    let invited_user = db
        .get_user_by_email(&normalized_invited_email)
        .await
        .expect("Failed to load pending user")
        .expect("Workspace invite should create a user record");

    assert_eq!(invited_user.email, normalized_invited_email);
    assert_eq!(invited_user.auth_provider, "pending");
    assert_eq!(invited_user.name, invited_user.email);
    assert!(invited_user.last_login_at.is_none());

    let members = db
        .list_vault_members_with_profile(&vault_id)
        .await
        .expect("Failed to list workspace members");
    assert!(members
        .iter()
        .any(|member| member.email == invited_user.email));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn super_admin_role_does_not_grant_normal_workspace_data_access() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let admin_email = format!("super-admin-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&admin_email, "Super Admin", None, "test")
        .await
        .expect("Failed to upsert super admin");
    sqlx::query("UPDATE users SET is_super_admin = true WHERE LOWER(email) = LOWER($1)")
        .bind(&admin_email)
        .execute(db.get_pool())
        .await
        .expect("Failed to mark super admin");

    db.register_vault(
        &vault_id,
        "Customer Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    assert!(
        !db.can_read_vault(&vault_id, &admin_email, &[])
            .await
            .expect("can_read_vault query failed"),
        "Super-admin reads must use the explicit read-only admin snapshot endpoint"
    );
    assert!(
        !db.can_write_vault_direct(&vault_id, &admin_email)
            .await
            .expect("can_write_vault_direct query failed"),
        "Super-admin status must never authorize calendar ingestion"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn org_permission_without_vault_member_cannot_access() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let org_user_email = format!("org-user-{}@example.com", Uuid::new_v4());
    let org_id = format!("org-{}", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&org_user_email, "Org User", None, "test")
        .await
        .expect("Failed to upsert org user");

    sqlx::query(
        "INSERT INTO organizations (id, name, created_at)
         VALUES ($1, $2, $3)",
    )
    .bind(&org_id)
    .bind("Test Org")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert org");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        Some(org_id.as_str()),
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    sqlx::query(
        "INSERT INTO user_permissions (email, org_id, can_read, can_write, can_admin, created_at)
         VALUES ($1, $2, true, true, false, $3)
         ON CONFLICT (email, org_id) DO UPDATE SET
            can_read = EXCLUDED.can_read,
            can_write = EXCLUDED.can_write,
            can_admin = EXCLUDED.can_admin",
    )
    .bind(&org_user_email)
    .bind(&org_id)
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert org permission");

    let can_read = db
        .can_read_vault(&vault_id, &org_user_email, std::slice::from_ref(&org_id))
        .await
        .expect("can_read_vault query failed");
    let can_write = db
        .can_write_vault(&vault_id, &org_user_email, std::slice::from_ref(&org_id))
        .await
        .expect("can_write_vault query failed");

    assert!(
        !can_read,
        "Org permission without explicit vault_members ACL must not grant read access"
    );
    assert!(
        !can_write,
        "Org permission without explicit vault_members ACL must not grant write access"
    );

    let listed_vaults = db
        .list_user_vaults(
            &org_user_email,
            std::slice::from_ref(&org_id),
            std::slice::from_ref(&org_id),
        )
        .await
        .expect("list_user_vaults query failed");

    assert!(
        listed_vaults.iter().all(|vault| vault.vault_id != vault_id),
        "Org permission without explicit vault_members ACL must not list org vaults"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn domain_auto_discover_vaults_enabled_allows_discovery_without_explicit_membership() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let domain_user_email = format!("domain-user-{}@example.org", Uuid::new_v4());
    let org_id = format!("org-{}", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&domain_user_email, "Domain User", None, "test")
        .await
        .expect("Failed to upsert domain user");

    sqlx::query(
        "INSERT INTO organizations (id, name, created_at)
         VALUES ($1, $2, $3)",
    )
    .bind(&org_id)
    .bind("Domain Org")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert org");

    db.add_organization_domain("example.org", &org_id, true, true)
        .await
        .expect("Failed to add org domain");

    db.register_vault(
        &vault_id,
        "Domain Discoverable Vault",
        None,
        None,
        &owner_email,
        Some(org_id.as_str()),
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    db.auto_provision_user_by_domain(&domain_user_email)
        .await
        .expect("Failed to auto-provision domain user");

    let org_ids = db
        .get_user_organizations(&domain_user_email)
        .await
        .expect("Failed to fetch org ids");

    let can_read = db
        .can_read_vault(&vault_id, &domain_user_email, &org_ids)
        .await
        .expect("can_read_vault query failed");
    let can_write_direct = db
        .can_write_vault_direct(&vault_id, &domain_user_email)
        .await
        .expect("can_write_vault_direct query failed");

    assert!(
        can_read,
        "Domain-matched user should read org vault when auto discovery is enabled"
    );
    assert!(
        !can_write_direct,
        "Domain discovery must never authorize personal calendar ingestion"
    );

    let listed_vaults = db
        .list_user_vaults(&domain_user_email, &org_ids, &org_ids)
        .await
        .expect("list_user_vaults query failed");

    assert!(
        listed_vaults.iter().any(|vault| vault.vault_id == vault_id),
        "Domain-matched user should see org vault when auto discovery is enabled"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn domain_auto_discover_vaults_disabled_blocks_discovery_without_explicit_membership() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let domain_user_email = format!("domain-user-{}@example.org", Uuid::new_v4());
    let org_id = format!("org-{}", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&domain_user_email, "Domain User", None, "test")
        .await
        .expect("Failed to upsert domain user");

    sqlx::query(
        "INSERT INTO organizations (id, name, created_at)
         VALUES ($1, $2, $3)",
    )
    .bind(&org_id)
    .bind("Domain Org")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert org");

    db.add_organization_domain("example.org", &org_id, true, false)
        .await
        .expect("Failed to add org domain");

    db.register_vault(
        &vault_id,
        "Domain Hidden Vault",
        None,
        None,
        &owner_email,
        Some(org_id.as_str()),
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    db.auto_provision_user_by_domain(&domain_user_email)
        .await
        .expect("Failed to auto-provision domain user");

    let org_ids = db
        .get_user_organizations(&domain_user_email)
        .await
        .expect("Failed to fetch org ids");

    let can_read = db
        .can_read_vault(&vault_id, &domain_user_email, &org_ids)
        .await
        .expect("can_read_vault query failed");

    assert!(
        !can_read,
        "Domain-matched user should NOT read org vault when auto discovery is disabled"
    );

    let listed_vaults = db
        .list_user_vaults(&domain_user_email, &org_ids, &org_ids)
        .await
        .expect("list_user_vaults query failed");

    assert!(
        listed_vaults.iter().all(|vault| vault.vault_id != vault_id),
        "Domain-matched user should NOT see org vault when auto discovery is disabled"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn deleting_vault_cascades_vault_accounts() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");

    db.register_vault(
        &vault_id,
        "Cascade Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $5, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Acme")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert vault account");

    sqlx::query("DELETE FROM vaults WHERE vault_id = $1")
        .bind(&vault_id)
        .execute(db.get_pool())
        .await
        .expect("Failed to delete vault");

    let remaining: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM vault_accounts WHERE id = $1 AND vault_id = $2")
            .bind(&account_id)
            .bind(&vault_id)
            .fetch_one(db.get_pool())
            .await
            .expect("Failed to count remaining account rows");

    assert_eq!(
        remaining, 0,
        "Deleting a vault must cascade to vault_accounts rows"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn workspace_account_visibility_is_not_narrowed_by_assignment() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let assigned_account_id = format!("account-{}", Uuid::new_v4());
    let hidden_account_id = format!("account-{}", Uuid::new_v4());
    let assigned_session_id = format!("session-{}", Uuid::new_v4());
    let hidden_session_id = format!("session-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $6, false)",
    )
    .bind(&assigned_account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Assigned Account")
    .bind(format!("[\"{}\"]", member_email))
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert assigned account");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, '[]', $5, $5, false)",
    )
    .bind(&hidden_account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Hidden Account")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert hidden account");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $6, false)",
    )
    .bind(&assigned_session_id)
    .bind(&owner_email)
    .bind(&assigned_account_id)
    .bind(&vault_id)
    .bind("Assigned Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert assigned session");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $6, false)",
    )
    .bind(&hidden_session_id)
    .bind(&owner_email)
    .bind(&hidden_account_id)
    .bind(&vault_id)
    .bind("Hidden Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert hidden session");

    let bootstrap = db
        .get_user_data_bootstrap(&member_email, &vault_id)
        .await
        .expect("get_user_data_bootstrap failed");
    assert!(bootstrap
        .accounts
        .iter()
        .any(|account| account.id == assigned_account_id));
    assert!(bootstrap
        .accounts
        .iter()
        .any(|account| account.id == hidden_account_id));
    assert!(bootstrap
        .sessions
        .iter()
        .all(|session| session.id != assigned_session_id));
    assert!(bootstrap
        .sessions
        .iter()
        .all(|session| session.id != hidden_session_id));

    let data = db
        .get_user_data_since(&member_email, 0)
        .await
        .expect("get_user_data_since failed");

    assert!(
        data.accounts.iter().any(|a| a.id == assigned_account_id),
        "Workspace member should receive assigned account"
    );
    assert!(
        data.accounts.iter().any(|a| a.id == hidden_account_id),
        "Workspace member should also receive readable unassigned account"
    );
    assert!(
        data.sessions.iter().all(|s| s.id != assigned_session_id),
        "Account assignment should not grant access to an unshared session"
    );
    assert!(
        data.sessions.iter().all(|s| s.id != hidden_session_id),
        "Workspace member should not receive another unshared session"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn phase1_owner_always_sees_owned_accounts_and_sessions() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let session_id = format!("session-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");

    db.register_vault(
        &vault_id,
        "Owner Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &owner_email, true, true)
        .await
        .expect("Failed to add owner membership");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, '[]', $5, $5, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Owner Account")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert owner account");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $6, false)",
    )
    .bind(&session_id)
    .bind(&owner_email)
    .bind(&account_id)
    .bind(&vault_id)
    .bind("Owner Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert owner session");

    let data = db
        .get_user_data_since(&owner_email, 0)
        .await
        .expect("get_user_data_since failed");

    assert!(
        data.accounts.iter().any(|a| a.id == account_id),
        "Owner should receive owned account"
    );
    assert!(
        data.sessions.iter().any(|s| s.id == session_id),
        "Owner should receive owned session"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn workspace_account_visibility_does_not_imply_session_visibility() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let session_id = format!("session-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, '[]', $5, $5, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Shared Account")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert account");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $6, false)",
    )
    .bind(&session_id)
    .bind(&owner_email)
    .bind(&account_id)
    .bind(&vault_id)
    .bind("Linked Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert session");

    db.grant_account_share(&account_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to share account");

    let initial = db
        .get_user_data_since(&member_email, 0)
        .await
        .expect("get_user_data_since failed");
    assert!(
        initial.accounts.iter().any(|a| a.id == account_id),
        "Workspace member should see readable workspace account"
    );
    assert!(
        initial.sessions.iter().all(|s| s.id != session_id),
        "Session linked to visible account should remain hidden until the session is explicitly shared"
    );

    db.grant_session_share(&session_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to share session");

    let after_session_share = db
        .get_user_data_since(&member_email, 0)
        .await
        .expect("get_user_data_since failed");
    assert!(
        after_session_share
            .sessions
            .iter()
            .any(|s| s.id == session_id),
        "Explicitly shared session should be visible"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn revoking_account_share_preserves_workspace_visibility() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, '[]', $5, $5, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Revokable Account")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert account");

    db.grant_account_share(&account_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to grant share");
    db.revoke_account_share(&account_id, &vault_id, &member_email)
        .await
        .expect("Failed to revoke share");

    let shares = db
        .list_account_shares(&account_id, &vault_id)
        .await
        .expect("Failed to list account shares");
    assert!(
        shares
            .iter()
            .all(|share| !share.shared_with_email.eq_ignore_ascii_case(&member_email)),
        "Revoked explicit account share should be removed"
    );

    let data = db
        .get_user_data_since(&member_email, 0)
        .await
        .expect("get_user_data_since failed");
    assert!(
        data.accounts.iter().any(|a| a.id == account_id),
        "Revoking an explicit share should not remove baseline readable workspace access"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn phase2_talk_track_share_visibility() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let talk_track_id = format!("talk-track-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_talk_tracks (id, owner_email, title, content, icon, sort_order, vault_id, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, NULL, 0, $5, $6, $6, false)",
    )
    .bind(&talk_track_id)
    .bind(&owner_email)
    .bind("Discovery")
    .bind("Talk track content")
    .bind(&vault_id)
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert talk track");

    let before = db
        .can_access_talk_track_for_user(&vault_id, &talk_track_id, &member_email)
        .await
        .expect("can_access_talk_track_for_user failed");
    assert!(!before, "Member should not see unshared talk track");

    db.grant_talk_track_share(&talk_track_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to grant talk track share");

    let after = db
        .can_access_talk_track_for_user(&vault_id, &talk_track_id, &member_email)
        .await
        .expect("can_access_talk_track_for_user failed");
    assert!(after, "Shared talk track should be visible");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn phase2_no_visibility_leak_for_unshared_records() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let shared_session_id = format!("session-{}", Uuid::new_v4());
    let hidden_session_id = format!("session-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, NULL, $3, $4, $5, $5, false)",
    )
    .bind(&shared_session_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Directly Shared Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert shared session");

    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, created_at, updated_at, deleted)
         VALUES ($1, $2, NULL, $3, $4, $5, $5, false)",
    )
    .bind(&hidden_session_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Hidden Session")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert hidden session");

    db.grant_session_share(&shared_session_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to grant session share");

    let data = db
        .get_user_data_since(&member_email, 0)
        .await
        .expect("get_user_data_since failed");

    assert!(
        data.sessions.iter().any(|s| s.id == shared_session_id),
        "Explicitly shared session should be visible"
    );
    assert!(
        data.sessions.iter().all(|s| s.id != hidden_session_id),
        "Unshared session should remain hidden"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn phase3_share_grant_revoke_emit_durable_realtime_signals() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, '[]', $5, $5, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind("Shared Account")
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("Failed to insert account");

    let auth_state = Arc::new(AuthState {
        db: Arc::new(db.clone()),
    });
    let owner_user = AuthenticatedUser {
        email: owner_email.clone(),
        name: "Owner".to_string(),
        username: None,
        picture: None,
        role: None,
        org_ids: vec![],
        writable_orgs: vec![],
    };

    let _ = grant_account_share(
        State(auth_state.clone()),
        owner_user,
        Path((vault_id.clone(), account_id.clone())),
        Json(ShareMutationRequest {
            email: member_email.clone(),
        }),
    )
    .await
    .expect("grant_account_share failed");

    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT email, message
         FROM realtime_mutations_log
         WHERE scope_type = 'user'
         ORDER BY server_seq ASC",
    )
    .fetch_all(db.get_pool())
    .await
    .expect("Failed to fetch realtime mutations");

    let owner_signals = rows
        .iter()
        .filter(|(email, message)| {
            email.eq_ignore_ascii_case(&owner_email)
                && serde_json::from_str::<SyncMessage>(message)
                    .ok()
                    .and_then(|parsed| match parsed {
                        SyncMessage::VaultAccessChanged(event) => Some(event),
                        _ => None,
                    })
                    .is_some_and(|event| {
                        event.entity_type.as_deref() == Some("account")
                            && event.entity_id.as_deref() == Some(account_id.as_str())
                    })
        })
        .count();

    let member_signals = rows
        .iter()
        .filter(|(email, message)| {
            email.eq_ignore_ascii_case(&member_email)
                && serde_json::from_str::<SyncMessage>(message)
                    .ok()
                    .and_then(|parsed| match parsed {
                        SyncMessage::VaultAccessChanged(event) => Some(event),
                        _ => None,
                    })
                    .is_some_and(|event| {
                        event.entity_type.as_deref() == Some("account")
                            && event.entity_id.as_deref() == Some(account_id.as_str())
                    })
        })
        .count();

    assert!(
        owner_signals >= 1,
        "Expected at least one durable share signal for actor"
    );
    assert!(
        member_signals >= 1,
        "Expected at least one durable share signal for target"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn phase3_catchup_vault_filters_talk_tracks_after_share_revoke() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let member_email = format!("member-{}@example.com", Uuid::new_v4());
    let vault_id = format!("vault-{}", Uuid::new_v4());
    let shared_track_id = format!("talk-track-{}", Uuid::new_v4());
    let hidden_track_id = format!("talk-track-{}", Uuid::new_v4());

    db.upsert_user_on_login(&owner_email, "Owner", None, "test")
        .await
        .expect("Failed to upsert owner");
    db.upsert_user_on_login(&member_email, "Member", None, "test")
        .await
        .expect("Failed to upsert member");

    db.register_vault(
        &vault_id,
        "Scoped Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &member_email, true, false)
        .await
        .expect("Failed to add member");

    db.upsert_talk_track(
        &owner_email,
        &shared_track_id,
        "Shared",
        "Shared content",
        None,
        0,
        Some(&vault_id),
        None,
        None,
        1,
        1,
    )
    .await
    .expect("Failed to upsert shared talk track");

    db.upsert_talk_track(
        &owner_email,
        &hidden_track_id,
        "Hidden",
        "Hidden content",
        None,
        1,
        Some(&vault_id),
        None,
        None,
        1,
        1,
    )
    .await
    .expect("Failed to upsert hidden talk track");

    db.grant_talk_track_share(&shared_track_id, &vault_id, &member_email, &owner_email)
        .await
        .expect("Failed to grant talk track share");

    let msg_shared = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Update,
        id: shared_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Shared".to_string(),
            content: "Shared content v2".to_string(),
            icon: None,
            sort_order: 0,
            vault_id: Some(vault_id.clone()),
            crdt_state: None,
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
    let msg_hidden = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Update,
        id: hidden_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Hidden".to_string(),
            content: "Hidden content v2".to_string(),
            icon: None,
            sort_order: 1,
            vault_id: Some(vault_id.clone()),
            crdt_state: None,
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

    let seq_shared = db
        .next_realtime_sequence()
        .await
        .expect("Failed to allocate shared seq");
    db.log_realtime_mutation(
        "vault",
        Some(&vault_id),
        &owner_email,
        seq_shared,
        &serde_json::to_string(&msg_shared).expect("serialize shared talk track mutation"),
    )
    .await
    .expect("Failed to log shared mutation");

    let seq_hidden = db
        .next_realtime_sequence()
        .await
        .expect("Failed to allocate hidden seq");
    db.log_realtime_mutation(
        "vault",
        Some(&vault_id),
        &owner_email,
        seq_hidden,
        &serde_json::to_string(&msg_hidden).expect("serialize hidden talk track mutation"),
    )
    .await
    .expect("Failed to log hidden mutation");

    let auth_state = Arc::new(AuthState {
        db: Arc::new(db.clone()),
    });
    let member_user = AuthenticatedUser {
        email: member_email.clone(),
        name: "Member".to_string(),
        username: None,
        picture: None,
        role: None,
        org_ids: vec![],
        writable_orgs: vec![],
    };

    let first_batch = catchup_vault(
        State(auth_state.clone()),
        member_user.clone(),
        Path(vault_id.clone()),
        Query(CatchUpQuery {
            since_seq: 0,
            limit: Some(100),
        }),
    )
    .await
    .expect("catchup_vault after grant failed")
    .0;

    let first_messages = first_batch
        .messages
        .iter()
        .filter_map(|payload| serde_json::from_str::<SyncMessage>(payload).ok())
        .collect::<Vec<_>>();

    assert!(
        first_messages.iter().any(|message| {
            matches!(
                message,
                SyncMessage::TalkTrack(m) if m.id == shared_track_id
            )
        }),
        "Shared talk track mutation should be visible"
    );
    assert!(
        first_messages.iter().all(|message| {
            !matches!(
                message,
                SyncMessage::TalkTrack(m) if m.id == hidden_track_id
            )
        }),
        "Unshared talk track mutation must not leak"
    );

    db.revoke_talk_track_share(&shared_track_id, &vault_id, &member_email)
        .await
        .expect("Failed to revoke talk track share");

    let msg_revoked = SyncMessage::TalkTrack(Mutation {
        action: MutationAction::Update,
        id: shared_track_id.clone(),
        data: Some(TalkTrackData {
            title: "Shared".to_string(),
            content: "Shared content v3".to_string(),
            icon: None,
            sort_order: 0,
            vault_id: Some(vault_id.clone()),
            crdt_state: None,
            created_at: 1,
            updated_at: 3,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    let seq_revoked = db
        .next_realtime_sequence()
        .await
        .expect("Failed to allocate revoked seq");
    db.log_realtime_mutation(
        "vault",
        Some(&vault_id),
        &owner_email,
        seq_revoked,
        &serde_json::to_string(&msg_revoked).expect("serialize revoked talk track mutation"),
    )
    .await
    .expect("Failed to log revoked mutation");

    let second_batch = catchup_vault(
        State(auth_state),
        member_user,
        Path(vault_id),
        Query(CatchUpQuery {
            since_seq: seq_hidden,
            limit: Some(100),
        }),
    )
    .await
    .expect("catchup_vault after revoke failed")
    .0;

    assert!(
        second_batch.messages.is_empty(),
        "Post-revoke talk track updates must be filtered from catch-up"
    );
    assert_eq!(
        second_batch.last_seq, seq_revoked,
        "Catch-up cursor should still advance over filtered entries"
    );
}
