-- Personal per-user municipality preference for private 1-on-1 DM chats.
-- Strictly isolated from condominium group settings (groups.municipality).
CREATE TABLE IF NOT EXISTS user_dm_preferences (
  channel TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  municipality TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (channel, external_user_id)
);
