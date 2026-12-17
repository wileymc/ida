use super::*;
use crate::sync::{
    delete_user_images, resolve_user_image, upload_user_file, ImageDeleteRequest,
    ImageResolveRequest, ImageUploadRequest, MAX_PINNED_FILE_BYTES,
};

/// Provider payloads stay in memory; the archive never stores base64 file data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct EmailAttachment {
    part: String,
    name: String,
    content_type: String,
    attachment_id: String,
    data: String,
    size: usize,
}

pub(super) fn collect(payload: &GmailMessagePart) -> Vec<EmailAttachment> {
    fn visit(part: &GmailMessagePart, path: String, out: &mut Vec<EmailAttachment>) {
        let disposition = header_value(&part.headers, "Content-Disposition").to_ascii_lowercase();
        let explicit_attachment =
            disposition.split(';').next().unwrap_or("").trim() == "attachment";
        let image = part.mime_type.starts_with("image/");
        let inline = disposition.starts_with("inline")
            || !header_value(&part.headers, "Content-ID").is_empty();
        let name = part.filename.to_ascii_lowercase();
        // CID/inline images are body decorations even when clients label them
        // as attachments. Small, generated image names are common in Outlook
        // signatures that omit Content-ID and disposition entirely.
        let stem = name
            .rsplit_once('.')
            .map_or(name.as_str(), |(stem, _)| stem);
        let generated_image = ["image", "img", "cid"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit() || c == '_')
            })
        });
        let signature = image
            && ((!explicit_attachment
                && generated_image
                && part.body.size > 0
                && part.body.size <= 32 * 1024)
                || (!explicit_attachment
                    && [
                        "logo",
                        "signature",
                        "facebook",
                        "linkedin",
                        "twitter",
                        "instagram",
                        "spacer",
                        "tracking",
                        "pixel",
                        "social",
                        "youtube",
                        "icon",
                    ]
                    .iter()
                    .any(|token| name.contains(token))));
        if !part.filename.trim().is_empty()
            && !(image && inline)
            && !signature
            && (!part.body.attachment_id.is_empty() || !part.body.data.is_empty())
        {
            out.push(EmailAttachment {
                part: path.clone(),
                name: part.filename.clone(),
                content_type: if part.mime_type.is_empty() {
                    "application/octet-stream".into()
                } else {
                    part.mime_type.clone()
                },
                attachment_id: part.body.attachment_id.clone(),
                data: part.body.data.clone(),
                size: part.body.size,
            });
        }
        for (index, child) in part.parts.iter().enumerate() {
            visit(child, format!("{path}.{index}"), out);
        }
    }
    let mut out = vec![];
    visit(payload, "0".into(), &mut out);
    out
}

fn resource_id(vault: &str, account: &str, mailbox: &str, message: &str, part: &str) -> String {
    // MIME position is stable when Gmail rotates attachment IDs. Include the
    // mailbox because Gmail message IDs are mailbox-local.
    uuid::Uuid::new_v5(
        &uuid::Uuid::NAMESPACE_URL,
        &serde_json::to_vec(&(
            vault,
            account,
            mailbox.trim().to_ascii_lowercase(),
            message,
            part,
        ))
        .expect("string tuple"),
    )
    .to_string()
}

pub(super) async fn import(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    vault: &str,
    account: &str,
    messages: &mut [AccountEmailPreview],
) -> Result<(), AuthError> {
    let vault = vault.trim();
    // Personal mailbox ingestion requires explicit workspace write access.
    if !messages.iter().any(|m| !m.pending_attachments.is_empty())
        || !state
            .db
            .can_write_vault_direct(vault, &user.email)
            .await
            .map_err(db_error)?
    {
        return Ok(());
    }
    let workspaces = [vault.to_string()];
    for message in messages {
        for attachment in &message.pending_attachments {
            if let Err(error) = state
                .db
                .with_workspace_context(
                    &user.email,
                    &workspaces,
                    import_one(state, user, headers, vault, account, message, attachment),
                )
                .await
            {
                warn!(error = %error.error, message_id = %message.id, "Email attachment import failed; refresh will retry");
                message.attachment_import_error = Some("Some attachments could not be pinned. Refresh to retry (20 MB maximum per file).".into());
            }
        }
    }
    Ok(())
}

