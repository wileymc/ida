use super::*;
use crate::oauth::{gmail_message_url, AccountEmailPreview};

impl CloudDB {
    /// Save the first complete copy; refreshes may add missing Markdown when
    /// the source text still matches, but never replace saved history.
    /// Gmail IDs are mailbox-local, so every operation also scopes the mailbox.
    pub async fn archive_account_emails(
        &self,
        vault_id: &str,
        account_id: &str,
        mailbox: &str,
        messages: &[AccountEmailPreview],
    ) -> Result<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for message in messages {
            sqlx::query(
                "INSERT INTO account_email_archive
                 (vault_id, account_id, mailbox_email, message_id, thread_id, sent_at, imported_at, message)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
                 ON CONFLICT (vault_id, account_id, mailbox_email, message_id) DO UPDATE
                 SET message = CASE
                   WHEN account_email_archive.message->>'body_text' IS NULL
                   THEN EXCLUDED.message
                   ELSE jsonb_set(account_email_archive.message, '{body_markdown}', EXCLUDED.message->'body_markdown')
                 END
                 WHERE (account_email_archive.message->>'body_text' IS NULL
                   AND EXCLUDED.message->>'body_text' IS NOT NULL)
                    OR (account_email_archive.message->>'body_markdown' IS NULL
                        AND EXCLUDED.message->>'body_markdown' IS NOT NULL
                        AND account_email_archive.message->>'body_text' = EXCLUDED.message->>'body_text')",
            )
            .bind(vault_id.trim())
            .bind(account_id)
            .bind(mailbox.trim().to_ascii_lowercase())
            .bind(&message.id)
            .bind(&message.thread_id)
            .bind(message.sent_at)
            .bind(Utc::now().timestamp())
            .bind(serde_json::to_string(message)?)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn archived_email_threads(
        &self,
        vault_id: &str,
        account_id: &str,
        mailbox: &str,
        threads: &[String],
    ) -> Result<Vec<AccountEmailPreview>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT message::text FROM account_email_archive
             WHERE vault_id = $1 AND account_id = $2 AND mailbox_email = $3
               AND thread_id = ANY($4)
             ORDER BY sent_at DESC, message_id DESC",
        )
        .bind(vault_id.trim())
        .bind(account_id)
        .bind(mailbox.trim().to_ascii_lowercase())
        .bind(threads)
        .fetch_all(&self.pool)
        .await?;
        let mut messages: Vec<AccountEmailPreview> = rows
            .into_iter()
            .map(|row| {
                let mut message: AccountEmailPreview = serde_json::from_str(&row)?;
                // Older snapshots point at whichever Google account occupies slot zero.
                message.gmail_url = gmail_message_url(mailbox, &message.id);
                Ok(message)
            })
            .collect::<Result<_>>()?;
        messages.retain(|message| !message.is_google_calendar_notification());
        Ok(messages)
    }

    /// Keyset pagination keeps saved conversations reachable when Gmail removes
    /// messages or pages change. Fetch one extra thread to detect the end.
    pub async fn archived_email_page(
        &self,
        vault_id: &str,
        account_id: &str,
        mailbox: &str,
        before: Option<&(i64, String)>,
    ) -> Result<(Vec<AccountEmailPreview>, Option<(i64, String)>)> {
        self.search_archived_email_page(vault_id, account_id, mailbox, before, "")
            .await
    }

    pub(crate) async fn search_archived_email_page(
        &self,
        vault_id: &str,
        account_id: &str,
        mailbox: &str,
        before: Option<&(i64, String)>,
        phrase: &str,
    ) -> Result<(Vec<AccountEmailPreview>, Option<(i64, String)>)> {
        let mut threads: Vec<(i64, String)> = sqlx::query_as(
            "SELECT MAX(sent_at) AS latest, thread_id FROM account_email_archive
             WHERE vault_id = $1 AND account_id = $2 AND mailbox_email = $3
             GROUP BY thread_id
             HAVING ($4::bigint IS NULL OR (MAX(sent_at), thread_id) < ($4, $5))
                AND ($6 = '' OR bool_or(strpos(lower(concat_ws(' ', message->>'subject',
                       message->>'from_name', message->>'from_email', message->>'to_emails',
                       message->>'cc_emails', coalesce(message->>'body_text', message->>'body_preview'))),
                       lower($6)) > 0))
             ORDER BY latest DESC, thread_id DESC LIMIT 9",
        )
        .bind(vault_id.trim())
        .bind(account_id)
        .bind(mailbox.trim().to_ascii_lowercase())
        .bind(before.map(|value| value.0))
        .bind(before.map(|value| value.1.as_str()))
        .bind(phrase)
        .fetch_all(&self.pool)
        .await?;
        let more = threads.len() > 8;
        threads.truncate(8);
        let next = more.then(|| threads.last().unwrap().clone());
        let ids = threads.into_iter().map(|(_, id)| id).collect::<Vec<_>>();
        let messages = self
            .archived_email_threads(vault_id, account_id, mailbox, &ids)
            .await?;
        Ok((messages, next))
    }
}
