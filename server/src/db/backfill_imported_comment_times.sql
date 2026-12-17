-- Only repair rows still carrying the timestamp assigned by the old importer.
-- Strip fractional seconds before casting so PostgreSQL cannot round into the next second.
WITH source_times AS (
    SELECT vault_id, account_id, comment_id, actor_email, imported_at,
           EXTRACT(EPOCH FROM regexp_replace(source_date, '[.][0-9]+', '')::timestamptz)::bigint AS created_at
    FROM vault_account_comment_imports
), corrected AS (
    UPDATE vault_account_comments AS comment
    SET created_at = source.created_at,
        updated_at = GREATEST(comment.updated_at + 1, FLOOR(EXTRACT(EPOCH FROM now()))::bigint)
    FROM source_times AS source
    WHERE comment.vault_id = source.vault_id AND comment.account_id = source.account_id
      AND comment.id = source.comment_id AND NOT comment.deleted
      AND comment.created_at = source.imported_at AND comment.created_at <> source.created_at
    RETURNING comment.*, source.actor_email
), events AS (
    SELECT corrected.*, nextval('realtime_mutation_seq') AS seq,
           FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
    FROM corrected
)
INSERT INTO realtime_mutations_log (server_seq, scope_type, scope_id, email, message, created_at)
SELECT seq, 'vault', vault_id, actor_email,
       jsonb_build_object(
           'type', 'account_comment', 'action', 'update', 'id', id, 'server_seq', seq, 'server_ts', now_ms,
           'data', jsonb_build_object('account_id', account_id, 'parent_id', parent_id,
                                     'author_email', author_email, 'content', content,
                                     'created_at', created_at, 'updated_at', updated_at)
       )::text, now_ms
FROM events