async fn import_one(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    vault: &str,
    account: &str,
    message: &AccountEmailPreview,
    attachment: &EmailAttachment,
) -> Result<(), AuthError> {
    let id = resource_id(vault, account, &user.email, &message.id, &attachment.part);
    let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
    // Serialize concurrent refreshes across server instances, including the
    // upload. Tombstones deliberately suppress re-import after an unpin.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    let legacy: Option<(bool, String)> = sqlx::query_as(
        "SELECT deleted, content FROM vault_pinned_resources
         WHERE id=$1 AND vault_id=$2 AND account_id=$3 AND resource_type='file'",
    )
    .bind(&id)
    .bind(vault)
    .bind(account)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db_error)?;
    if legacy.as_ref().is_some_and(|(deleted, _)| *deleted) {
        return Ok(());
    }
    let known = legacy
        .as_ref()
        .and_then(|(_, content)| email_file_metadata(content))
        .and_then(|metadata| {
            Some((
                email_file_hash(&metadata)?.to_owned(),
                email_file_size(&metadata)?,
            ))
        });
    let (fingerprint, size, bytes) = match known {
        Some((fingerprint, size)) => (fingerprint, size, None),
        None => {
            let bytes = download_attachment(state, headers, message, attachment).await?;
            (
                format!("{:x}", Sha256::digest(&bytes)),
                bytes.len(),
                Some(bytes),
            )
        }
    };

    let content_id = content_resource_id(vault, account, &fingerprint);
    // Gmail messages and mailboxes can contain identical bytes. Keep the content
    // check, pin changes, and any upload serialized across server instances.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&content_id)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    let metadata = serde_json::json!({
        "source": "email", "content_type": attachment.content_type, "size_bytes": size, "sha256": fingerprint,
        "mailbox": user.email, "message_id": message.id, "thread_id": message.thread_id,
        "subject": message.subject, "email_url": message.gmail_url,
    });
    let matches = find_matching_pins(
        &mut tx,
        user,
        vault,
        account,
        &id,
        &content_id,
        &fingerprint,
        size,
    )
    .await?;
    if !matches.is_empty() {
        let events =
            consolidate_pins(&mut tx, vault, account, &user.email, matches, &metadata).await?;
        tx.commit().await.map_err(db_error)?;
        for event in events {
            broadcast_attachment_event(state, vault, &event).await;
        }
        return Ok(());
    }
    let Some(bytes) = bytes else {
        // The legacy pin was removed while the import was in flight.
        return Ok(());
    };
    let uploaded = upload_user_file(
        user.clone(),
        Path(vault.to_string()),
        Json(ImageUploadRequest {
            file_name: attachment.name.clone(),
            content_type: attachment.content_type.clone(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        }),
    )
    .await?
    .0;
    let id = content_id;
    let saved = async {
        // Store a durable reference; downloads resolve it to a fresh private URL.
        let url = uploaded.url.split('?').next().unwrap_or(&uploaded.url);
        let content = metadata.to_string();
        let now = Utc::now().timestamp();
        sqlx::query("INSERT INTO vault_pinned_resources (id,owner_email,vault_id,account_id,resource_type,title,content,url,timestamp,updated_at,deleted) VALUES ($1,$2,$3,$4,'file',$5,$6,$7,$8,$8,false)")
            .bind(&id).bind(&user.email).bind(vault).bind(account).bind(&attachment.name).bind(&content).bind(url).bind(now)
            .execute(&mut *tx).await.map_err(db_error)?;
        let event = serde_json::json!({"type":"pinned_resource", "action":"update", "id":id,
            "data":{"account_id":account,"resource_type":"file","title":attachment.name,"content":content,"url":url,"timestamp":now,"updated_at":now}});
        let serialized = log_attachment_event(&mut tx, vault, &user.email, event, now).await?;
        tx.commit().await.map_err(db_error)?;
        Ok::<String, AuthError>(serialized)
    }.await;
    let serialized = match saved {
        Ok(serialized) => serialized,
        Err(error) => {
            // A failed commit can have an uncertain outcome. Delete only after
            // confirming there is no committed pin referencing this upload.
            let persisted = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM vault_pinned_resources WHERE id=$1 AND vault_id=$2 AND url=$3)",
            )
            .bind(&id)
            .bind(vault)
            .bind(uploaded.url.split('?').next().unwrap_or(&uploaded.url))
            .fetch_one(state.db.get_pool())
            .await;
            if matches!(persisted, Ok(false)) {
                if let Err(cleanup) = delete_user_images(
                    user.clone(),
                    Path(vault.to_string()),
                    Json(ImageDeleteRequest {
                        urls: vec![uploaded.url],
                    }),
                )
                .await
                {
                    warn!(error = %cleanup.error, "Failed to clean up unpinned email attachment");
                }
            }
            return Err(error);
        }
    };
    broadcast_attachment_event(state, vault, &serialized).await;
    Ok(())
}

