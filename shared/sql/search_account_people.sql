-- Bind the active workspace IDs as a JSON array, the search text, and the per-category limit.
WITH contacts AS (
    SELECT ap.id, a.id AS account_id, a.name AS account_name,
           COALESCE(NULLIF(trim(p.name), ''),
               CASE WHEN instr(p.canonical_email, '@') > 1 THEN
                   replace(replace(replace(substr(p.canonical_email, 1, instr(p.canonical_email, '@') - 1),
                       '.', ' '), '_', ' '), '-', ' ')
               END) AS person_name,
           CASE WHEN instr(p.canonical_email, '@') > 0 THEN p.canonical_email END AS primary_email,
           NULLIF(trim(p.title), '') AS job_title,
           NULLIF(trim(ap.override_role), '') AS account_role,
           max(ap.updated_at, p.updated_at) AS timestamp,
           (
               SELECT json_extract(alias.value, '$.email')
               FROM json_each(CASE WHEN json_valid(p.person_identity) THEN p.person_identity END, '$.emails') alias
               WHERE alias.type = 'object'
                 AND instr(lower(json_extract(alias.value, '$.email')), lower(?2)) > 0
               LIMIT 1
           ) AS matched_alias
    FROM account_people ap
    JOIN accounts a ON a.id = ap.account_id AND a.vault_id = ap.vault_id
    JOIN people p ON p.id = ap.person_id AND p.vault_id = ap.vault_id AND p.deleted = 0
    WHERE ap.deleted = 0 AND ap.vault_id IN (SELECT value FROM json_each(?1))
)
SELECT 'account_person' AS result_type, id,
       COALESCE(person_name, primary_email, 'Unnamed person') AS title,
       account_name AS subtitle,
       concat_ws(' • ', job_title, NULLIF(account_role, job_title), COALESCE(matched_alias, primary_email)) AS content_preview,
       timestamp, account_id
FROM contacts
WHERE instr(lower(person_name), lower(?2)) > 0
   OR instr(lower(primary_email), lower(?2)) > 0
   OR instr(lower(job_title), lower(?2)) > 0
   OR instr(lower(account_role), lower(?2)) > 0
   OR matched_alias IS NOT NULL
ORDER BY timestamp DESC, account_name COLLATE NOCASE, id
LIMIT ?3
