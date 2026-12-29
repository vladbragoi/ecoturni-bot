-- EcoTurni Bot - Hardening tables (webhook dedup, revocable admin sessions),
-- performance indexes, and verified flag for shared municipal regulations.

CREATE TABLE IF NOT EXISTS processed_events (
    channel TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (channel, event_id)
);

CREATE INDEX IF NOT EXISTS idx_processed_events_created ON processed_events(created_at);

CREATE TABLE IF NOT EXISTS admin_sessions (
    session_id_hash TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    anon_admin_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_members_household ON members(household_id, group_id);
CREATE INDEX IF NOT EXISTS idx_shifts_date ON shifts(shift_date, status);
CREATE INDEX IF NOT EXISTS idx_shifts_household_date ON shifts(household_id, shift_date);

ALTER TABLE municipal_regulations ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 1;
