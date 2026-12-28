/**
 * Strictly Anonymous Analytics & Debugging Telemetry Service.
 *
 * Guarantees zero PII in D1 and logs:
 * - User IDs and Group IDs are pseudonymized via salted SHA-256 (`u_<16hex>` / `g_<16hex>`).
 * - Never stores names, usernames/handles, phone numbers, chat IDs, message text, or URLs.
 * - Errors are mapped exclusively to bounded safe error codes.
 */

const encoder = new TextEncoder();

export interface AnalyticsEventInput {
  eventType: string;
  channel: string;
  chatScope: string;
  rawUserId?: string | null;
  anonUserId?: string | null;
  rawGroupId?: string | null;
  anonGroupId?: string | null;
  action?: string | null;
  status?: "ok" | "error" | "blocked" | "not_found" | "timeout" | string;
  llmProvider?: string | null;
  llmModel?: string | null;
  latencyMs?: number | null;
  errorCode?: string | null;
}

export interface AnalyticsEventRow {
  id: string;
  createdAt: string;
  eventType: string;
  channel: string;
  chatScope: string;
  anonUserId: string | null;
  anonGroupId: string | null;
  action: string | null;
  status: string;
  llmProvider: string | null;
  llmModel: string | null;
  latencyMs: number | null;
  errorCode: string | null;
}

export interface AnalyticsActionStat {
  action: string;
  eventType: string;
  count: number;
  errorCount: number;
  avgLatencyMs: number | null;
}

export interface AnalyticsProviderStat {
  llmProvider: string;
  llmModel: string;
  calls: number;
  errorCount: number;
  avgLatencyMs: number | null;
}

export interface AnalyticsChannelStat {
  channel: string;
  chatScope: string;
  count: number;
  errorCount: number;
}

export interface AnalyticsErrorStat {
  errorCode: string;
  count: number;
}

export interface AnalyticsDashboardData {
  windowHours: number;
  generatedAtIso: string;
  totals: {
    totalEvents: number;
    uniqueUsers: number;
    uniqueGroups: number;
    okCount: number;
    errorCount: number;
    blockedCount: number;
    avgLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
  topActions: AnalyticsActionStat[];
  llmProviders: AnalyticsProviderStat[];
  channels: AnalyticsChannelStat[];
  errorBreakdown: AnalyticsErrorStat[];
  recentEvents: AnalyticsEventRow[];
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Deterministic salted pseudonym for an external user ID (never exposes raw ID or PII). */
export async function anonymizeUserId(
  channel: string,
  externalUserId: string,
  salt?: string
): Promise<string> {
  const digest = await sha256Hex(`${salt ?? ""}:user:${channel}:${externalUserId}`);
  return `u_${digest.slice(0, 16)}`;
}

/** Deterministic salted pseudonym for an internal group ID. */
export async function anonymizeGroupId(
  groupId: string,
  salt?: string
): Promise<string> {
  const digest = await sha256Hex(`${salt ?? ""}:group:${groupId}`);
  return `g_${digest.slice(0, 16)}`;
}

/** Maps arbitrary runtime errors to bounded, safe, PII-free error codes. */
export function sanitizeErrorCode(err: unknown): string {
  if (!err) return "internal_error";
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  const combined = `${name} ${msg}`.toLowerCase();

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timeout|timed out|aborted/.test(combined)
  ) {
    return "timeout";
  }
  if (/http\s*402|prepayment credits/.test(combined)) return "http_402";
  if (/http\s*429|rate.?limit/.test(combined)) return "http_429";
  if (/http\s*401|unauthorized|bad credentials/.test(combined)) return "http_401";
  if (/http\s*400/.test(combined)) return "http_400";
  if (/http\s*5\d\d|upstream error/.test(combined)) return "http_5xx";
  if (/valid json|json\.parse|unexpected token/.test(combined)) return "invalid_json";
  if (/empty content|empty_content/.test(combined)) return "empty_content";
  if (/no llm provider/.test(combined)) return "no_llm_provider";
  if (/d1_|sqlite|database/.test(combined)) return "db_error";
  return "internal_error";
}

function sanitizeToken(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:/-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, maxLen);
  return cleaned || null;
}

