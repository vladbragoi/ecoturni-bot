CREATE TABLE IF NOT EXISTS bot_profiles (
    channel TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
