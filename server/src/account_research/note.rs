//! Editable company research, using the same Lexical nodes as the Markdown editor.
use chrono::NaiveDate;
use heck::ToTitleCase;
use serde_json::{json, Value};
use url::Url;

fn text(value: &str, format: u8) -> Value {
    json!({"type": "text", "version": 1, "text": value, "format": format,
        "detail": 0, "mode": "normal", "style": ""})
}

fn element(kind: &str, children: Vec<Value>) -> Value {
    json!({"type": kind, "version": 1, "children": children, "direction": null, "format": "", "indent": 0})
}

fn heading(label: &str) -> Value {
    let mut node = element("heading", vec![text(label, 0)]);
    node["tag"] = json!("h2");
    node
}

fn bullet_list(items: Vec<Value>) -> Value {
    let children = items
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let mut node = element("listitem", vec![item]);
            node["value"] = json!(index + 1);
            node
        })
        .collect();
    let mut list = element("list", children);
    list["listType"] = json!("bullet");
    list["tag"] = json!("ul");
    list["start"] = json!(1);
    list
}

fn source_link(url: Url) -> Value {
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches("www.");
    let segment = url
        .path_segments()
        .and_then(|segments| segments.rev().find(|s| !s.is_empty()))
        .unwrap_or("");
    let decoded = percent_encoding::percent_decode_str(segment).decode_utf8_lossy();
    let stem = decoded
        .rsplit_once('.')
        .map_or(decoded.as_ref(), |(stem, _)| stem);
    let title = match stem.to_ascii_lowercase().as_str() {
        "faq" | "faqs" => "FAQs".to_owned(),
        "index" | "home" => String::new(),
        _ => stem.to_title_case(),
    };
    let mut label = if title.is_empty() || title.chars().count() > 72 {
        host.to_owned()
    } else {
        format!("{title} · {host}")
    };
    if let Some(page) = url
        .fragment()
        .and_then(|f| f.strip_prefix("page="))
        .and_then(|p| p.parse::<u32>().ok())
    {
        label.push_str(&format!(" · p. {page}"));
    }
    let mut link = element("link", vec![text(&label, 0)]);
    link["url"] = json!(url.as_str());
    link
}

pub(super) fn render(
    summary: &str,
    headquarters: Option<&str>,
    products: Option<&str>,
    sources: &[String],
    date: NaiveDate,
) -> String {
    let mut blocks = vec![
        heading("Company overview"),
        element("paragraph", vec![text(summary, 0)]),
    ];
    if let Some(hq) = headquarters.map(str::trim).filter(|s| !s.is_empty()) {
        blocks.push(element("paragraph", vec![]));
        blocks.push(element(
            "paragraph",
            vec![text("Headquarters", 1), text(&format!(" · {hq}"), 0)],
        ));
    }
    let products = products
        .unwrap_or_default()
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| text(s, 0))
        .collect::<Vec<_>>();
    if !products.is_empty() {
        blocks.push(heading("Products and services"));
        blocks.push(bullet_list(products));
    }
    blocks.push(heading("Public sources"));
    blocks.push(bullet_list(
        sources
            .iter()
            .filter_map(|s| Url::parse(s).ok())
            .map(source_link)
            .collect(),
    ));
    blocks.push(element("paragraph", vec![]));
    blocks.push(element(
        "paragraph",
        vec![text(&format!("Researched by Ida · {date}"), 2)],
    ));
    json!({"root": element("root", blocks)}).to_string()
}

