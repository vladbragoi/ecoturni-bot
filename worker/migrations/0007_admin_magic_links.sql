-- One-time, short-lived magic link tokens for passwordless admin dashboard login (zero PII)
CREATE TABLE IF NOT EXISTS admin_magic_links (
    token_hash TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    anon_admin_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_magic_links_expires
    ON admin_magic_links(expires_at);
