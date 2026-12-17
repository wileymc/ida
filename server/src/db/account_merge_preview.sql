-- Only called after the actor has access to this account.
SELECT
    (SELECT count(*) FROM vault_account_notes WHERE vault_id=$1 AND account_id=$2 AND NOT deleted) AS notes,
    (SELECT count(*) FROM vault_account_comments WHERE vault_id=$1 AND account_id=$2 AND NOT deleted) AS comments,
    (SELECT count(*) FROM vault_account_people ap
        JOIN vault_people p ON p.vault_id=ap.vault_id AND p.id=ap.person_id AND NOT p.deleted
        WHERE ap.vault_id=$1 AND ap.account_id=$2 AND NOT ap.deleted) AS people,
    (SELECT count(*) FROM vault_account_tasks WHERE vault_id=$1 AND account_id=$2 AND NOT deleted) AS tasks,
    (SELECT count(*) FROM vault_sessions s WHERE s.vault_id=$1 AND s.account_id=$2 AND NOT s.deleted
        AND (lower(s.owner_email)=lower($3) OR EXISTS (
            SELECT 1 FROM session_shares sh WHERE sh.vault_id=s.vault_id AND sh.session_id=s.id
            AND lower(sh.shared_with_email)=lower($3)))) AS meetings,
    sample.kind AS excerpt_kind, sample.content AS excerpt, sample.title AS note_title
FROM (VALUES (1)) AS anchor(n)
LEFT JOIN (
    SELECT 'note' AS kind, id, updated_at, content, title FROM vault_account_notes
        WHERE vault_id=$1 AND account_id=$2 AND NOT deleted AND (btrim(content)<>'' OR btrim(title)<>'')
    UNION ALL
    SELECT 'comment' AS kind, id, updated_at, content, NULL FROM vault_account_comments
        WHERE vault_id=$1 AND account_id=$2 AND NOT deleted AND btrim(content)<>''
    ORDER BY updated_at DESC, kind, id LIMIT 1
) AS sample ON true
