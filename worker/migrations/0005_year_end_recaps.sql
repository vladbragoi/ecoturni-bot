-- Deduplication & delivery tracking for annual per-user year-end recaps ("Com'è andato il tuo YYYY")

CREATE TABLE IF NOT EXISTS year_end_recaps_sent (
    channel TEXT NOT NULL,
    external_user_id TEXT NOT NULL,
    recap_year INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent', 'unreachable', 'skipped')),
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (channel, external_user_id, recap_year)
);

CREATE INDEX IF NOT EXISTS idx_year_end_recaps_year
    ON year_end_recaps_sent(recap_year, status);
