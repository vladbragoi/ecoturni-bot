-- EcoTurni Bot - Multi-tenant relational schema for Cloudflare D1 (SQLite)

CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    external_chat_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT 'Condominio',
    public_token TEXT NOT NULL UNIQUE,
    municipality TEXT,
    timezone TEXT NOT NULL DEFAULT 'Europe/Rome',
    reminder_time TEXT NOT NULL DEFAULT '09:00',
    onboarding_state TEXT NOT NULL DEFAULT 'census_in_progress',
    pending_schedule_json TEXT,
    pending_action_json TEXT,
    waste_rules_text TEXT,
    waste_rules_summary TEXT,
    last_reminder_date TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(channel, external_chat_id)
);

CREATE TABLE IF NOT EXISTS households (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    participates INTEGER NOT NULL DEFAULT 1,
    rotation_order INTEGER NOT NULL DEFAULT 0,
    notify_all_members INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_households_group_order
    ON households(group_id, participates, rotation_order);

CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    external_user_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    phone_or_handle TEXT,
    household_id TEXT REFERENCES households(id) ON DELETE SET NULL,
    is_primary_contact INTEGER NOT NULL DEFAULT 1,
    participates INTEGER,
    census_status TEXT NOT NULL DEFAULT 'pending',
    dm_sent_at TEXT,
    confirmed_at TEXT,
    UNIQUE(group_id, external_user_id)
);

CREATE INDEX IF NOT EXISTS idx_members_user_lookup
    ON members(external_user_id, census_status);

CREATE INDEX IF NOT EXISTS idx_members_group_status
    ON members(group_id, census_status);

CREATE TABLE IF NOT EXISTS collection_rules (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    weekday INTEGER NOT NULL CHECK(weekday >= 0 AND weekday <= 6),
    bin_name TEXT NOT NULL,
    frequency TEXT NOT NULL DEFAULT 'weekly' CHECK(frequency IN ('weekly', 'biweekly_even', 'biweekly_odd')),
    notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_collection_rules_group
    ON collection_rules(group_id, weekday);

CREATE TABLE IF NOT EXISTS holiday_overrides (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    original_date TEXT NOT NULL,
    moved_to_date TEXT,
    bin_name TEXT,
    note TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_holiday_overrides_group
    ON holiday_overrides(group_id, original_date);

CREATE TABLE IF NOT EXISTS shifts (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    shift_date TEXT NOT NULL,
    bin_name TEXT NOT NULL,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled', 'completed', 'skipped')),
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_shifts_group_date
    ON shifts(group_id, shift_date);

CREATE TABLE IF NOT EXISTS shift_swaps (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    requester_household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    target_household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    requester_week_start TEXT NOT NULL,
    target_week_start TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'rejected', 'expired')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_shift_swaps_group_status
    ON shift_swaps(group_id, status);
