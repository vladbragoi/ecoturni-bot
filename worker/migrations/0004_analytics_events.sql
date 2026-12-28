-- Anonymous debugging & analytics telemetry (strictly zero PII)

CREATE TABLE IF NOT EXISTS analytics_events (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    event_type TEXT NOT NULL,
    channel TEXT NOT NULL,
    chat_scope TEXT NOT NULL,
    anon_user_id TEXT,
    anon_group_id TEXT,
    action TEXT,
    status TEXT NOT NULL DEFAULT 'ok',
    llm_provider TEXT,
    llm_model TEXT,
    latency_ms INTEGER,
    error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_analytics_created_at
    ON analytics_events(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_type_status
    ON analytics_events(event_type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_anon_user
    ON analytics_events(anon_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_anon_group
    ON analytics_events(anon_group_id, created_at DESC);
