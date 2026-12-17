-- Effective workspace members among the supplied signed-in or campaign identities.
WITH workspace AS (
    SELECT vault_id, owner_email, org_id
    FROM vaults
    WHERE vault_id = $1 AND deleted_at IS NULL
)
SELECT DISTINCT lower(candidate.email) AS email
FROM unnest($2::text[]) AS candidate(email)
CROSS JOIN workspace w
WHERE lower(w.owner_email) = lower(candidate.email)
   OR EXISTS (
       SELECT 1 FROM vault_members m
       WHERE m.vault_id = w.vault_id AND lower(m.email) = lower(candidate.email)
         AND (m.can_read OR m.can_write OR m.can_admin)
   )
   OR EXISTS (
       SELECT 1 FROM user_permissions p
       JOIN organization_domains d ON d.org_id = p.org_id AND d.auto_discover_vaults
       WHERE p.org_id = w.org_id AND lower(p.email) = lower(candidate.email)
         AND (p.can_read OR p.can_write OR p.can_admin)
         AND lower(d.domain) = lower(split_part(candidate.email, '@', 2))
   )
