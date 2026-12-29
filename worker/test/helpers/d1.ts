import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Shared in-memory SQLite D1Database shim for tests using Node 22 `node:sqlite`.
 * Enforces foreign keys, applies all `worker/migrations/*.sql` in sorted order,
 * and executes `batch()` inside an atomic SQLite transaction.
 */
export function createTestD1(options?: {
  migrationsDir?: string;
  foreignKeys?: boolean;
}): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  if (options?.foreignKeys !== false) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  const migrationsDir = options?.migrationsDir ?? resolve(process.cwd(), "migrations");
  const migrationFiles = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  for (const file of migrationFiles) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf-8"));
  }

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = unknown>() {
        return (sqlite.prepare(sql).get(...(bound as never[])) ?? null) as T | null;
      },
      async all<T = unknown>() {
        return {
          results: sqlite.prepare(sql).all(...(bound as never[])) as T[],
          success: true,
          meta: { changes: 0 },
        };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...(bound as never[]));
        return {
          success: true,
          meta: { changes: Number(info.changes) },
          results: [],
        };
      },
    }) as unknown as D1PreparedStatement;

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: D1PreparedStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const s of stmts) {
          results.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;

  return { db, sqlite };
}
