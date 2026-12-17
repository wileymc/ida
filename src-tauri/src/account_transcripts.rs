use crate::sessions::SessionDB;
use serde_json::{json, Value};

const PASSAGE_CHARS: usize = 4_000;
const PASSAGE_OVERLAP: usize = 200;
const PAGE_SIZE: usize = 6;

/// Search the complete stored transcripts, not the abbreviated view context.
/// Interleave passages so broad questions see multiple meetings on the first page.
pub(crate) fn search(
    db: &SessionDB,
    account_id: &str,
    query: &str,
    offset: usize,
) -> Result<Value, String> {
    if query.chars().count() > 200 {
        return Err("Failed to search transcripts: query must be at most 200 characters.".into());
    }
    let mut sessions = db
        .get_account_sessions(account_id, None, false)
        .map_err(|e| format!("Failed to retrieve account meetings: {e}"))?;
    sessions.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(a.id.cmp(&b.id)));
    let query = query.trim().to_lowercase();
    let mut meetings = Vec::new();
    let mut passages_by_meeting = Vec::new();
    for session in sessions {
        let turns = db
            .get_session_transcriptions(&session.id)
            .map_err(|e| format!("Failed to retrieve transcript {}: {e}", session.id))?;
        let transcript = turns
            .iter()
            .map(|turn| format!("[{}]: {}", turn.speaker, turn.content))
            .collect::<Vec<_>>()
            .join("\n");
        let passages = split_passages(&transcript, &query);
        let meeting = json!({
            "session_id": session.id,
            "title": session.title.as_deref().or(session.calendar_event_summary.as_deref()).unwrap_or("Untitled"),
            "created_at": session.created_at,
            "has_transcript": !turns.is_empty(),
            "matching_passages": passages.len(),
        });
        passages_by_meeting.push(
            passages
                .into_iter()
                .map(|(start, text)| {
                    json!({
                        "session_id": session.id,
                        "title": meeting["title"],
                        "created_at": session.created_at,
                        "transcript_char_offset": start,
                        "text": text,
                    })
                })
                .collect::<Vec<_>>(),
        );
        meetings.push(meeting);
    }
    let mut passages = Vec::new();
    let max_passages = passages_by_meeting.iter().map(Vec::len).max().unwrap_or(0);
    for index in 0..max_passages {
        for meeting in &passages_by_meeting {
            if let Some(passage) = meeting.get(index) {
                passages.push(passage.clone());
            }
        }
    }
    let total = passages.len();
    let page = passages
        .into_iter()
        .skip(offset)
        .take(PAGE_SIZE)
        .collect::<Vec<_>>();
    let next = offset.saturating_add(page.len());
    Ok(json!({
        "account_id": account_id,
        "query": query,
        "total_meetings": meetings.len(),
        "meetings_with_transcripts": meetings.iter().filter(|m| m["has_transcript"] == true).count(),
        "total_matching_passages": total,
        "offset": offset,
        "next_offset": if next < total { Some(next) } else { None },
        "passages": page,
        "coverage": "Only the returned passages have been read. Continue with next_offset and the same account_id/query to read more. For all-call conclusions, review all pages or explicitly state partial coverage. Empty query browses all transcripts; a query is a case-insensitive phrase filter, not semantic search. Cite meeting titles and dates; never infer missing transcripts.",
    }))
}