async fn download_attachment(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    message: &AccountEmailPreview,
    attachment: &EmailAttachment,
) -> Result<Vec<u8>, AuthError> {
    if attachment.size > MAX_PINNED_FILE_BYTES {
        return Err(AuthError {
            error: "file_too_large".into(),
            message: "Email attachment exceeds 20 MB".into(),
        });
    }
    let encoded = if !attachment.data.is_empty() {
        attachment.data.clone()
    } else {
        let mut url =
            reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/messages")
                .expect("static URL");
        url.path_segments_mut()
            .unwrap()
            .push(&message.id)
            .push("attachments")
            .push(&attachment.attachment_id);
        let body = request_google_gmail_json(state, headers, url).await?;
        serde_json::from_str::<GmailAttachmentBody>(&body)
            .map_err(db_error)?
            .data
    };
    if encoded.len() > MAX_PINNED_FILE_BYTES.div_ceil(3) * 4 + 4 {
        return Err(AuthError {
            error: "file_too_large".into(),
            message: "Email attachment exceeds 20 MB".into(),
        });
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&encoded)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&encoded))
        .map_err(db_error)?;
    if bytes.len() > MAX_PINNED_FILE_BYTES {
        return Err(AuthError {
            error: "file_too_large".into(),
            message: "Email attachment exceeds 20 MB".into(),
        });
    }
    Ok(bytes)
}

#[derive(sqlx::FromRow)]
struct AttachmentPin {
    id: String,
    deleted: bool,
    content: String,
    url: Option<String>,
}

fn email_file_metadata(content: &str) -> Option<serde_json::Value> {
    let metadata: serde_json::Value = serde_json::from_str(content).ok()?;
    (metadata["source"] == "email").then_some(metadata)
}

