-- Extensible, durable multi-year analytics schema (strictly zero PII)
-- 1) Adds metadata_json to analytics_events for future features without schema changes.
-- 2) Adds permanent analytics_monthly_rollups (never pruned) + backfill from existing events.
-- 3) Adds versioned analytics_annual_snapshots to preserve annual recap metrics across schema changes.

ALTER TABLE analytics_events ADD COLUMN metadata_json TEXT;

CREATE TABLE IF NOT EXISTS analytics_monthly_rollups (
    year_month TEXT NOT NULL,
    event_type TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL,
    chat_scope TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok',
    anon_user_id TEXT NOT NULL DEFAULT '',
    anon_group_id TEXT NOT NULL DEFAULT '',
    event_count INTEGER NOT NULL DEFAULT 0,
    latency_sum_ms INTEGER NOT NULL DEFAULT 0,
    latency_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (year_month, event_type, action, channel, chat_scope, status, anon_user_id, anon_group_id)
);

CREATE INDEX IF NOT EXISTS idx_rollups_year_month
    ON analytics_monthly_rollups(year_month, event_type, status);

CREATE INDEX IF NOT EXISTS idx_rollups_user_month
    ON analytics_monthly_rollups(anon_user_id, year_month);

CREATE INDEX IF NOT EXISTS idx_rollups_group_month
    ON analytics_monthly_rollups(anon_group_id, year_month);

INSERT OR IGNORE INTO analytics_monthly_rollups (
    year_month, event_type, action, channel, chat_scope, status,
    anon_user_id, anon_group_id, event_count, latency_sum_ms, latency_count, updated_at
)
SELECT
    substr(created_at, 1, 7) AS year_month,
    event_type,
    COALESCE(action, '') AS action,
    channel,
    chat_scope,
    status,
    COALESCE(anon_user_id, '') AS anon_user_id,
    COALESCE(anon_group_id, '') AS anon_group_id,
    COUNT(*) AS event_count,
    COALESCE(SUM(latency_ms), 0) AS latency_sum_ms,
    COUNT(latency_ms) AS latency_count,
    datetime('now')
FROM analytics_events
WHERE length(created_at) >= 7
GROUP BY
    substr(created_at, 1, 7),
    event_type,
    COALESCE(action, ''),
    channel,
    chat_scope,
    status,
    COALESCE(anon_user_id, ''),
    COALESCE(anon_group_id, '');

CREATE TABLE IF NOT EXISTS analytics_annual_snapshots (
    recap_year INTEGER NOT NULL,
    anon_user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 1,
    delivery_status TEXT NOT NULL DEFAULT 'on_demand' CHECK(delivery_status IN ('sent', 'unreachable', 'skipped', 'on_demand')),
    metrics_json TEXT NOT NULL,
    computed_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (recap_year, anon_user_id)
);

CREATE INDEX IF NOT EXISTS idx_annual_snapshots_year
    ON analytics_annual_snapshots(recap_year, delivery_status);
