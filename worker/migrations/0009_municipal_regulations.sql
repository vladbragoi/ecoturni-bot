-- Public municipal waste regulations catalog (zero condominium/group data or PII).
-- Allows private DMs (via /comune) and groups in the same municipality to reuse
-- official municipal waste rules without cross-group data access.

CREATE TABLE IF NOT EXISTS municipal_regulations (
    normalized_key TEXT PRIMARY KEY,
    municipality_name TEXT NOT NULL,
    waste_rules_text TEXT NOT NULL,
    waste_rules_summary TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO municipal_regulations (
    normalized_key,
    municipality_name,
    waste_rules_text,
    waste_rules_summary,
    updated_at
)
SELECT
    LOWER(TRIM(municipality)),
    TRIM(municipality),
    waste_rules_text,
    waste_rules_summary,
    COALESCE(updated_at, datetime('now'))
FROM groups
WHERE municipality IS NOT NULL
  AND TRIM(municipality) != ''
  AND waste_rules_text IS NOT NULL
  AND TRIM(waste_rules_text) != ''
ORDER BY updated_at DESC;
