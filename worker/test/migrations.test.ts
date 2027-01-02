import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestD1 } from "./helpers/d1.js";

describe("D1 Migrations Clean Apply & Schema Hardening", () => {
  it("applies every migration from 0001 to latest cleanly with foreign keys enabled", () => {
    const migrations = readdirSync(resolve(process.cwd(), "migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(migrations[0]).toBe("0001_initial.sql");
    expect(migrations).toContain("0011_hardening_and_indexes.sql");
    expect(migrations).toContain("0012_silent_group_staging.sql");
    expect(migrations).toContain("0013_staging_expiry_reminders.sql");
    expect(migrations).toContain("0014_bot_profiles.sql");

    const { sqlite } = createTestD1();

    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));

    expect(tableNames.has("processed_events")).toBe(true);
    expect(tableNames.has("admin_sessions")).toBe(true);
    expect(tableNames.has("municipal_regulations")).toBe(true);
    expect(tableNames.has("municipal_street_schedules")).toBe(true);
    expect(tableNames.has("admin_silent_staging")).toBe(true);
    expect(tableNames.has("bot_profiles")).toBe(true);

    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    const indexNames = new Set(indexes.map((i) => i.name));

    expect(indexNames.has("idx_processed_events_created")).toBe(true);
    expect(indexNames.has("idx_admin_sessions_expires")).toBe(true);
    expect(indexNames.has("idx_members_household")).toBe(true);
    expect(indexNames.has("idx_shifts_date")).toBe(true);
    expect(indexNames.has("idx_shifts_household_date")).toBe(true);
    expect(indexNames.has("idx_admin_silent_staging_armed")).toBe(true);

    const groupCols = sqlite
      .prepare("PRAGMA table_info(groups)")
      .all() as Array<{ name: string; dflt_value: string | null }>;
    const mutedCol = groupCols.find((c) => c.name === "reminders_muted");
    expect(mutedCol).toBeDefined();
    expect(mutedCol?.dflt_value).toBe("0");

    const stagingCols = sqlite
      .prepare("PRAGMA table_info(admin_silent_staging)")
      .all() as Array<{ name: string }>;
    const stagingColNames = new Set(stagingCols.map((c) => c.name));
    expect(stagingColNames.has("expiry_warning_sent_at")).toBe(true);
    expect(stagingColNames.has("expired_notified_at")).toBe(true);

    const regCols = sqlite
      .prepare("PRAGMA table_info(municipal_regulations)")
      .all() as Array<{ name: string; dflt_value: string | null }>;
    const verifiedCol = regCols.find((c) => c.name === "is_verified");
    expect(verifiedCol).toBeDefined();
    expect(verifiedCol?.dflt_value).toBe("1");
  });

  it("rolls back atomic D1 batch() calls on constraint failure", async () => {
    const { db } = createTestD1();
    await db
      .prepare(
        "INSERT INTO groups (id, channel, external_chat_id, name, public_token, timezone, reminder_time) VALUES ('g1', 'telegram', 'c1', 'Test', 'tok1', 'Europe/Rome', '09:00')"
      )
      .run();

    await expect(
      db.batch([
        db
          .prepare(
            "INSERT INTO households (id, group_id, label, participates, rotation_order) VALUES ('h1', 'g1', 'Valid', 1, 0)"
          ),
        // Duplicate primary key forces rollback of the entire batch
        db
          .prepare(
            "INSERT INTO households (id, group_id, label, participates, rotation_order) VALUES ('h1', 'g1', 'Duplicate', 1, 1)"
          ),
      ])
    ).rejects.toThrow();

    const row = await db
      .prepare("SELECT COUNT(*) as cnt FROM households WHERE group_id = 'g1'")
      .first<{ cnt: number }>();
    expect(row?.cnt).toBe(0);
  });
});