function sanitizeErrorField(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]/g, "_")
    .slice(0, 48);
  return cleaned || null;
}

function sanitizeAnonId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return /^[ug]_[0-9a-f]{8,32}$/.test(trimmed) ? trimmed : null;
}

function computeP95(sortedValues: number[]): number | null {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(0.95 * sortedValues.length) - 1)
  );
  return Math.round(sortedValues[idx]!);
}

export class AnalyticsService {
  constructor(
    private readonly db: D1Database,
    private readonly salt: string = "ecoturni-anon-v1"
  ) {}

  async record(input: AnalyticsEventInput): Promise<void> {
    try {
      const eventType = sanitizeToken(input.eventType, 48) ?? "unknown";
      const channel = sanitizeToken(input.channel, 32) ?? "unknown";
      const chatScope = sanitizeToken(input.chatScope, 32) ?? "unknown";
      const status = sanitizeToken(input.status ?? "ok", 24) ?? "ok";
      const action = sanitizeToken(input.action, 64);
      const llmProvider = sanitizeToken(input.llmProvider, 32);
      const llmModel = sanitizeToken(input.llmModel, 64);
      const errorCode = sanitizeErrorField(input.errorCode);
      const latencyMs =
        typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
          ? Math.round(input.latencyMs)
          : null;

      const anonUserId = input.anonUserId
        ? sanitizeAnonId(input.anonUserId)
        : input.rawUserId
          ? await anonymizeUserId(channel, input.rawUserId, this.salt)
          : null;

      const anonGroupId = input.anonGroupId
        ? sanitizeAnonId(input.anonGroupId)
        : input.rawGroupId
          ? await anonymizeGroupId(input.rawGroupId, this.salt)
          : null;

      // Structured anonymous log for Cloudflare Workers Observability
      console.log(
        JSON.stringify({
          log_kind: "analytics",
          event_type: eventType,
          channel,
          chat_scope: chatScope,
          anon_user_id: anonUserId,
          anon_group_id: anonGroupId,
          action,
          status,
          llm_provider: llmProvider,
          llm_model: llmModel,
          latency_ms: latencyMs,
          error_code: errorCode,
        })
      );

      await this.db
        .prepare(
          `INSERT INTO analytics_events (
             id, event_type, channel, chat_scope, anon_user_id, anon_group_id,
             action, status, llm_provider, llm_model, latency_ms, error_code
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          eventType,
          channel,
          chatScope,
          anonUserId,
          anonGroupId,
          action,
          status,
          llmProvider,
          llmModel,
          latencyMs,
          errorCode
        )
        .run();
    } catch {
      // Never break user-facing bot flows on telemetry failures
    }
  }

  async pruneOldEvents(retentionDays = 90): Promise<number> {
    try {
      const days = Math.max(1, Math.floor(retentionDays));
      const modifier = `-${days} days`;
      const res = await this.db
        .prepare("DELETE FROM analytics_events WHERE created_at < datetime('now', ?)")
        .bind(modifier)
        .run();
      return Number(res.meta?.changes ?? 0);
    } catch {
      return 0;
    }
  }

  async getDashboardData(params: {
    hours: number;
    status?: string;
    eventType?: string;
    anonUserId?: string;
    anonGroupId?: string;
    limit?: number;
  }): Promise<AnalyticsDashboardData> {
    const windowHours = Math.min(2160, Math.max(1, Math.floor(params.hours || 168)));
    const limit = Math.min(100, Math.max(1, Math.floor(params.limit || 50)));
    const timeModifier = `-${windowHours} hours`;

    const conditions: string[] = ["created_at >= datetime('now', ?)"];
    const bindings: unknown[] = [timeModifier];

    const statusFilter = sanitizeToken(params.status, 24);
    if (statusFilter) {
      conditions.push("status = ?");
      bindings.push(statusFilter);
    }
    const eventTypeFilter = sanitizeToken(params.eventType, 48);
    if (eventTypeFilter) {
      conditions.push("event_type = ?");
      bindings.push(eventTypeFilter);
    }
    const anonUserFilter = sanitizeAnonId(params.anonUserId);
    if (anonUserFilter) {
      conditions.push("anon_user_id = ?");
      bindings.push(anonUserFilter);
    }
    const anonGroupFilter = sanitizeAnonId(params.anonGroupId);
    if (anonGroupFilter) {
      conditions.push("anon_group_id = ?");
      bindings.push(anonGroupFilter);
    }

    const whereSql = conditions.join(" AND ");

    const [
      totalsRow,
      latencyRowsRes,
      topActionsRes,
      llmProvidersRes,
      channelsRes,
      errorsRes,
      recentRes,
    ] = await Promise.all([
      this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_events,
             COUNT(DISTINCT anon_user_id) AS unique_users,
             COUNT(DISTINCT anon_group_id) AS unique_groups,
             SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
             SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END) AS error_count,
             SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
             AVG(latency_ms) AS avg_latency_ms
           FROM analytics_events
           WHERE ${whereSql}`
        )
        .bind(...bindings)
        .first<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT latency_ms
           FROM analytics_events
           WHERE ${whereSql} AND latency_ms IS NOT NULL
           ORDER BY latency_ms ASC
           LIMIT 2000`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             COALESCE(action, '(none)') AS action,
             event_type,
             COUNT(*) AS cnt,
             SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END) AS err_cnt,
             AVG(latency_ms) AS avg_latency_ms
           FROM analytics_events
           WHERE ${whereSql}
           GROUP BY COALESCE(action, '(none)'), event_type
           ORDER BY cnt DESC
           LIMIT 15`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             llm_provider,
             COALESCE(llm_model, '(default)') AS llm_model,
             COUNT(*) AS calls,
             SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END) AS err_cnt,
             AVG(latency_ms) AS avg_latency_ms
           FROM analytics_events
           WHERE ${whereSql} AND llm_provider IS NOT NULL
           GROUP BY llm_provider, COALESCE(llm_model, '(default)')
           ORDER BY calls DESC
           LIMIT 15`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             channel,
             chat_scope,
             COUNT(*) AS cnt,
             SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END) AS err_cnt
           FROM analytics_events
           WHERE ${whereSql}
           GROUP BY channel, chat_scope
           ORDER BY cnt DESC
           LIMIT 15`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             error_code,
             COUNT(*) AS cnt
           FROM analytics_events
           WHERE ${whereSql} AND error_code IS NOT NULL
           GROUP BY error_code
           ORDER BY cnt DESC
           LIMIT 10`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             id, created_at, event_type, channel, chat_scope,
             anon_user_id, anon_group_id, action, status,
             llm_provider, llm_model, latency_ms, error_code
           FROM analytics_events
           WHERE ${whereSql}
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .bind(...bindings, limit)
        .all<Record<string, unknown>>(),
    ]);

    const sortedLatencies = (latencyRowsRes.results ?? [])
      .map((r) => Number(r.latency_ms))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);

    const avgRaw = totalsRow?.avg_latency_ms;
    const avgLatencyMs =
      avgRaw !== null && avgRaw !== undefined && Number.isFinite(Number(avgRaw))
        ? Math.round(Number(avgRaw))
        : null;

    return {
      windowHours,
      generatedAtIso: new Date().toISOString(),
      totals: {
        totalEvents: Number(totalsRow?.total_events ?? 0),
        uniqueUsers: Number(totalsRow?.unique_users ?? 0),
        uniqueGroups: Number(totalsRow?.unique_groups ?? 0),
        okCount: Number(totalsRow?.ok_count ?? 0),
        errorCount: Number(totalsRow?.error_count ?? 0),
        blockedCount: Number(totalsRow?.blocked_count ?? 0),
        avgLatencyMs,
        p95LatencyMs: computeP95(sortedLatencies),
      },
      topActions: (topActionsRes.results ?? []).map((r) => ({
        action: String(r.action),
        eventType: String(r.event_type),
        count: Number(r.cnt ?? 0),
        errorCount: Number(r.err_cnt ?? 0),
        avgLatencyMs:
          r.avg_latency_ms !== null && r.avg_latency_ms !== undefined
            ? Math.round(Number(r.avg_latency_ms))
            : null,
      })),
      llmProviders: (llmProvidersRes.results ?? []).map((r) => ({
        llmProvider: String(r.llm_provider),
        llmModel: String(r.llm_model),
        calls: Number(r.calls ?? 0),
        errorCount: Number(r.err_cnt ?? 0),
        avgLatencyMs:
          r.avg_latency_ms !== null && r.avg_latency_ms !== undefined
            ? Math.round(Number(r.avg_latency_ms))
            : null,
      })),
      channels: (channelsRes.results ?? []).map((r) => ({
        channel: String(r.channel),
        chatScope: String(r.chat_scope),
        count: Number(r.cnt ?? 0),
        errorCount: Number(r.err_cnt ?? 0),
      })),
      errorBreakdown: (errorsRes.results ?? []).map((r) => ({
        errorCode: String(r.error_code),
        count: Number(r.cnt ?? 0),
      })),
      recentEvents: (recentRes.results ?? []).map((r) => ({
        id: String(r.id),
        createdAt: String(r.created_at),
        eventType: String(r.event_type),
        channel: String(r.channel),
        chatScope: String(r.chat_scope),
        anonUserId: r.anon_user_id ? String(r.anon_user_id) : null,
        anonGroupId: r.anon_group_id ? String(r.anon_group_id) : null,
        action: r.action ? String(r.action) : null,
        status: String(r.status),
        llmProvider: r.llm_provider ? String(r.llm_provider) : null,
        llmModel: r.llm_model ? String(r.llm_model) : null,
        latencyMs:
          r.latency_ms !== null && r.latency_ms !== undefined
            ? Number(r.latency_ms)
            : null,
        errorCode: r.error_code ? String(r.error_code) : null,
      })),
    };
  }

  async getUserYearInteractionCounts(params: {
    channel: string;
    rawUserId: string;
    year: number;
    rawGroupId?: string;
  }): Promise<{ totalInteractions: number; wasteQuestions: number }> {
    try {
      const anonUserId = await anonymizeUserId(params.channel, params.rawUserId, this.salt);
      const yearStart = `${params.year}-01-01 00:00:00`;
      const yearEnd = `${params.year}-12-31 23:59:59`;

      const conditions = [
        "anon_user_id = ?",
        "created_at >= ?",
        "created_at <= ?",
        "status = 'ok'",
        "event_type IN ('command', 'natural_language')",
      ];
      const bindings: unknown[] = [anonUserId, yearStart, yearEnd];

      if (params.rawGroupId) {
        const anonGroupId = await anonymizeGroupId(params.rawGroupId, this.salt);
        conditions.push("anon_group_id = ?");
        bindings.push(anonGroupId);
      }

      const row = await this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_interactions,
             SUM(CASE WHEN action IN ('cmd_dove', 'waste_question') THEN 1 ELSE 0 END) AS waste_questions
           FROM analytics_events
           WHERE ${conditions.join(" AND ")}`
        )
        .bind(...bindings)
        .first<Record<string, unknown>>();

      return {
        totalInteractions: Number(row?.total_interactions ?? 0),
        wasteQuestions: Number(row?.waste_questions ?? 0),
      };
    } catch {
      return { totalInteractions: 0, wasteQuestions: 0 };
    }
  }
}
