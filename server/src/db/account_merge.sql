-- Retain the original account and its slug as a durable redirect and a record
-- of conflicting field values. A replay must never resurrect the retired ID.
ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS merged_into text;
CREATE INDEX IF NOT EXISTS idx_vault_accounts_merged ON vault_accounts(vault_id, merged_into)
    WHERE merged_into IS NOT NULL;

CREATE OR REPLACE FUNCTION ida_account_domain_keys(domains text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT ARRAY(
        SELECT DISTINCT host FROM (
            SELECT regexp_replace(split_part(regexp_replace(lower(btrim(part)), '^https?://', ''), '/', 1),
                                  '^www\.|\.$', '', 'g') AS host
            FROM regexp_split_to_table(domains, E'[,;\n]') AS part
        ) hosts
        WHERE length(host) <= 253
          AND host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
          AND host <> ALL(string_to_array($domains$@non_company_domains@$domains$, E'\n'))
        ORDER BY host
    )
$$;
CREATE INDEX IF NOT EXISTS idx_vault_accounts_domain_keys
    ON vault_accounts USING gin (ida_account_domain_keys(domain)) WHERE NOT deleted;

-- Older development builds queued domain overlaps for automatic merging.
-- Existing overlaps are now reviewed when a user edits either account.
DROP TRIGGER IF EXISTS queue_account_match ON vault_accounts;
DROP FUNCTION IF EXISTS ida_queue_account_match();
DROP TABLE IF EXISTS account_merge_queue;

-- A local-only account and a calendar import can arrive with the same slug
-- before either device has seen the other. Both identities must reach matching.
CREATE OR REPLACE FUNCTION ida_assign_account_slug() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE base text := NEW.slug; suffix integer := 1;
BEGIN
    IF NEW.slug IS NULL OR NEW.deleted THEN RETURN NEW; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.vault_id || '/' || base, 1));
    WHILE EXISTS (SELECT 1 FROM vault_accounts WHERE vault_id=NEW.vault_id AND id<>NEW.id
                  AND slug=NEW.slug AND NOT deleted) LOOP
        suffix := suffix + 1;
        NEW.slug := base || '-' || suffix;
    END LOOP;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER assign_account_insert_slug BEFORE INSERT ON vault_accounts
    FOR EACH ROW EXECUTE FUNCTION ida_assign_account_slug();
CREATE OR REPLACE TRIGGER assign_changed_account_slug BEFORE UPDATE OF slug ON vault_accounts
    FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug) EXECUTE FUNCTION ida_assign_account_slug();

CREATE OR REPLACE FUNCTION ida_keep_merged_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.merged_into IS NOT NULL AND NOT NEW.deleted THEN RETURN NULL; END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER keep_merged_account BEFORE UPDATE ON vault_accounts
    FOR EACH ROW EXECUTE FUNCTION ida_keep_merged_account();

-- A batch can pass identity resolution just before a confirmed merge retires its
-- parent. Accept that alias during validation, then resolve it in the write.
CREATE OR REPLACE FUNCTION ida_is_live_account_ref(a vault_accounts) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT NOT a.deleted OR EXISTS (
        SELECT 1 FROM vault_accounts dest WHERE dest.vault_id=a.vault_id AND dest.id=a.merged_into AND NOT dest.deleted)
$$;

-- Require every child writer (including calendar, Gmail and offline sync) to
-- agree on its parent before committing. The shared row lock serializes a
-- racing insert with the merge transaction's FOR UPDATE lock.
CREATE OR REPLACE FUNCTION ida_resolve_account_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
    WHILE NEW.account_id IS NOT NULL LOOP
        SELECT merged_into INTO target FROM vault_accounts
        WHERE vault_id=NEW.vault_id AND id=NEW.account_id FOR KEY SHARE;
        EXIT WHEN target IS NULL;
        NEW.account_id := target;
    END LOOP;
    RETURN NEW;
END $$;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['vault_account_notes','vault_account_tasks','vault_account_comments',
        'vault_account_stage_transitions','vault_sessions','vault_pinned_resources','vault_account_people',
        'account_shares','vault_account_comment_imports','account_email_archive','gong_calls',
        'gmail_account_backfill','account_research_jobs'] LOOP
        EXECUTE format('CREATE OR REPLACE TRIGGER resolve_account_parent BEFORE INSERT OR UPDATE OF account_id
                        ON %I FOR EACH ROW EXECUTE FUNCTION ida_resolve_account_parent()', t);
    END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ida_move_account_children(v text, src text, dest text, stamp bigint)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
    -- People links have a unique active (account, person). Retire just the
    -- redundant link, preserving its ID for deletion sync and any missing role.
    UPDATE vault_account_people a SET override_role=b.override_role, updated_at=greatest(a.updated_at+1,stamp)
    FROM vault_account_people b WHERE a.vault_id=v AND b.vault_id=v AND a.account_id=dest
      AND b.account_id=src AND a.person_id=b.person_id AND NOT a.deleted AND NOT b.deleted
      AND a.override_role IS NULL AND b.override_role IS NOT NULL;
    UPDATE vault_account_people b SET deleted=true
    WHERE b.vault_id=v AND b.account_id=src AND EXISTS (SELECT 1 FROM vault_account_people a
        WHERE a.vault_id=v AND a.account_id=dest AND a.person_id=b.person_id AND NOT a.deleted);

    FOREACH t IN ARRAY ARRAY['vault_account_notes','vault_account_comments','vault_account_tasks',
        'vault_pinned_resources','vault_sessions','vault_account_people'] LOOP
        EXECUTE format('UPDATE %I SET account_id=$3, updated_at=greatest(updated_at+1,$4)
                        WHERE vault_id=$1 AND account_id=$2', t) USING v,src,dest,stamp;
    END LOOP;
    FOREACH t IN ARRAY ARRAY['vault_account_stage_transitions','vault_account_updates',
                              'vault_account_comment_imports','gong_calls'] LOOP
        EXECUTE format('UPDATE %I SET account_id=$3 WHERE vault_id=$1 AND account_id=$2', t) USING v,src,dest;
    END LOOP;

    DELETE FROM account_shares s USING account_shares d WHERE s.vault_id=v AND d.vault_id=v
        AND s.account_id=src AND d.account_id=dest AND s.shared_with_email=d.shared_with_email;
    UPDATE account_shares SET account_id=dest WHERE vault_id=v AND account_id=src;

    INSERT INTO account_email_archive (vault_id,account_id,mailbox_email,message_id,thread_id,sent_at,imported_at,message)
    SELECT v,dest,mailbox_email,message_id,thread_id,sent_at,imported_at,message FROM account_email_archive
    WHERE vault_id=v AND account_id=src
    ON CONFLICT (vault_id,account_id,mailbox_email,message_id) DO UPDATE SET
        message=jsonb_strip_nulls(EXCLUDED.message) || jsonb_strip_nulls(account_email_archive.message);
    DELETE FROM account_email_archive WHERE vault_id=v AND account_id=src;

    -- Backfill cursors refer to the old set of domains. Gmail schedules the
    -- combined domains from the surviving account, with a fresh cursor.
    DELETE FROM gmail_account_backfill WHERE vault_id=v AND account_id IN (src,dest);
    DELETE FROM account_research_jobs WHERE vault_id=v AND account_id=src AND EXISTS
        (SELECT 1 FROM account_research_jobs WHERE vault_id=v AND account_id=dest);
    UPDATE account_research_jobs SET account_id=dest WHERE vault_id=v AND account_id=src;
END $$;
