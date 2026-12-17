//! Read-only agent access to the same verified conversations as the account inbox.
use super::*;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub(crate) struct EmailQuery {
    account_id: String,
    #[serde(default)]
    query: String,
    page_token: Option<String>,
    thread_id: Option<String>,
    #[serde(default)]
    text_offset: usize,
}

/// Character cursors stay valid across non-ASCII names and message bodies.
pub(crate) fn text_page(text: &str, offset: usize, limit: usize) -> (String, Option<usize>) {
    let mut chars = text.chars().skip(offset);
    let page: String = chars.by_ref().take(limit).collect();
    (page, chars.next().map(|_| offset + limit))
}

pub(crate) async fn search(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    vault: &str,
    q: EmailQuery,
) -> Result<Value, AuthError> {
    let (account, matchers) = authorized_email_account(state, user, vault, &q.account_id).await?;
    let workspace = [vault.to_owned()];
    state
        .db
        .with_workspace_context(
            &user.email,
            &workspace,
            search_verified(state, user, headers, vault, &account, &matchers, q),
        )
        .await
}

async fn search_verified(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    vault: &str,
    account: &str,
    matchers: &[String],
    q: EmailQuery,
) -> Result<Value, AuthError> {
    let phrase = q.query.trim();
    if phrase.len() > 256 {
        return Err(AuthError {
            error: "invalid_request".into(),
            message: "Email search phrase is too long".into(),
        });
    }
    if matchers.is_empty() {
        return Ok(
            json!({"account_id": account, "threads": [], "coverage": "No linked external addresses or domains for this account."}),
        );
    }
    if let Some(thread) = q.thread_id.as_deref() {
        if thread.is_empty() || thread.len() > 128 || !thread.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(AuthError {
                error: "invalid_request".into(),
                message: "Invalid email thread ID".into(),
            });
        }
        let thread_ids = [thread.to_owned()];
        let (live, saved) = tokio::join!(
            fetch_account_email_thread(state, headers, thread, &user.email, matchers),
            state
                .db
                .archived_email_threads(vault, account, &user.email, &thread_ids)
        );
        let (live, failure) = match live {
            Ok(messages) => (messages, None),
            Err(error) => (vec![], Some(error.error)),
        };
        let mut messages =
            archive::merge_matching_threads(live, saved.map_err(db_error)?, matchers);
        messages.reverse();
        let content = messages
            .iter()
            .map(|m| {
                json!({
                    "sent_at": m.sent_at, "from": m.from_email, "from_name": m.from_name,
                    "to": m.to_emails, "cc": m.cc_emails, "subject": m.subject,
                    "url": m.gmail_url, "body": m.body_text.as_deref().unwrap_or(&m.body_preview),
                    "preview_only": m.body_text.is_none(), "attachment_names": m.attachments,
                })
                .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n");
        let (text, next) = text_page(&content, q.text_offset, 12000);
        return Ok(
            json!({"account_id": account, "thread_id": thread, "message_count": messages.len(),
            "text": text, "next_text_offset": next, "live_error": failure}),
        );
    }

    let mut cursor = EmailPageCursor::decode(q.page_token.as_deref())?;
    let live_request = async {
        if cursor.gmail_done {
            return Ok(None);
        }
        fetch_account_email_page(
            state,
            headers,
            &user.email,
            matchers,
            cursor.gmail.as_deref(),
            phrase,
        )
        .await
        .map(Some)
    };
    let saved_request = async {
        if cursor.saved_done {
            return Ok((vec![], None));
        }
        archive::search_saved_page(
            &state.db,
            vault,
            account,
            &user.email,
            matchers,
            cursor.saved_before.clone(),
            phrase,
        )
        .await
    };
    let (live, saved) = tokio::join!(live_request, saved_request);
    let (saved, before) = saved?;
    let (mut messages, mut failure, mut failed_threads) = (vec![], None, 0);
    cursor.gmail = None;
    match live {
        Ok(Some(page)) => {
            messages = page.messages;
            cursor.gmail = page.next_page_token;
            failed_threads = page.failed_thread_ids.len();
        }
        Err(error) => failure = Some(error.error),
        Ok(None) => {}
    }
    cursor.gmail_done = cursor.gmail.is_none();
    cursor.saved_done = before.is_none();
    cursor.saved_before = before;
    let messages = archive::merge_matching_threads(messages, saved, matchers);
    Ok(
        json!({"account_id": account, "threads": thread_hits(&messages, phrase),
        "next_page_token": cursor.encode()?, "live_error": failure, "failed_threads": failed_threads}),
    )
}

fn thread_hits(messages: &[AccountEmailPreview], phrase: &str) -> Vec<Value> {
    // Messages are newest-first. Show one representative hit per thread,
    // preferring an actual matching message over a subsequent reply.
    let phrase = phrase.to_lowercase();
    let mut threads = Vec::new();
    let mut seen = HashSet::new();
    for message in messages {
        if !seen.insert(&message.thread_id) {
            continue;
        }
        let matching = messages
            .iter()
            .filter(|m| m.thread_id == message.thread_id)
            .find(|m| {
                let body = m.body_text.as_deref().unwrap_or(&m.body_preview);
                [
                    m.subject.as_str(),
                    &m.from_email,
                    m.from_name.as_deref().unwrap_or(""),
                    body,
                ]
                .into_iter()
                .chain(m.to_emails.iter().chain(&m.cc_emails).map(String::as_str))
                .any(|text| text.to_lowercase().contains(&phrase))
            })
            .unwrap_or(message);
        let body = matching
            .body_text
            .as_deref()
            .unwrap_or(&matching.body_preview);
        let lower = body.to_lowercase();
        let start = lower
            .find(&phrase)
            .map(|i| lower[..i].chars().count().saturating_sub(120))
            .unwrap_or(0);
        threads.push(json!({"thread_id": matching.thread_id, "subject": matching.subject, "from": matching.from_email,
            "sent_at": matching.sent_at, "url": matching.gmail_url, "excerpt": text_page(body, start, 700).0}));
    }
    threads
}
