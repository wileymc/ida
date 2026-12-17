//! Review domain matches and merge only the accounts confirmed by a workspace writer.
use crate::{auth::AuthError, db::CloudDB};
use anyhow::Result;
use ida_sync::{AccountMerge, AccountMergeResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};

pub async fn initialize(pool: &PgPool) -> Result<()> {
    let schema = include_str!("db/account_merge.sql").replace(
        "@non_company_domains@",
        include_str!("../../shared/src/non_company_domains.txt").trim(),
    );
    sqlx::raw_sql(&schema).execute(pool).await?;
    Ok(())
}

fn parsed(value: &Value) -> Option<Value> {
    value.as_str().and_then(|s| serde_json::from_str(s).ok())
}

fn merge_fields(target: &mut Value, source: &Value) {
    if let (Some(target), Some(source)) = (target.as_object_mut(), source.as_object()) {
        for (key, value) in source {
            merge_fields(target.entry(key).or_insert(Value::Null), value);
        }
    } else if target.is_null() || target.as_str().is_some_and(|s| s.trim().is_empty()) {
        *target = source.clone();
    }
}

fn merge_json(target: &Value, source: &Value, properties: bool) -> Option<String> {
    let (Some(mut a), Some(b)) = (parsed(target), parsed(source)) else {
        return target
            .as_str()
            .filter(|s| !s.is_empty())
            .or(source.as_str())
            .map(str::to_owned);
    };
    if properties {
        // Legacy custom properties were a map. Current clients store ordered,
        // typed entries with a display key and a locally generated id.
        let entries = |v: Value| match v {
            Value::Array(entries) => entries,
            Value::Object(map) => map
                .into_iter()
                .map(|(key, value)| json!({ "key": key, "value": value }))
                .collect(),
            _ => Vec::new(),
        };
        let mut items = entries(a);
        for item in entries(b) {
            if let Some(existing) = items.iter_mut().find(|entry| {
                item["key"].as_str().is_some_and(|key| {
                    !key.is_empty()
                        && entry["key"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(key))
                })
            }) {
                merge_fields(existing, &item);
            } else {
                items.push(item);
            }
        }
        a = Value::Array(items);
    } else {
        merge_fields(&mut a, &b);
    }
    Some(a.to_string())
}

fn combined_domains(a: &Value, b: &Value) -> String {
    let mut domains = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for part in [a, b]
        .into_iter()
        .filter_map(Value::as_str)
        .flat_map(|s| s.split([',', ';', '\n']))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if seen.insert(crate::db::normalize_account_domain(part)) {
            domains.push(part);
        }
    }
    domains.join(", ")
}

