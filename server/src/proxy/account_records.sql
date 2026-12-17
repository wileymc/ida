-- $1 workspace, $2 canonical account, $3 authenticated user. Use the same
-- owner/share boundary as session sync for all meeting-derived material.
WITH meetings AS (
    SELECT s.id, coalesce(s.title, s.calendar_event_summary) AS title,
           s.created_at, s.calendar_event_start
    FROM vault_sessions s
    WHERE s.vault_id=$1 AND s.account_id=$2 AND NOT s.deleted
      AND (lower(s.owner_email)=lower($3) OR EXISTS (
          SELECT 1 FROM session_shares sh WHERE sh.vault_id=$1 AND sh.session_id=s.id
          AND lower(sh.shared_with_email)=lower($3)))
), people AS (
    SELECT p.id, p.name, p.canonical_email, p.title, p.is_internal, ap.override_role, ap.updated_at
    FROM vault_account_people ap JOIN vault_people p ON p.vault_id=$1 AND p.id=ap.person_id
    WHERE ap.vault_id=$1 AND ap.account_id=$2 AND NOT ap.deleted AND NOT p.deleted
), tasks AS (
    SELECT id, title, details, status, due_date, completed, assignees, updated_at
    FROM vault_account_tasks WHERE vault_id=$1 AND account_id=$2 AND NOT deleted
), comments AS (
    SELECT id, author_email, parent_id, content, created_at, updated_at
    FROM vault_account_comments WHERE vault_id=$1 AND account_id=$2 AND NOT deleted
), notes AS (
    SELECT id, title, content, updated_at
    FROM vault_account_notes WHERE vault_id=$1 AND account_id=$2 AND NOT deleted
), resources AS (
    SELECT p.id, p.title, p.resource_type, p.content, p.url, p.session_id, p.timestamp
    FROM vault_pinned_resources p
    WHERE p.vault_id=$1 AND NOT p.deleted AND
      ((p.session_id IS NULL AND p.account_id=$2) OR p.session_id IN (SELECT id FROM meetings))
), activity AS (
    SELECT 'update:' || id AS id, changes, updated_at FROM vault_account_updates WHERE vault_id=$1 AND account_id=$2
    UNION ALL
    SELECT 'stage:' || id, jsonb_build_object('from_stage', from_stage, 'to_stage', to_stage), transitioned_at
    FROM vault_account_stage_transitions WHERE vault_id=$1 AND account_id=$2
), meeting_notes AS (
    SELECT n.id, n.session_id, m.title AS meeting, n.title, n.content, n.updated_at
    FROM vault_session_notes n JOIN meetings m ON n.session_id=m.id WHERE n.vault_id=$1 AND NOT n.deleted
), transcripts AS (
    SELECT t.id, t.session_id, m.title AS meeting, m.created_at AS meeting_date, t.speaker, t.content, t.timestamp
    FROM vault_transcriptions t JOIN meetings m ON t.session_id=m.id WHERE t.vault_id=$1 AND NOT t.deleted
), records(section, id, modified, data) AS (
    SELECT 'people', id, updated_at, to_jsonb(p) FROM people p
    UNION ALL SELECT 'tasks', id, updated_at, to_jsonb(t) FROM tasks t
    UNION ALL SELECT 'comments', id, updated_at, to_jsonb(c) FROM comments c
    UNION ALL SELECT 'notes', id, updated_at, to_jsonb(n) FROM notes n
    UNION ALL SELECT 'resources', id, timestamp, to_jsonb(p) FROM resources p
    UNION ALL SELECT 'activity', id, updated_at, to_jsonb(a) FROM activity a
    UNION ALL SELECT 'meetings', id, created_at, to_jsonb(m) FROM meetings m
    UNION ALL SELECT 'meeting_notes', id, updated_at, to_jsonb(n) FROM meeting_notes n
    UNION ALL SELECT 'transcripts', id, timestamp, to_jsonb(t) FROM transcripts t
)