/// Recognize the original writer's complete paragraph sequence. Reject extra
/// paragraphs and inline formatting so a custom note is never reconstructed.
pub(super) fn upgrade_legacy(content: &str) -> Option<String> {
    let doc: Value = serde_json::from_str(content).ok()?;
    let mut lines = vec![];
    for block in doc["root"]["children"].as_array()? {
        let [node] = block["children"].as_array()?.as_slice() else {
            return None;
        };
        let value = node["text"].as_str()?;
        if block != &element("paragraph", vec![text(value, 0)]) {
            return None;
        }
        lines.push(value);
    }
    let mut lines = lines.into_iter().peekable();
    let summary = lines.next()?;
    let headquarters = lines
        .next_if(|s| s.starts_with("Headquarters: "))
        .and_then(|s| s.strip_prefix("Headquarters: "));
    let products = lines
        .next_if(|s| s.starts_with("Products: "))
        .and_then(|s| s.strip_prefix("Products: "));
    let date = lines
        .next()?
        .strip_prefix("Researched by Ida · ")?
        .strip_suffix(" · Public sources")?
        .parse()
        .ok()?;
    let sources = lines.map(super::source_url).collect::<Option<Vec<_>>>()?;
    if sources.is_empty() {
        return None;
    }
    Some(render(summary, headquarters, products, &sources, date))
}

#[derive(sqlx::FromRow)]
struct SavedNote {
    id: String,
    vault_id: String,
    account_id: String,
    owner_email: String,
    content: String,
    title: Option<String>,
    created_at: i64,
    updated_at: i64,
}