fn split_passages(transcript: &str, query: &str) -> Vec<(usize, String)> {
    let chars: Vec<char> = transcript.chars().collect();
    let mut passages = Vec::new();
    // Enough overlap to find a phrase even when it crosses a passage boundary.
    let overlap = PASSAGE_OVERLAP.max(query.chars().count());
    let size = PASSAGE_CHARS.max(overlap.saturating_add(1));
    let mut start = 0;
    while start < chars.len() {
        let end = (start + size).min(chars.len());
        let mut text = chars[start..end].iter().collect::<String>();
        if query.is_empty() || text.to_lowercase().contains(query) {
            // A passage can start mid-turn. Preserve that speaker label instead
            // of letting the next visible speaker inherit the opening words.
            if start > 0 && chars[start - 1] != '\n' {
                let line_start = chars[..start]
                    .iter()
                    .rposition(|ch| *ch == '\n')
                    .map(|pos| pos + 1)
                    .unwrap_or(0);
                let prefix = chars[line_start..start]
                    .iter()
                    .take(200)
                    .collect::<String>();
                if prefix.starts_with('[') {
                    if let Some(label_end) = prefix.find("]: ") {
                        text = format!("{} (continued): {}", &prefix[..label_end + 1], text);
                    }
                }
            }
            passages.push((start, text));
        }
        if end == chars.len() {
            break;
        }
        start = end - overlap;
    }
    passages
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn searches_middle_and_unicode_across_passage_boundaries() {
        let text = format!("{}Budget café{}", "x".repeat(3_996), "界".repeat(10_000));
        let passages = split_passages(&text, "budget café");
        assert_eq!(passages.len(), 1);
        assert!(passages[0].1.contains("Budget café"));
    }

    #[test]
    fn continuation_passages_preserve_speaker_and_complete_text() {
        let text = format!("[Customer]: {}", "discussion ".repeat(1_000));
        let passages = split_passages(&text, "");
        assert!(passages.len() > 1);
        assert!(passages[1].1.starts_with("[Customer] (continued): "));
        assert!(passages.last().unwrap().1.ends_with("discussion "));
    }

    #[test]
    fn searches_all_account_meetings_and_paginates_without_other_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let db = SessionDB::new(&dir.path().join("transcripts.db")).unwrap();
        let account = db
            .create_account("vault", "Acme".into(), None, None, None, None, None, None)
            .unwrap();
        let account = account.id;
        let other = db
            .create_account("vault", "Other".into(), None, None, None, None, None, None)
            .unwrap();
        let other = other.id;
        for i in 0..8 {
            let (id, _) = db
                .create_session_with_cloud_id(Some(format!("Call {i}")), None, None, "vault")
                .unwrap();
            db.link_session_to_account(&id, &account).unwrap();
            db.save_transcription(&id, "Customer".into(), format!("Budget decision {i}"))
                .unwrap();
        }
        let (id, _) = db
            .create_session_with_cloud_id(Some("Private call".into()), None, None, "vault")
            .unwrap();
        db.link_session_to_account(&id, &other).unwrap();
        db.save_transcription(&id, "Other customer".into(), "Budget secret".into())
            .unwrap();
        let (empty, _) = db
            .create_session_with_cloud_id(Some("Upcoming".into()), None, None, "vault")
            .unwrap();
        db.link_session_to_account(&empty, &account).unwrap();

        let first = search(&db, &account, "BUDGET", 0).unwrap();
        assert_eq!(first["total_meetings"], 9);
        assert_eq!(first["meetings_with_transcripts"], 8);
        assert_eq!(first["total_matching_passages"], 8);
        assert_eq!(first["next_offset"], 6);
        let second = search(&db, &account, "budget", 6).unwrap();
        assert_eq!(second["passages"].as_array().unwrap().len(), 2);
        assert!(second["next_offset"].is_null());
        let ids = first["passages"]
            .as_array()
            .unwrap()
            .iter()
            .chain(second["passages"].as_array().unwrap())
            .map(|p| p["session_id"].as_str().unwrap())
            .collect::<std::collections::HashSet<_>>();
        assert_eq!(ids.len(), 8);
        assert!(!first.to_string().contains("secret"));
        assert_eq!(
            search(&db, &account, "nonexistent", 0).unwrap()["total_matching_passages"],
            0
        );
        assert_eq!(
            search(&db, &account, "", 0).unwrap()["total_matching_passages"],
            8
        );
    }
}
