-- Public municipal street-to-zone collection directory (zero condominium/group data or PII).
-- Queried on demand when a user asks about collection schedules for a specific street.

CREATE TABLE IF NOT EXISTS municipal_street_schedules (
    id TEXT PRIMARY KEY,
    municipality_key TEXT NOT NULL,
    street_name TEXT NOT NULL,
    street_normalized TEXT NOT NULL,
    district TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    schedule_summary TEXT NOT NULL,
    notes TEXT,
    source_url TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_municipal_streets_lookup
    ON municipal_street_schedules(municipality_key, street_normalized);
