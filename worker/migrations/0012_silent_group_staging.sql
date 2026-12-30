ALTER TABLE groups ADD COLUMN reminders_muted INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS admin_silent_staging (
    channel TEXT NOT NULL,
    admin_user_id TEXT NOT NULL,
    target_group_id TEXT REFERENCES groups(id) ON DELETE CASCADE,
    armed_silent_join INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (channel, admin_user_id)
);

CREATE INDEX IF NOT EXISTS idx_admin_silent_staging_armed
    ON admin_silent_staging(channel, armed_silent_join, expires_at);