async fn merge_pair(
    tx: &mut Transaction<'_, Postgres>,
    target: &Value,
    source: &Value,
) -> Result<()> {
    let string = |v: &Value, key: &str| v[key].as_str().map(str::to_owned).unwrap_or_default();
    let vault = string(target, "vault_id");
    let dest = string(target, "id");
    let src = string(source, "id");
    let stamp = chrono::Utc::now()
        .timestamp()
        .max(target["updated_at"].as_i64().unwrap_or(0))
        .max(source["updated_at"].as_i64().unwrap_or(0))
        + 1;
    let mut assignees = Vec::<String>::new();
    for account in [target, source] {
        if let Some(Value::Array(items)) = parsed(&account["assignees"]) {
            for email in items.iter().filter_map(Value::as_str).map(str::trim) {
                if !email.is_empty() && !assignees.iter().any(|s| s.eq_ignore_ascii_case(email)) {
                    assignees.push(email.to_owned());
                }
            }
        }
    }
    sqlx::query("SELECT ida_move_account_children($1,$2,$3,$4)")
        .bind(&vault)
        .bind(&src)
        .bind(&dest)
        .bind(stamp)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "UPDATE vault_accounts SET merged_into=$3, deleted=true, updated_at=$4
                 WHERE vault_id=$1 AND (id=$2 OR merged_into=$2)",
    )
    .bind(&vault)
    .bind(&src)
    .bind(&dest)
    .bind(stamp)
    .execute(&mut **tx)
    .await?;
    let mut account: Value = sqlx::query_scalar("UPDATE vault_accounts a SET domain=$3,
        slug=CASE WHEN starts_with(a.slug,b.slug || '-') AND b.slug=$9 THEN b.slug ELSE a.slug END,
        industry=coalesce(nullif(a.industry,''),b.industry), stage=coalesce(nullif(a.stage,''),b.stage),
        disqualified_reason=CASE WHEN a.stage IS NULL OR a.stage=b.stage THEN coalesce(a.disqualified_reason,b.disqualified_reason) ELSE a.disqualified_reason END,
        estimated_deal_size=coalesce(a.estimated_deal_size,b.estimated_deal_size),
        priority=coalesce(nullif(a.priority,''),b.priority), assignees=$4, people_overrides=$5, custom_properties=$6, updated_at=$7
        FROM vault_accounts b WHERE a.vault_id=$1 AND a.id=$2 AND b.vault_id=$1 AND b.id=$8 RETURNING to_jsonb(a)")
        .bind(&vault).bind(&dest).bind(combined_domains(&target["domain"], &source["domain"]))
        .bind(serde_json::to_string(&assignees)?).bind(merge_json(&target["people_overrides"], &source["people_overrides"], false))
        .bind(merge_json(&target["custom_properties"], &source["custom_properties"], true)).bind(stamp).bind(&src).bind(crate::db::slugify(&string(target,"name")))
        .fetch_one(&mut **tx).await?;
    account["assignees"] = json!(assignees);
    account["slug"] = json!(account["slug"].as_str().unwrap_or_default());
    let seq: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
        .fetch_one(&mut **tx)
        .await?;
    let message = ida_sync::SyncMessage::AccountMerged {
        redirect: ida_sync::AccountMerge {
            vault_id: vault.clone(),
            source_id: src,
            source_slug: source["slug"].as_str().map(str::to_owned),
            target_id: dest.clone(),
        },
        account: serde_json::from_value(account)?,
        server_seq: seq,
    };
    sqlx::query("INSERT INTO realtime_mutations_log(server_seq,scope_type,scope_id,email,message,created_at)
        VALUES ($1,'vault',$2,$3,$4,$5)")
        .bind(seq).bind(&vault).bind(string(target,"owner_email")).bind(serde_json::to_string(&message)?)
        .bind(chrono::Utc::now().timestamp_millis()).execute(&mut **tx).await?;
    sqlx::query("SELECT pg_notify('realtime_broadcast',$1)")
        .bind(
            json!({"scope_type":"vault","scope_id":vault,
        "server_seq":seq,"source_instance_id":"account-merge"})
            .to_string(),
        )
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[derive(Serialize, sqlx::FromRow)]
pub struct MergeMatch {
    pub id: String,
    pub name: String,
    pub domains: Vec<String>,
    #[sqlx(skip)]
    pub preview: Option<MergePreview>,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct MergePreview {
    pub notes: i64,
    pub comments: i64,
    pub people: i64,
    pub tasks: i64,
    pub meetings: i64,
    pub excerpt_kind: Option<String>,
    pub excerpt: Option<String>,
    #[serde(skip)]
    note_title: Option<String>,
}

fn excerpt(content: String) -> Option<String> {
    let plain = crate::note_crdt::plain_text(content);
    let mut chars = plain
        .split_whitespace()
        .flat_map(|word| word.chars().chain([' ']));
    let mut text: String = chars.by_ref().take(96).collect();
    text.truncate(text.trim_end().len());
    if chars.any(|ch| !ch.is_whitespace()) {
        text.push('…');
    }
    (!text.is_empty()).then_some(text)
}

pub async fn matches(
    pool: &PgPool,
    vault: &str,
    actor: &str,
    target: &str,
    domains: &str,
) -> Result<Vec<MergeMatch>, AuthError> {
    let mut tx = pool.begin().await.map_err(db_error)?;
    let rows: Vec<MergeMatch> = sqlx::query_as(
        "SELECT id, name, ARRAY(SELECT unnest(ida_account_domain_keys(domain))
                     INTERSECT SELECT unnest(ida_account_domain_keys($3)) ORDER BY 1) AS domains
         FROM vault_accounts WHERE vault_id=$1 AND id<>$2 AND NOT deleted
           AND ida_account_domain_keys(domain) && ida_account_domain_keys($3) ORDER BY name, id",
    )
    .bind(vault)
    .bind(target)
    .bind(domains)
    .fetch_all(&mut *tx)
    .await
    .map_err(db_error)?;
    let mut visible = Vec::new();
    for mut row in rows {
        if CloudDB::can_access_account_on(&mut tx, vault, &row.id, actor)
            .await
            .map_err(db_error)?
        {
            let mut preview: MergePreview =
                sqlx::query_as(include_str!("db/account_merge_preview.sql"))
                    .bind(vault)
                    .bind(&row.id)
                    .bind(actor)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(db_error)?;
            preview.excerpt = preview
                .excerpt
                .take()
                .and_then(excerpt)
                .or_else(|| preview.note_title.take().and_then(excerpt));
            row.preview = Some(preview);
            visible.push(row);
        }
    }
    tx.commit().await.map_err(db_error)?;
    Ok(visible)
}

#[derive(Deserialize)]
pub struct ConfirmMerge {
    pub target_id: String,
    /// Absent when the editor is creating the destination.
    pub expected_updated_at: Option<i64>,
    pub name: String,
    pub domain: String,
    pub industry: Option<String>,
    pub stage: Option<String>,
    pub estimated_deal_size: Option<i64>,
    pub source_ids: Vec<String>,
}

fn conflict(message: &str) -> AuthError {
    AuthError {
        error: "conflict".into(),
        message: message.into(),
    }
}

fn db_error(error: impl std::fmt::Display) -> AuthError {
    tracing::warn!(%error, "Could not confirm account merge");
    AuthError {
        error: "db_error".into(),
        message: "Could not complete the account merge. Try again.".into(),
    }
}

async fn read_target(tx: &mut Transaction<'_, Postgres>, vault: &str, id: &str) -> Result<Value> {
    Ok(sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM vault_accounts a WHERE vault_id=$1 AND id=$2 AND NOT deleted",
    )
    .bind(vault)
    .bind(id)
    .fetch_one(&mut **tx)
    .await?)
}

/// Called after workspace write authorization. Locks include both ends of the
/// merge, in stable order, and record access is checked before moving any data.
pub async fn confirm(
    pool: &PgPool,
    vault: &str,
    actor: &str,
    request: ConfirmMerge,
) -> Result<AccountMergeResult, AuthError> {
    let mut ids = request.source_ids;
    ids.sort();
    ids.dedup();
    let dest = &request.target_id;
    if ids.is_empty()
        || ids.contains(dest)
        || dest.is_empty()
        || request.name.trim().is_empty()
        || (request.expected_updated_at.is_none() && uuid::Uuid::parse_str(dest).is_err())
    {
        return Err(conflict("Select the matching accounts and a destination."));
    }
    let mut tx = pool.begin().await.map_err(db_error)?;
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM vault_accounts a WHERE vault_id=$1 AND (id=$2 OR id=ANY($3)) ORDER BY id FOR UPDATE")
        .bind(vault).bind(dest).bind(&ids).fetch_all(&mut *tx).await.map_err(db_error)?;
    let current = rows.iter().find(|a| a["id"].as_str() == Some(dest));
    let sources: Vec<_> = rows
        .iter()
        .filter(|a| a["id"].as_str() != Some(dest))
        .collect();
    if sources.len() != ids.len() || current.is_some_and(|a| a["deleted"] == true) {
        return Err(conflict(
            "An account moved or has not finished syncing. Reopen the editor and review the match.",
        ));
    }
    for row in &rows {
        if row["deleted"] == true && row["merged_into"].as_str() == Some(dest) {
            continue;
        }
        if !CloudDB::can_access_account_on(
            &mut tx,
            vault,
            row["id"].as_str().unwrap_or_default(),
            actor,
        )
        .await
        .map_err(db_error)?
        {
            return Err(AuthError {
                error: "forbidden".into(),
                message: "You need access to every account in this merge.".into(),
            });
        }
    }
    // A retry after a lost response returns the committed state without
    // overwriting any edits made since or emitting a second merge event.
    let done = current.is_some()
        && sources
            .iter()
            .all(|s| s["merged_into"].as_str() == Some(dest));
    if !done {
        if current.and_then(|a| a["updated_at"].as_i64()) != request.expected_updated_at
            || sources.iter().any(|s| s["deleted"] == true)
        {
            return Err(conflict(
                "An account changed. Reopen the editor and review the match.",
            ));
        }
        for source in &sources {
            let overlaps: bool = sqlx::query_scalar(
                "SELECT ida_account_domain_keys($1) && ida_account_domain_keys($2)",
            )
            .bind(&request.domain)
            .bind(source["domain"].as_str())
            .fetch_one(&mut *tx)
            .await
            .map_err(db_error)?;
            if !overlaps {
                return Err(conflict(
                    "The accounts no longer share a company domain. Review the match.",
                ));
            }
        }
        let empty = Value::Null;
        let old = current.unwrap_or(&empty);
        let slug = if old["name"].as_str() == Some(request.name.trim()) {
            old["slug"].as_str()
        } else {
            None
        };
        let assignees = if current.is_some() {
            parsed(&old["assignees"])
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
                .unwrap_or_default()
        } else {
            vec![actor.to_owned()]
        };
        let now = chrono::Utc::now()
            .timestamp()
            .max(old["updated_at"].as_i64().unwrap_or(0) + 1);
        if current.is_none() {
            // A simultaneous create must never turn a new destination into an
            // update of a record the caller did not review.
            let inserted = sqlx::query(
                "INSERT INTO vault_accounts (vault_id,id,owner_email,name,created_at,updated_at)
                VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT DO NOTHING",
            )
            .bind(vault)
            .bind(dest)
            .bind(actor)
            .bind(request.name.trim())
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db_error)?;
            if inserted.rows_affected() != 1 {
                return Err(conflict(
                    "The destination already exists. Review the match.",
                ));
            }
        }
        CloudDB::upsert_account_on(
            &mut tx,
            actor,
            dest,
            request.name.trim(),
            slug,
            Some(vault),
            Some(&request.domain),
            request.industry.as_deref(),
            request.stage.as_deref(),
            old["disqualified_reason"].as_str(),
            request.estimated_deal_size,
            old["priority"].as_str(),
            old["people_overrides"].as_str(),
            old["custom_properties"].as_str(),
            Some(&assignees),
            old["created_at"].as_i64().unwrap_or(now),
            now,
        )
        .await
        .map_err(db_error)?;
        for source in &sources {
            let target = read_target(&mut tx, vault, dest).await.map_err(db_error)?;
            merge_pair(&mut tx, &target, source)
                .await
                .map_err(db_error)?;
        }
    }
    let mut target = read_target(&mut tx, vault, dest).await.map_err(db_error)?;
    target["assignees"] = parsed(&target["assignees"]).unwrap_or_else(|| json!([]));
    target["slug"] = json!(target["slug"].as_str().unwrap_or_default());
    let result = AccountMergeResult {
        account: serde_json::from_value(target).map_err(db_error)?,
        redirects: sources
            .into_iter()
            .map(|source| AccountMerge {
                vault_id: vault.to_owned(),
                target_id: dest.clone(),
                source_id: source["id"].as_str().unwrap().to_owned(),
                source_slug: source["slug"].as_str().map(str::to_owned),
            })
            .collect(),
    };
    tx.commit().await.map_err(db_error)?;
    Ok(result)
}

