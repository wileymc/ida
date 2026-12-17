use super::*;
use crate::db::CloudDB;

/// Continue Gmail discovery and saved history independently. Legacy Gmail page
/// tokens remain accepted by the endpoint for already-running clients.
#[derive(Default, Serialize, Deserialize)]
pub(super) struct EmailPageCursor {
    pub gmail: Option<String>,
    pub gmail_done: bool,
    pub saved_before: Option<(i64, String)>,
    pub saved_done: bool,
}

impl EmailPageCursor {
    pub fn decode(token: Option<&str>) -> Result<Self, AuthError> {
        let Some(token) = token else {
            return Ok(Self::default());
        };
        let invalid = || AuthError {
            error: "invalid_request".into(),
            message: "Invalid email page token".into(),
        };
        if token.len() > 8192 {
            return Err(invalid());
        }
        if let Some(encoded) = token.strip_prefix("ida:") {
            let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .map_err(|_| invalid())?;
            serde_json::from_slice(&bytes).map_err(|_| invalid())
        } else if token.len() <= 2048 {
            Ok(Self {
                gmail: Some(token.to_string()),
                ..Self::default()
            })
        } else {
            Err(invalid())
        }
    }

    pub(super) fn encode(&self) -> Result<Option<String>, AuthError> {
        if self.gmail_done && self.saved_done {
            return Ok(None);
        }
        let bytes = serde_json::to_vec(self).map_err(db_error)?;
        Ok(Some(format!(
            "ida:{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        )))
    }
}

fn merge_saved_messages(
    live: Vec<AccountEmailPreview>,
    saved: Vec<AccountEmailPreview>,
) -> Vec<AccountEmailPreview> {
    let mut by_id = live
        .into_iter()
        .map(|message| (message.id.clone(), message))
        .collect::<HashMap<_, _>>();
    // The first saved full copy is authoritative even if the provider changes.
    for mut message in saved {
        message.attachment_import_error = by_id
            .get(&message.id)
            .and_then(|live| live.attachment_import_error.clone());
        by_id.insert(message.id.clone(), message);
    }
    let mut messages = by_id.into_values().collect::<Vec<_>>();
    messages.sort_by(|a, b| b.sent_at.cmp(&a.sent_at).then_with(|| b.id.cmp(&a.id)));
    messages
}

fn matching_thread_ids<'a>(
    messages: impl Iterator<Item = &'a AccountEmailPreview>,
    matchers: &[String],
) -> HashSet<String> {
    messages
        .filter(|message| {
            std::iter::once(&message.from_email)
                .chain(&message.to_emails)
                .chain(&message.cc_emails)
                .any(|address| address_matches_account_email(address, matchers))
        })
        .map(|message| message.thread_id.clone())
        .collect()
}

pub(super) async fn matching_saved_page(
    db: &CloudDB,
    vault_id: &str,
    account_id: &str,
    mailbox: &str,
    matchers: &[String],
    before: Option<(i64, String)>,
) -> Result<(Vec<AccountEmailPreview>, Option<(i64, String)>), AuthError> {
    search_saved_page(db, vault_id, account_id, mailbox, matchers, before, "").await
}

pub(super) async fn search_saved_page(
    db: &CloudDB,
    vault_id: &str,
    account_id: &str,
    mailbox: &str,
    matchers: &[String],
    mut before: Option<(i64, String)>,
    phrase: &str,
) -> Result<(Vec<AccountEmailPreview>, Option<(i64, String)>), AuthError> {
    if matchers.is_empty() {
        return Ok((vec![], None));
    }
    loop {
        let (mut messages, next) = db
            .search_archived_email_page(vault_id, account_id, mailbox, before.as_ref(), phrase)
            .await
            .map_err(db_error)?;
        let matching = matching_thread_ids(messages.iter(), matchers);
        messages.retain(|message| matching.contains(&message.thread_id));
        if !messages.is_empty() || next.is_none() {
            return Ok((messages, next));
        }
        before = next;
    }
}

pub(super) async fn save_and_merge_page(
    db: &CloudDB,
    vault_id: &str,
    account_id: &str,
    mailbox: &str,
    matchers: &[String],
    mut cursor: EmailPageCursor,
    live: Result<AccountEmailPage, AuthError>,
) -> Result<AccountEmailPage, AuthError> {
    let (mut result, failure) = match live {
        Ok(page) => (page, None),
        Err(error) => (
            AccountEmailPage {
                messages: vec![],
                next_page_token: None,
                failed_thread_ids: vec![],
                sync_error: None,
            },
            Some(error),
        ),
    };
    db.archive_account_emails(vault_id, account_id, mailbox, &result.messages)
        .await
        .map_err(db_error)?;
    // A partially deleted thread must include previously saved messages even
    // when its position in the saved-history pages has changed.
    let mut thread_ids = result
        .messages
        .iter()
        .map(|message| message.thread_id.clone())
        .collect::<Vec<_>>();
    thread_ids.extend(result.failed_thread_ids.iter().cloned());
    let saved_threads = db
        .archived_email_threads(vault_id, account_id, mailbox, &thread_ids)
        .await
        .map_err(db_error)?;
    let (saved_page, next_saved) = if cursor.saved_done {
        (vec![], None)
    } else {
        matching_saved_page(
            db,
            vault_id,
            account_id,
            mailbox,
            matchers,
            cursor.saved_before,
        )
        .await?
    };
    result.messages = merge_matching_threads(
        result.messages,
        saved_threads.into_iter().chain(saved_page).collect(),
        matchers,
    );
    if let Some(error) = failure {
        // Keep provider errors out of the payload; the UI only needs reconnect
        // versus temporary failure. A manual refresh retries Gmail from page one.
        result.sync_error = Some(error.error);
    }
    cursor.gmail = result.next_page_token.take();
    cursor.gmail_done = cursor.gmail.is_none();
    cursor.saved_done = next_saved.is_none();
    cursor.saved_before = next_saved;
    result.next_page_token = cursor.encode()?;
    Ok(result)
}

pub(super) fn merge_matching_threads(
    live: Vec<AccountEmailPreview>,
    saved: Vec<AccountEmailPreview>,
    matchers: &[String],
) -> Vec<AccountEmailPreview> {
    // Keep the verified live participants as evidence even when the durable
    // copy of that same message has older headers.
    let matching = matching_thread_ids(live.iter().chain(&saved), matchers);
    let mut merged = merge_saved_messages(live, saved);
    merged.retain(|message| matching.contains(&message.thread_id));
    for message in &mut merged {
        message.direction = if address_matches_account_email(&message.from_email, matchers) {
            "incoming"
        } else {
            "outgoing"
        }
        .into();
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, thread: &str, time: i64) -> AccountEmailPreview {
        AccountEmailPreview {
            id: id.into(),
            thread_id: thread.into(),
            direction: "incoming".into(),
            subject: "Saved conversation".into(),
            from_name: Some("Buyer".into()),
            from_email: "buyer@example.test".into(),
            to_emails: vec!["rep@ida.test".into()],
            cc_emails: vec![],
            sent_at: time,
            body_preview: "Original message".into(),
            body_text: Some("Original message".into()),
            body_markdown: None,
            original_text: Some("Original message\nQuoted history".into()),
            gmail_url: gmail_message_url("rep@ida.test", id),
            attachments: vec!["proposal.pdf".into()],
            pending_attachments: vec![],
            attachment_import_error: None,
            inline_images: vec![],
        }
    }

    fn page(messages: Vec<AccountEmailPreview>) -> Result<AccountEmailPage, AuthError> {
        Ok(AccountEmailPage {
            messages,
            next_page_token: None,
            failed_thread_ids: vec![],
            sync_error: None,
        })
    }

    #[test]
    fn saved_copy_wins_without_duplicates_and_keeps_new_replies() {
        let saved = message("a", "aa", 1);
        let mut changed = saved.clone();
        changed.body_text = Some("Changed upstream".into());
        assert_eq!(
            merge_saved_messages(vec![changed, message("b", "aa", 2)], vec![saved.clone()]),
            vec![message("b", "aa", 2), saved]
        );
    }

    #[test]
    fn saved_threads_require_a_current_account_participant() {
        let matching = message("a", "aa", 1);
        let mut follow_up = message("b", "aa", 2);
        follow_up.from_email = "teammate@ida.test".into();
        follow_up.direction = "outgoing".into();
        let mut unrelated = message("c", "cc", 3);
        unrelated.from_email = "buyer@brightview.test".into();
        let mut other_internal_reply = follow_up.clone();
        other_internal_reply.id = "d".into();
        other_internal_reply.thread_id = "cc".into();
        let saved = vec![
            matching.clone(),
            follow_up.clone(),
            unrelated,
            other_internal_reply,
        ];
        let matchers = vec!["example.test".into()];
        assert_eq!(
            merge_matching_threads(vec![], saved.clone(), &matchers),
            vec![follow_up, matching]
        );
        assert!(merge_matching_threads(vec![], saved, &[]).is_empty());
    }

    #[test]
    fn cursor_round_trip_and_invalid_input() {
        let cursor = EmailPageCursor {
            gmail: Some("google-next".into()),
            saved_before: Some((42, "aa".into())),
            ..Default::default()
        };
        let decoded = EmailPageCursor::decode(cursor.encode().unwrap().as_deref()).unwrap();
        assert_eq!(decoded.gmail, cursor.gmail);
        assert_eq!(decoded.saved_before, cursor.saved_before);
        assert!(!decoded.saved_done);
        assert_eq!(
            EmailPageCursor::decode(Some("legacy-token"))
                .unwrap()
                .gmail
                .as_deref(),
            Some("legacy-token")
        );
        assert!(EmailPageCursor::decode(Some("ida:garbage")).is_err());
        assert!(EmailPageCursor::decode(Some(&"x".repeat(8193))).is_err());
        assert!(EmailPageCursor {
            gmail_done: true,
            saved_done: true,
            ..Default::default()
        }
        .encode()
        .unwrap()
        .is_none());
    }

    #[tokio::test]
    #[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
    async fn durable_history_survives_deletion_refresh_restart_and_gmail_failure() {
        let url = std::env::var("IDA_TEST_DATABASE_URL").expect("Use a disposable database");
        let db = CloudDB::new(&url).await.unwrap();
        let vault = uuid::Uuid::new_v4().to_string();
        let account = uuid::Uuid::new_v4().to_string();
        let mailbox = "rep@ida.test";
        db.upsert_user_on_login(mailbox, "Rep", None, "test")
            .await
            .unwrap();
        db.register_vault(
            &vault,
            "Email archive test",
            None,
            None,
            mailbox,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        sqlx::query("INSERT INTO vault_accounts (id, owner_email, vault_id, name, domain, created_at, updated_at, deleted) VALUES ($1, $2, $3, 'Archive account', 'example.test', 1, 1, false)")
            .bind(&account).bind(mailbox).bind(&vault).execute(db.get_pool()).await.unwrap();
        sqlx::query("INSERT INTO workspace_features (vault_id, account_email_enabled, updated_at, updated_by) VALUES ($1, true, 1, $2)")
            .bind(&vault).bind(mailbox).execute(db.get_pool()).await.unwrap();

        let mut originals = (1..=10)
            .map(|i| message(&format!("{i:x}"), &format!("{i:x}"), i))
            .collect::<Vec<_>>();
        let matchers = vec!["example.test".into()];
        save_and_merge_page(
            &db,
            &vault,
            &account,
            mailbox,
            &matchers,
            Default::default(),
            page(originals.clone()),
        )
        .await
        .unwrap();
        let mut invitation = message("c", "1", 2);
        invitation.body_markdown = Some(
            "You have been invited by Alex to attend an event named Customer sync.\n| ## When | Tuesday, noon | ## Guests | Alex |"
                .into(),
        );
        db.archive_account_emails(&vault, &account, mailbox, &[invitation.clone()])
            .await
            .unwrap();
        // Reimporting cannot duplicate or overwrite an already saved message.
        let mut changed = originals[0].clone();
        changed.body_text = Some("Changed upstream".into());
        db.archive_account_emails(&vault, &account, mailbox, &[changed])
            .await
            .unwrap();
        // A refresh can enrich legacy messages without replacing their text.
        let mut enriched = originals[1].clone();
        enriched.body_markdown = Some("**Original** message".into());
        db.archive_account_emails(&vault, &account, mailbox, &[enriched.clone()])
            .await
            .unwrap();
        originals[1] = enriched.clone();
        enriched.body_markdown = Some("Changed formatting upstream".into());
        db.archive_account_emails(&vault, &account, mailbox, &[enriched])
            .await
            .unwrap();
        let saved = db
            .archived_email_threads(&vault, &account, mailbox, &["2".into()])
            .await
            .unwrap();
        assert_eq!(saved, vec![originals[1].clone()]);
        // Changed text cannot add mismatched Markdown to an immutable copy.
        let mut changed = originals[0].clone();
        changed.body_text = Some("Changed upstream".into());
        changed.body_markdown = Some("**Changed** upstream".into());
        db.archive_account_emails(&vault, &account, mailbox, &[changed])
            .await
            .unwrap();
        // A reply arrives after the original disappears from the live thread.
        let reply = message("b", "1", 11);
        let updated = save_and_merge_page(
            &db,
            &vault,
            &account,
            mailbox,
            &matchers,
            Default::default(),
            page(vec![reply.clone()]),
        )
        .await
        .unwrap();
        assert!(updated.messages.contains(&originals[0]));
        assert!(updated.messages.contains(&reply));
        assert!(!updated.messages.contains(&invitation));
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM account_email_archive WHERE vault_id = $1")
                .bind(&vault)
                .fetch_one(db.get_pool())
                .await
                .unwrap();
        assert_eq!(count, 12);

        // Simulate an archive written before Gmail links selected the owning mailbox.
        sqlx::query(
            "UPDATE account_email_archive SET message = jsonb_set(message, '{gmail_url}',
             to_jsonb('https://mail.google.com/mail/u/0/#all/1'::text))
             WHERE vault_id = $1 AND account_id = $2 AND mailbox_email = $3 AND message_id = '1'",
        )
        .bind(&vault)
        .bind(&account)
        .bind(mailbox)
        .execute(db.get_pool())
        .await
        .unwrap();
        // A new pool/process has no in-memory email state. Gmail now lists nothing.
        db.get_pool().close().await;
        let reopened = CloudDB::new(&url).await.unwrap();
        let first = save_and_merge_page(
            &reopened,
            &vault,
            &account,
            mailbox,
            &matchers,
            Default::default(),
            page(vec![]),
        )
        .await
        .unwrap();
        let next = EmailPageCursor::decode(first.next_page_token.as_deref()).unwrap();
        let second = save_and_merge_page(
            &reopened,
            &vault,
            &account,
            mailbox,
            &matchers,
            next,
            page(vec![]),
        )
        .await
        .unwrap();
        assert!(second.next_page_token.is_none());
        let restored = merge_saved_messages(first.messages, second.messages);
        assert_eq!(restored.len(), 11);
        for original in &originals {
            assert!(restored.contains(original));
        }

        let offline = save_and_merge_page(
            &reopened,
            &vault,
            &account,
            mailbox,
            &matchers,
            Default::default(),
            Err(AuthError {
                error: "missing_auth".into(),
                message: "Reconnect".into(),
            }),
        )
        .await
        .unwrap();
        assert!(!offline.messages.is_empty());
        assert_eq!(offline.sync_error.as_deref(), Some("missing_auth"));

        // Scope isolation, including PostgreSQL's restrictive mailbox policy.
        for (v, a, m) in [
            (&vault[..], &account[..], "other@ida.test"),
            (&vault[..], "other", mailbox),
            ("other", &account[..], mailbox),
        ] {
            assert!(reopened
                .archived_email_page(v, a, m, None)
                .await
                .unwrap()
                .0
                .is_empty());
        }
        let hidden = reopened
            .with_workspace_context(
                "other@ida.test",
                &[vault.clone()],
                reopened.archived_email_page(&vault, &account, mailbox, None),
            )
            .await
            .unwrap();
        assert!(hidden.0.is_empty());
        let visible = reopened
            .with_workspace_context(
                mailbox,
                &[vault.clone()],
                reopened.archived_email_page(&vault, &account, mailbox, None),
            )
            .await
            .unwrap();
        assert!(!visible.0.is_empty());

        // The actual route can read matching history without a Google token.
        let state = Arc::new(AuthState {
            db: Arc::new(reopened),
        });
        let user = AuthenticatedUser {
            email: mailbox.into(),
            name: "Rep".into(),
            username: None,
            role: None,
            picture: None,
            org_ids: vec![],
            writable_orgs: vec![],
        };
        let query = || GmailAccountEmailPageQuery {
            vault_id: vault.clone(),
            account_identifier: account.clone(),
            page_token: None,
        };
        let response = gmail_account_email_page(
            State(state.clone()),
            user.clone(),
            HeaderMap::new(),
            Query(query()),
        )
        .await
        .unwrap()
        .into_response();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!payload["messages"].as_array().unwrap().is_empty());
        assert!(payload["sync_error"].is_string());
        let legacy = gmail_account_emails(
            State(state.clone()),
            user.clone(),
            HeaderMap::new(),
            Query(GmailAccountEmailsQuery {
                vault_id: vault.clone(),
                account_identifier: account.clone(),
                thread_id: Some("1".into()),
                max_results: None,
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(legacy, vec![reply, originals[0].clone()]);

        // Old misattributions can fill the newest saved page. The route must
        // skip them and still return the older, correctly attributed history.
        let wrong_threads = (16..=24)
            .map(|i| {
                let id = format!("{i:x}");
                let mut wrong = message(&id, &id, i);
                wrong.from_email = "buyer@brightview.test".into();
                wrong
            })
            .collect::<Vec<_>>();
        state
            .db
            .archive_account_emails(&vault, &account, mailbox, &wrong_threads)
            .await
            .unwrap();
        let (saved, next) =
            matching_saved_page(&state.db, &vault, &account, mailbox, &matchers, None)
                .await
                .unwrap();
        assert_eq!(saved.len(), 8);
        assert!(saved
            .iter()
            .all(|message| message.from_email == "buyer@example.test"));
        assert!(next.is_some());
        let result = gmail_account_emails(
            State(state.clone()),
            user.clone(),
            HeaderMap::new(),
            Query(GmailAccountEmailsQuery {
                vault_id: vault.clone(),
                account_identifier: account.clone(),
                thread_id: Some("10".into()),
                max_results: None,
            }),
        )
        .await;
        assert!(result.is_err());

        sqlx::query("UPDATE vault_accounts SET domain = NULL WHERE id = $1 AND vault_id = $2")
            .bind(&account)
            .bind(&vault)
            .execute(state.db.get_pool())
            .await
            .unwrap();
        let response = gmail_account_email_page(
            State(state.clone()),
            user.clone(),
            HeaderMap::new(),
            Query(query()),
        )
        .await
        .unwrap()
        .into_response();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["messages"], serde_json::json!([]));

        let mut outsider = user.clone();
        outsider.email = "outsider@ida.test".into();
        let result = gmail_account_email_page(
            State(state.clone()),
            outsider,
            HeaderMap::new(),
            Query(query()),
        )
        .await;
        assert!(matches!(result, Err(AuthError { error, .. }) if error == "forbidden"));
        sqlx::query(
            "UPDATE workspace_features SET account_email_enabled = false WHERE vault_id = $1",
        )
        .bind(&vault)
        .execute(state.db.get_pool())
        .await
        .unwrap();
        let result =
            gmail_account_email_page(State(state.clone()), user, HeaderMap::new(), Query(query()))
                .await;
        assert!(matches!(result, Err(AuthError { error, .. }) if error == "feature_disabled"));
        // Feature disablement hides rather than destroys history.
        assert!(!state
            .db
            .archived_email_page(&vault, &account, mailbox, None)
            .await
            .unwrap()
            .0
            .is_empty());
        sqlx::query("DELETE FROM vaults WHERE vault_id = $1")
            .bind(&vault)
            .execute(state.db.get_pool())
            .await
            .unwrap();
        assert!(state
            .db
            .archived_email_page(&vault, &account, mailbox, None)
            .await
            .unwrap()
            .0
            .is_empty());
    }
}
