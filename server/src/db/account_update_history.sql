CREATE TABLE IF NOT EXISTS vault_account_updates (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    changes JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vault_account_updates_history
    ON vault_account_updates (vault_id, account_id, updated_at, id);

CREATE OR REPLACE FUNCTION ida_record_account_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    changed_fields JSONB;
BEGIN
    -- Compare only editable account fields. Slugs and sync metadata can change
    -- as a side effect of a write and do not belong in the activity thread.
    SELECT jsonb_object_agg(field, jsonb_build_object('before', prior_fields.value, 'after', new_fields.value))
    INTO changed_fields
    FROM jsonb_each(to_jsonb(OLD)) AS prior_fields(field, value)
    JOIN jsonb_each(to_jsonb(NEW)) AS new_fields(field, value) USING (field)
    WHERE field IN ('name', 'domain', 'industry', 'stage', 'disqualified_reason',
                    'estimated_deal_size', 'priority', 'assignees', 'people_overrides', 'custom_properties')
      AND prior_fields.value IS DISTINCT FROM new_fields.value;

    IF changed_fields IS NOT NULL THEN
        INSERT INTO vault_account_updates (vault_id, account_id, updated_at, changes)
        VALUES (NEW.vault_id, NEW.id, NEW.updated_at, changed_fields);
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_record_account_update
    AFTER UPDATE OF name, domain, industry, stage, disqualified_reason,
                    estimated_deal_size, priority, assignees, people_overrides, custom_properties
    ON vault_accounts
    FOR EACH ROW
    WHEN (NOT OLD.deleted AND NOT NEW.deleted AND NEW.vault_id IS NOT NULL)
    EXECUTE FUNCTION ida_record_account_update();