fn email_file_hash(metadata: &serde_json::Value) -> Option<&str> {
    metadata["sha256"]
        .as_str()
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn email_file_size(metadata: &serde_json::Value) -> Option<usize> {
    usize::try_from(metadata["size_bytes"].as_u64()?).ok()
}

async fn find_matching_pins(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &AuthenticatedUser,
    vault: &str,
    account: &str,
    legacy_id: &str,
    content_id: &str,
    fingerprint: &str,
    size: usize,
) -> Result<Vec<AttachmentPin>, AuthError> {
    // File content can also be plain text (manual pins). Filter in SQL, then
    // parse the metadata in Rust before trusting a fingerprint or byte count.
    let candidates: Vec<AttachmentPin> = sqlx::query_as(
        "SELECT id, deleted, content, url
         FROM vault_pinned_resources
         WHERE vault_id=$1 AND account_id=$2 AND resource_type='file'
           AND (id=$3 OR id=$4 OR content LIKE $5 OR (NOT deleted AND content ~ $6))
         ORDER BY timestamp, id",
    )
    .bind(vault)
    .bind(account)
    .bind(legacy_id)
    .bind(content_id)
    .bind(format!("%{fingerprint}%"))
    .bind(format!(
        r#""size_bytes"[[:space:]]*:[[:space:]]*{size}[[:space:]]*[,}}]"#
    ))
    .fetch_all(&mut **tx)
    .await
    .map_err(db_error)?;

    let mut matched = Vec::new();
    for pin in candidates {
        let metadata = email_file_metadata(&pin.content);
        let hash = metadata.as_ref().and_then(email_file_hash);
        if pin.id == legacy_id || pin.id == content_id || hash == Some(fingerprint) {
            matched.push(pin);
        } else if let (false, None, Some(metadata), Some(url)) =
            (pin.deleted, hash, metadata.as_ref(), pin.url.as_deref())
        {
            // Older imports recorded the byte count but lacked a fingerprint.
            // Verify the saved bytes even when the original message is absent.
            if email_file_size(metadata) == Some(size)
                && private_file_matches(user, vault, url, fingerprint, size).await?
            {
                matched.push(pin);
            }
        }
    }
    Ok(matched)
}

async fn private_file_matches(
    user: &AuthenticatedUser,
    vault: &str,
    url: &str,
    fingerprint: &str,
    size: usize,
) -> Result<bool, AuthError> {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .expect("private file HTTP client")
    });

    // Resolve through the configured private bucket and verify workspace scope
    // instead of requesting the URL stored in the pin.
    let file = resolve_user_image(
        user.clone(),
        Path(vault.to_string()),
        Json(ImageResolveRequest { url: url.into() }),
    )
    .await;
    let Json(file) = match file {
        Ok(file) => file,
        Err(error) if matches!(error.error.as_str(), "invalid_image_url" | "forbidden") => {
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    // Transport errors may contain the signed URL. Return a fixed error and
    // retry on transient failures so an unchecked file doesn't get a new pin.
    let read_error = || AuthError {
        error: "attachment_storage_read_failed".into(),
        message: "Could not check an existing email attachment".into(),
    };
    let mut response = CLIENT
        .get(file.url)
        .send()
        .await
        .map_err(|_| read_error())?;
    match response.status() {
        StatusCode::NOT_FOUND | StatusCode::GONE => return Ok(false),
        status if !status.is_success() => return Err(read_error()),
        _ => {}
    }
    let mut hash = Sha256::new();
    let mut bytes_read = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| read_error())? {
        bytes_read += chunk.len();
        if bytes_read > size {
            return Ok(false);
        }
        hash.update(chunk);
    }
    Ok(bytes_read == size && format!("{:x}", hash.finalize()) == fingerprint)
}

async fn consolidate_pins(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    vault: &str,
    account: &str,
    email: &str,
    matches: Vec<AttachmentPin>,
    metadata: &serde_json::Value,
) -> Result<Vec<String>, AuthError> {
    let now = Utc::now().timestamp();
    let mut events = Vec::new();
    let mut kept = false;
    for pin in matches {
        // Lock each match only after the storage read. If an unpin came in
        // while we were checking bytes, choose the next live copy.
        let active: Option<(String, Option<String>, i64)> = sqlx::query_as(
            "SELECT title, session_id, timestamp FROM vault_pinned_resources
             WHERE id=$1 AND vault_id=$2 AND account_id=$3 AND resource_type='file' AND NOT deleted AND content=$4
               AND url IS NOT DISTINCT FROM $5 FOR UPDATE",
        )
        .bind(&pin.id)
        .bind(vault)
        .bind(account)
        .bind(&pin.content)
        .bind(&pin.url)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db_error)?;
        let Some((title, session_id, timestamp)) = active else {
            continue;
        };
        let duplicate = kept;
        kept = true;
        let existing_metadata = email_file_metadata(&pin.content);
        if !duplicate
            && existing_metadata.as_ref().and_then(email_file_hash) == email_file_hash(metadata)
        {
            continue;
        }
        let mut content = existing_metadata.unwrap_or_else(|| metadata.clone());
        content["sha256"] = metadata["sha256"].clone();
        let content = content.to_string();
        sqlx::query(
            "UPDATE vault_pinned_resources SET deleted=$3, content=$4, updated_at=$5
             WHERE id=$1 AND vault_id=$2",
        )
        .bind(&pin.id)
        .bind(vault)
        .bind(duplicate)
        .bind(&content)
        .bind(now)
        .execute(&mut **tx)
        .await
        .map_err(db_error)?;
        let event = if duplicate {
            serde_json::json!({"type":"pinned_resource", "action":"delete", "id":pin.id})
        } else {
            serde_json::json!({"type":"pinned_resource", "action":"update", "id":pin.id,
                "data":{"account_id":account,"session_id":session_id,"resource_type":"file",
                    "title":title,"content":content,"url":pin.url,"timestamp":timestamp,"updated_at":now}})
        };
        events.push(log_attachment_event(tx, vault, email, event, now).await?);
    }
    Ok(events)
}

