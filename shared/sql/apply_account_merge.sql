INSERT OR REPLACE INTO account_merge_aliases(vault_id,source_id,target_id,source_slug)
SELECT ?1,?2,COALESCE((SELECT target_id FROM account_merge_aliases WHERE vault_id=?1 AND source_id=?3),?3),?4
WHERE NOT EXISTS(SELECT 1 FROM accounts WHERE id=?2 AND vault_id<>?1)
  AND EXISTS(SELECT 1 FROM accounts WHERE vault_id=?1 AND id=COALESCE(
      (SELECT target_id FROM account_merge_aliases WHERE vault_id=?1 AND source_id=?3),?3))