pub(super) async fn upgrade_saved_notes(pool: &sqlx::PgPool) -> anyhow::Result<()> {
    let mut cursor = (String::new(), String::new());
    loop {
        let mut tx = pool.begin().await?;
        let notes: Vec<SavedNote> = sqlx::query_as(
            "SELECT n.id, n.vault_id, n.account_id, n.owner_email, n.title, n.content, n.created_at, n.updated_at
             FROM account_research_jobs j JOIN vault_account_notes n
               ON n.vault_id = j.vault_id AND n.id = 'research_' || j.account_id
             WHERE j.status = 'completed' AND NOT n.deleted AND (n.vault_id, n.id) > ($1, $2)
               AND n.crdt_state #>> '{fields,content,actor}' = 'account-research'
               AND n.content LIKE '% · Public sources%'
             ORDER BY n.vault_id, n.id LIMIT 64 FOR UPDATE OF n",
        ).bind(&cursor.0).bind(&cursor.1).fetch_all(&mut *tx).await?;
        let Some(last) = notes.last() else {
            return Ok(());
        };
        cursor = (last.vault_id.clone(), last.id.clone());
        for n in notes {
            let Some(content) = upgrade_legacy(&n.content) else {
                continue;
            };
            // The sync log carries this presentation change. Keep note ordering and
            // the field clock so an earlier offline edit still wins. At equal clocks
            // the format actor sorts after the original generator.
            let crdt_state: String = sqlx::query_scalar(
                "UPDATE vault_account_notes SET content = $3,
                 crdt_state = jsonb_set(crdt_state,'{fields,content,actor}',to_jsonb('account-research-format'::text))
                 WHERE vault_id = $1 AND id = $2 RETURNING crdt_state::text",
            ).bind(&n.vault_id).bind(&n.id).bind(&content).fetch_one(&mut *tx).await?;
            super::publish_note(
                &mut tx,
                &n.vault_id,
                &n.owner_email,
                n.id,
                super::MutationAction::Update,
                super::AccountNoteData {
                    account_id: n.account_id,
                    title: n.title,
                    content,
                    crdt_state: Some(crdt_state),
                    created_at: n.created_at,
                    updated_at: n.updated_at,
                },
            )
            .await?;
        }
        tx.commit().await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn original_note() -> String {
        let blocks = [
            "Example Bank provides financial services.",
            "Headquarters: Pittsburgh, Pennsylvania",
            "Products: Retail banking; corporate and institutional banking; asset management",
            "Researched by Ida · 2026-12-03 · Public sources",
            "https://investor.bank.example.org/company-information/faqs",
            "https://www.bank.example.org/Fact%20Sheets/CorporateProfile.pdf?msockid=tracking#page=1",
            "https://www.bank.example.org/Fact%20Sheets/CorporateProfile.pdf?msockid=tracking#page=2",
        ]
        .iter()
        .map(|s| element("paragraph", vec![text(s, 0)]))
        .collect();
        json!({"root": element("root", blocks)}).to_string()
    }

    #[test]
    fn legacy_research_keeps_citations_and_page_numbers_and_exports_as_rich_text() {
        let original = original_note();
        let upgraded = upgrade_legacy(&original).unwrap();
        let doc: Value = serde_json::from_str(&upgraded).unwrap();
        let blocks = doc["root"]["children"].as_array().unwrap();
        let mut lists = blocks.iter().filter(|b| b["type"] == "list");
        assert_eq!(
            lists.next().unwrap()["children"].as_array().unwrap().len(),
            3
        );
        let links = lists.next().unwrap()["children"].as_array().unwrap();
        let old: Value = serde_json::from_str(&original).unwrap();
        let expected = [
            "FAQs · investor.bank.example.org",
            "Corporate Profile · bank.example.org · p. 1",
            "Corporate Profile · bank.example.org · p. 2",
        ];
        for (i, label) in expected.iter().enumerate() {
            let link = &links[i]["children"][0];
            assert_eq!(link["children"][0]["text"], *label);
            assert_eq!(
                link["url"],
                old["root"]["children"][4 + i]["children"][0]["text"]
            );
        }
        assert_eq!(
            blocks.last().unwrap()["children"][0]["text"],
            "Researched by Ida · 2026-12-03"
        );
        assert!(upgrade_legacy(&upgraded).is_none());
        assert!(upgrade_legacy(&original.replace(
            "https://investor.bank.example.org/company-information/faqs",
            "javascript:void(0)"
        ))
        .is_none());
        let mut custom: Value = serde_json::from_str(&original).unwrap();
        custom["root"]["children"][0]["children"][0]["format"] = json!(1);
        assert!(upgrade_legacy(&custom.to_string()).is_none());
    }

    #[tokio::test]
    #[ignore = "requires IDA_TEST_DATABASE_URL pointing to a disposable local database"]
    async fn saved_research_upgrade_only_publishes_untouched_notes_once() {
        let (pool, schema) = super::super::tests::fixture().await;
        let original = original_note();
        for (account, actor, deleted) in [
            ("pnc", "account-research", false),
            ("edited", "rep", false),
            ("deleted", "account-research", true),
        ] {
            sqlx::query("INSERT INTO account_research_jobs(vault_id,account_id,domain,actor_email,status,next_attempt_at,created_at,updated_at)
                         VALUES ('v',$1,'bank.example.org','rep','completed',1,1,1)")
                .bind(account).execute(&pool).await.unwrap();
            let crdt = crate::note_crdt::bump_fields(None, &["content"], actor, 10);
            sqlx::query("INSERT INTO vault_account_notes(vault_id,id,account_id,owner_email,title,content,crdt_state,created_at,updated_at,deleted)
                         VALUES ('v','research_' || $1,$1,'rep','Company research',$2,$3::jsonb,1,1,$4)")
                .bind(account).bind(&original).bind(crdt).bind(deleted).execute(&pool).await.unwrap();
        }
        upgrade_saved_notes(&pool).await.unwrap();
        upgrade_saved_notes(&pool).await.unwrap();
        let messages: Vec<String> =
            sqlx::query_scalar("SELECT message FROM realtime_mutations_log")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(messages.len(), 1);
        let super::super::SyncMessage::AccountNote(note) =
            serde_json::from_str(&messages[0]).unwrap()
        else {
            panic!("expected account note update")
        };
        assert_eq!(note.id, "research_pnc");
        assert!(matches!(note.action, super::super::MutationAction::Update));
        let data = note.data.unwrap();
        assert_eq!(data.updated_at, 1);
        assert_eq!(data.content, upgrade_legacy(&original).unwrap());
        let crdt: Value = serde_json::from_str(&data.crdt_state.unwrap()).unwrap();
        assert_eq!(crdt["fields"]["content"]["clock"], 11);
        assert_eq!(
            crdt["fields"]["content"]["actor"],
            "account-research-format"
        );
        let kept: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM vault_account_notes WHERE content=$1")
                .bind(&original)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(kept, 2);
        sqlx::raw_sql(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&pool)
            .await
            .unwrap();
    }
}