fn content_resource_id(vault: &str, account: &str, fingerprint: &str) -> String {
    uuid::Uuid::new_v5(
        &uuid::Uuid::NAMESPACE_URL,
        &serde_json::to_vec(&("email-attachment-sha256", vault, account, fingerprint))
            .expect("string tuple"),
    )
    .to_string()
}

async fn log_attachment_event(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    vault: &str,
    email: &str,
    mut event: serde_json::Value,
    now: i64,
) -> Result<String, AuthError> {
    let seq: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
        .fetch_one(&mut **tx)
        .await
        .map_err(db_error)?;
    event["server_seq"] = seq.into();
    event["server_ts"] = (now * 1000).into();
    let event: SyncMessage = serde_json::from_value(event).map_err(db_error)?;
    let serialized = serde_json::to_string(&event).map_err(db_error)?;
    sqlx::query("INSERT INTO realtime_mutations_log(server_seq,scope_type,scope_id,email,message,created_at) VALUES($1,'vault',$2,$3,$4,$5)")
        .bind(seq).bind(vault).bind(email).bind(&serialized).bind(now*1000)
        .execute(&mut **tx).await.map_err(db_error)?;
    Ok(serialized)
}

async fn broadcast_attachment_event(state: &Arc<AuthState>, vault: &str, serialized: &str) {
    if let Err(error) = state
        .db
        .notify_realtime_broadcast_scope("vault", None, Some(vault), serialized)
        .await
    {
        warn!(%error, "Email attachment saved; clients will recover via sync catch-up");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    #[ignore = "requires a disposable IDA_TEST_DATABASE_URL"]
    async fn attachment_import_consolidates_legacy_pins_and_preserves_unpins() {
        let db = Arc::new(
            crate::db::CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
                .await
                .unwrap(),
        );
        let id = uuid::Uuid::new_v4().to_string();
        let email = format!("attachment-{id}@example.test");
        db.upsert_user_on_login(&email, "Rep", None, "test")
            .await
            .unwrap();
        db.register_vault(
            &id,
            "Attachment test",
            None,
            None,
            &email,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let state = Arc::new(AuthState { db: db.clone() });
        let user = authenticated_user_for_calendar_owner(&state, &email)
            .await
            .unwrap();
        let attachment = EmailAttachment {
            part: "0.1".into(),
            name: "quote.pdf".into(),
            content_type: "application/pdf".into(),
            attachment_id: "provider-file".into(),
            data: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b"test attachment"),
            size: b"test attachment".len(),
        };
        let message: AccountEmailPreview = serde_json::from_value(serde_json::json!({
            "id":"a","thread_id":"a","direction":"incoming","subject":"Quote","from_name":null,
            "from_email":"buyer@customer.test","to_emails":[email],"cc_emails":[],"sent_at":1,
            "body_preview":"Attached","gmail_url":"https://mail.google.com/","body_text":"Attached",
            "original_text":"Attached","attachments":["quote.pdf"],"inline_images":[]
        }))
        .unwrap();
        let pin = resource_id(&id, &id, &email, "a", "0.1");
        // A pre-existing, unfingerprinted private file avoids object-storage
        // traffic while exercising the real import transaction and event log.
        sqlx::query("INSERT INTO vault_pinned_resources(id,owner_email,vault_id,account_id,resource_type,title,content,url,timestamp,updated_at) VALUES($1,$2,$3,$3,'file','Custom title','{}','https://files.test/existing.pdf',1,1)")
            .bind(&pin).bind(&email).bind(&id).execute(db.get_pool()).await.unwrap();
        let scope = [id.clone()];
        let headers = HeaderMap::new();
        db.with_workspace_context(
            &email,
            &scope,
            import_one(&state, &user, &headers, &id, &id, &message, &attachment),
        )
        .await
        .unwrap();
        let (title,content,deleted): (String,String,bool)=sqlx::query_as("SELECT title,content,deleted FROM vault_pinned_resources WHERE id=$1 AND owner_email=$2")
            .bind(&pin).bind(&email).fetch_one(db.get_pool()).await.unwrap();
        assert_eq!(title, "Custom title");
        assert!(!deleted);
        let content: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(
            content["sha256"],
            format!("{:x}", Sha256::digest(b"test attachment"))
        );
        // Replaying the same message does not add a pin.
        db.with_workspace_context(
            &email,
            &scope,
            import_one(&state, &user, &headers, &id, &id, &message, &attachment),
        )
        .await
        .unwrap();

        // The forwarded message can match old pins from unrelated Gmail
        // messages. The mock bucket serves two legacy files of the same size.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let uploads = Arc::new(AtomicUsize::new(0));
        let upload_count = uploads.clone();
        let storage = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/test-bucket/workspace/{vault}/files/{*file}",
                    get(|Path((_, file)): Path<(String, String)>| async move {
                        match file.as_str() {
                            "duplicate.pdf" => (StatusCode::OK, "test attachment"),
                            "revision.pdf" => (StatusCode::OK, "next attachment"),
                            _ => (StatusCode::NOT_FOUND, ""),
                        }
                    })
                    .put(move || async move {
                        upload_count.fetch_add(1, Ordering::Relaxed);
                        StatusCode::OK
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let storage_env = [
            ("TIGRIS_BUCKET", "test-bucket"),
            ("TIGRIS_ENDPOINT", endpoint.as_str()),
            ("TIGRIS_ACCESS_KEY_ID", "test"),
            ("TIGRIS_SECRET_ACCESS_KEY", "test"),
            ("TIGRIS_REGION", "us-east-1"),
        ];
        let prior_env = storage_env.map(|(key, _)| (key, std::env::var_os(key)));
        for (key, value) in storage_env {
            std::env::set_var(key, value);
        }
        let mut legacy = content.clone();
        legacy.as_object_mut().unwrap().remove("sha256");
        let legacy = legacy.to_string();
        let duplicate = format!("{pin}-duplicate");
        let revision = format!("{pin}-revision");
        for (resource, file) in [(&duplicate, "duplicate.pdf"), (&revision, "revision.pdf")] {
            sqlx::query("INSERT INTO vault_pinned_resources(id,owner_email,vault_id,account_id,resource_type,title,content,url,timestamp,updated_at) VALUES($1,$2,$3,$3,'file','quote.pdf',$4,$5,2,2)")
                .bind(resource).bind(&email).bind(&id).bind(&legacy)
                .bind(format!("https://files.test/test-bucket/workspace/{id}/files/{file}"))
                .execute(db.get_pool()).await.unwrap();
        }
        let mut another = message.clone();
        another.id = "b".into();
        db.with_workspace_context(
            &email,
            &scope,
            import_one(&state, &user, &headers, &id, &id, &another, &attachment),
        )
        .await
        .unwrap();
        let active: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM vault_pinned_resources WHERE vault_id=$1 AND NOT deleted ORDER BY id",
        )
        .bind(&id)
        .fetch_all(db.get_pool())
        .await
        .unwrap();
        assert_eq!(active, [pin.clone(), revision.clone()]);
        let mutations: Vec<serde_json::Value> = sqlx::query_scalar(
            "SELECT message::jsonb FROM realtime_mutations_log WHERE scope_id=$1 ORDER BY server_seq",
        )
        .bind(&id)
        .fetch_all(db.get_pool())
        .await
        .unwrap();
        assert!(mutations
            .iter()
            .any(|event| event["id"] == duplicate && event["action"] == "delete"));
        sqlx::query("UPDATE vault_pinned_resources SET deleted=true WHERE id=$1")
            .bind(&pin)
            .execute(db.get_pool())
            .await
            .unwrap();
        db.with_workspace_context(
            &email,
            &scope,
            import_one(&state, &user, &headers, &id, &id, &message, &attachment),
        )
        .await
        .unwrap();
        another.id = "c".into();
        db.with_workspace_context(
            &email,
            &scope,
            import_one(&state, &user, &headers, &id, &id, &another, &attachment),
        )
        .await
        .unwrap();
        let active: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM vault_pinned_resources WHERE vault_id=$1 AND NOT deleted",
        )
        .bind(&id)
        .fetch_all(db.get_pool())
        .await
        .unwrap();
        assert_eq!(active, [revision]);
        assert_eq!(uploads.load(Ordering::Relaxed), 0);

        // Another account gets its own pin, even when two messages with the
        // same attachment arrive concurrently.
        let second_account = format!("{id}-other");
        let (first, second) = tokio::join!(
            db.with_workspace_context(
                &email,
                &scope,
                import_one(
                    &state,
                    &user,
                    &headers,
                    &id,
                    &second_account,
                    &message,
                    &attachment
                ),
            ),
            db.with_workspace_context(
                &email,
                &scope,
                import_one(
                    &state,
                    &user,
                    &headers,
                    &id,
                    &second_account,
                    &another,
                    &attachment
                ),
            ),
        );
        first.unwrap();
        second.unwrap();
        assert_eq!(uploads.load(Ordering::Relaxed), 1);
        let active: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM vault_pinned_resources WHERE vault_id=$1 AND account_id=$2 AND NOT deleted",
        )
        .bind(&id)
        .bind(&second_account)
        .fetch_all(db.get_pool())
        .await
        .unwrap();
        assert_eq!(
            active,
            [content_resource_id(
                &id,
                &second_account,
                content["sha256"].as_str().unwrap()
            )]
        );
        for (key, value) in prior_env {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        storage.abort();
        sqlx::query("DELETE FROM vaults WHERE vault_id=$1")
            .bind(&id)
            .execute(db.get_pool())
            .await
            .unwrap();
        sqlx::query("DELETE FROM users WHERE email=$1")
            .bind(&email)
            .execute(db.get_pool())
            .await
            .unwrap();
    }

    #[test]
    fn filters_inline_signatures_and_keeps_explicit_files_and_nested_data() {
        let payload: GmailMessagePart = serde_json::from_value(serde_json::json!({"parts":[
            {"filename":"logo.png","mimeType":"image/png","body":{"attachmentId":"a"}},
            {"filename":"image001.png","mimeType":"image/png","headers":[{"name":"Content-ID","value":"<sig>"}],"body":{"attachmentId":"b"}},
            {"parts":[{"filename":"proposal.pdf","mimeType":"application/pdf","body":{"attachmentId":"c","size":42}},
                {"filename":"terms.txt","mimeType":"text/plain","body":{"data":"SGk"}}]},
            {"filename":"logo-design.png","mimeType":"image/png","headers":[{"name":"Content-Disposition","value":"attachment; filename=logo-design.png"}],"body":{"attachmentId":"d"}},
            {"filename":"screenshot.png","mimeType":"image/png","body":{"attachmentId":"e"}}
        ]})).unwrap();
        let files = collect(&payload);
        assert_eq!(
            files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
            vec![
                "proposal.pdf",
                "terms.txt",
                "logo-design.png",
                "screenshot.png"
            ]
        );
        assert_eq!(files[0].size, 42);
        assert_ne!(files[0].part, files[1].part);
    }

    #[test]
    fn filters_outlook_signature_artifacts_without_dropping_real_files() {
        let payload: GmailMessagePart = serde_json::from_value(serde_json::json!({"parts":[
            {"filename":"image001.png","mimeType":"image/png","body":{"attachmentId":"a","size":2048}},
            {"filename":"social-icon.gif","mimeType":"image/gif","body":{"attachmentId":"b"}},
            {"filename":"signature.png","mimeType":"image/png","headers":[
                {"name":"Content-Disposition","value":"attachment"},
                {"name":"Content-ID","value":"<signature>"}],"body":{"attachmentId":"c"}},
            {"filename":"image002.png","mimeType":"image/png","body":{"attachmentId":"d","size":200000}},
            {"filename":"image003.png","mimeType":"image/png","headers":[
                {"name":"Content-Disposition","value":"attachment"}],"body":{"attachmentId":"e","size":2048}},
            {"filename":"social-icon.pdf","mimeType":"application/pdf","body":{"attachmentId":"f"}}
        ]})).unwrap();
        assert_eq!(
            collect(&payload)
                .iter()
                .map(|file| file.name.as_str())
                .collect::<Vec<_>>(),
            vec!["image002.png", "image003.png", "social-icon.pdf"]
        );
    }

    #[test]
    fn identical_bytes_share_an_account_pin_but_revisions_do_not() {
        // The same bytes can arrive with padded or unpadded provider data,
        // different filenames, MIME positions, message IDs, or mailboxes.
        let fingerprint = |encoded: &str| {
            let bytes = base64::engine::general_purpose::URL_SAFE
                .decode(encoded)
                .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded))
                .unwrap();
            format!("{:x}", Sha256::digest(bytes))
        };
        let first = fingerprint("SGk=");
        let repeated = fingerprint("SGk");
        assert_eq!(
            content_resource_id("v", "a", &first),
            content_resource_id("v", "a", &repeated)
        );
        assert_ne!(
            content_resource_id("v", "a", &first),
            content_resource_id("v", "a", &fingerprint("SGkh"))
        );
        assert_ne!(
            content_resource_id("v", "a", &first),
            content_resource_id("v", "b", &first)
        );
        assert_ne!(
            content_resource_id("v", "a", &first),
            content_resource_id("other", "a", &first)
        );
    }

    #[test]
    fn archive_retains_names_without_provider_payloads_or_stale_import_errors() {
        let message: GmailMessage = serde_json::from_value(serde_json::json!({
            "id":"abc", "threadId":"def", "payload":{"parts":[{
                "filename":"proposal.pdf", "mimeType":"application/pdf",
                "body":{"data":"c2VjcmV0LWJ5dGVz", "attachmentId":"private-provider-id"}
            }]}
        }))
        .unwrap();
        let mut preview = account_email_message(&message, "rep@ida.test", &[], true);
        assert_eq!(preview.pending_attachments.len(), 1);
        preview.attachment_import_error = Some("Retry".into());
        let serialized = serde_json::to_string(&preview).unwrap();
        assert!(!serialized.contains("c2VjcmV0LWJ5dGVz"));
        assert!(!serialized.contains("private-provider-id"));
        let saved: AccountEmailPreview = serde_json::from_str(&serialized).unwrap();
        assert_eq!(saved.attachments, vec!["proposal.pdf"]);
        assert!(saved.pending_attachments.is_empty());
        assert!(saved.attachment_import_error.is_none());
    }

    #[test]
    fn spreadsheet_attachments_survive_inline_disposition_and_signature_names() {
        let payload: GmailMessagePart = serde_json::from_value(serde_json::json!({"parts":[
            {"filename":"High volume tables.xls", "mimeType":"application/vnd.ms-excel",
             "headers":[{"name":"Content-Disposition","value":"inline"},{"name":"Content-ID","value":"<tables>"}],
             "body":{"attachmentId":"spreadsheet", "size":24576}},
            {"filename":"signature.xlsx", "mimeType":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
             "body":{"attachmentId":"workbook", "size":4096}}
        ]})).unwrap();
        let files = collect(&payload);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].name, "High volume tables.xls");
        assert_eq!(files[0].attachment_id, "spreadsheet");
        assert_eq!(files[1].name, "signature.xlsx");
    }

    #[test]
    fn stable_identity_scopes_mailbox_account_and_mime_part() {
        let id = resource_id("v", "a", "Rep@Example.test", "m", "0.1");
        assert_eq!(id, resource_id("v", "a", "rep@example.test", "m", "0.1"));
        for other in [
            resource_id("v", "b", "rep@example.test", "m", "0.1"),
            resource_id("v", "a", "other@example.test", "m", "0.1"),
            resource_id("v", "a", "rep@example.test", "m", "0.2"),
        ] {
            assert_ne!(id, other);
        }
    }
}