impl crate::db::CloudDB {
    /// Old/offline clients can still send a child against a retired ID. Resolve
    /// before permission checks on the parent and before logging the wire payload.
    pub(crate) async fn resolve_push_account_parents(
        &self,
        push: &mut crate::db::PushUserDataRequest,
        vaults: &[String],
    ) -> Result<()> {
        let rows: Vec<(String, String, String, bool)> = sqlx::query_as(
            "SELECT a.vault_id,a.id,a.merged_into,NOT EXISTS (
                SELECT 1 FROM vault_accounts other WHERE other.id=a.id AND other.vault_id<>a.vault_id
                AND other.vault_id=ANY($1))
             FROM vault_accounts a WHERE a.vault_id=ANY($1) AND a.merged_into IS NOT NULL"
        ).bind(vaults).fetch_all(self.get_pool()).await?;
        if rows.is_empty() {
            return Ok(());
        }
        let mut redirects = std::collections::HashMap::new();
        for (vault, source, target, unique) in &rows {
            redirects.insert((Some(vault.as_str()), source.as_str()), target);
            if *unique {
                redirects.insert((None, source.as_str()), target);
            }
        }
        let resolve = |id: &mut String, vault: Option<&str>| {
            if let Some(target) = redirects.get(&(vault, id.as_str())) {
                id.clone_from(target);
            }
        };
        for note in &mut push.account_notes {
            resolve(&mut note.account_id, None);
        }
        for comment in &mut push.account_comments {
            resolve(&mut comment.account_id, None);
        }
        for task in &mut push.account_tasks {
            resolve(
                &mut task.account_id,
                Some(task.vault_id.as_str()).filter(|s| !s.is_empty()),
            );
        }
        for session in &mut push.sessions {
            if let Some(id) = &mut session.account_id {
                resolve(id, session.vault_id.as_deref());
            }
        }
        for pin in &mut push.pinned_resources {
            if let Some(id) = &mut pin.account_id {
                resolve(id, None);
            }
        }
        for link in &mut push.account_people {
            resolve(&mut link.account_id, Some(&link.vault_id));
        }
        Ok(())
    }
}
