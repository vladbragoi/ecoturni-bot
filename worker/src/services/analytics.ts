/**
 * Strictly Anonymous Analytics & Debugging Telemetry Service.
 *
 * Guarantees zero PII in D1 and logs:
 * - User IDs and Group IDs are pseudonymized via salted SHA-256 (`u_<16hex>` / `g_<16hex>`).
 * - Never stores names, usernames/handles, phone numbers, chat IDs, message text, or URLs.
 * - Errors are mapped exclusively to bounded safe error codes.
 * - Dual-writes permanent monthly rollups and supports versioned annual recap snapshots
 *   so analytics stay durable across years, schema changes, and future features.
 */

const encoder = new TextEncoder();

export type AnalyticsMetadataValue = string | number | boolean | null;
export type AnalyticsMetadata = Record<string, AnalyticsMetadataValue>;

export type AnnualRecapDeliveryStatus = "sent" | "unreachable" | "skipped" | "on_demand";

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
  metadata?: AnalyticsMetadata | null;
  now?: Date;
}

function mapAnalyticsBinCategory(rawBin: string): string {
  const norm = rawBin
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (/carta|carton/.test(norm)) return "Carta";
  if (/plastic|metall|lattin|allumini|multi/.test(norm)) return "Plastica/Metalli";
  if (/umido|organic|cucin/.test(norm)) return "Umido";
  if (/vetro/.test(norm)) return "Vetro";
  if (/secco|indiff|resid/.test(norm)) return "Secco";
  if (/verde|sfalc|potat|giardin/.test(norm)) return "Verde";
  return "Altro";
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
  metadata: AnalyticsMetadata | null;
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

export interface AnnualMonthlyTrendRow {
  yearMonth: string;
  totalEvents: number;
  uniqueUsers: number;
  uniqueGroups: number;
  errorCount: number;
  totalShifts: number;
  completedShifts: number;
}

export interface AnnualFeatureStat {
  eventType: string;
  action: string;
  count: number;
  uniqueUsers: number;
  errorCount: number;
  avgLatencyMs: number | null;
}

export interface AnnualDomainMetrics {
  activeGroups: number;
  activeHouseholds: number;
  totalShifts: number;
  completedShifts: number;
  skippedShifts: number;
  completionRatePct: number;
  swapsTotal: number;
  swapsAccepted: number;
  swapsRejected: number;
  swapsPending: number;
  topBins: Array<{ binName: string; count: number }>;
}

export interface AnnualRecapDeliveryStats {
  sent: number;
  skipped: number;
  unreachable: number;
  total: number;
  snapshotsCount: number;
  schemaVersions: number[];
}

export interface AnnualSnapshotRow {
  recapYear: number;
  anonUserId: string;
  channel: string;
  schemaVersion: number;
  deliveryStatus: AnnualRecapDeliveryStatus;
  computedAt: string;
  metrics: Record<string, unknown>;
}

export interface AnnualRollupRow {
  yearMonth: string;
  eventType: string;
  action: string;
  channel: string;
  chatScope: string;
  status: string;
  anonUserId: string;
  anonGroupId: string;
  eventCount: number;
  latencySumMs: number;
  latencyCount: number;
  updatedAt: string;
}

export interface AnnualAnalyticsReport {
  year: number;
  generatedAtIso: string;
  availableYears: number[];
  totals: {
    totalEvents: number;
    uniqueUsers: number;
    uniqueGroups: number;
    okCount: number;
    errorCount: number;
    blockedCount: number;
    avgLatencyMs: number | null;
  };
  monthlyTrend: AnnualMonthlyTrendRow[];
  featureBreakdown: AnnualFeatureStat[];
  domainMetrics: AnnualDomainMetrics;
  recapDelivery: AnnualRecapDeliveryStats;
  snapshotsPreview: AnnualSnapshotRow[];
}

export interface AnnualExportDataset {
  year: number;
  generatedAtIso: string;
  summary: AnnualAnalyticsReport;
  rollups: AnnualRollupRow[];
  snapshots: AnnualSnapshotRow[];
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

function sanitizeMetadataKey(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || null;
}

/** Sanitizes extensible flat event metadata (strictly zero free text / zero PII). */
export function sanitizeAnalyticsMetadata(
  raw?: AnalyticsMetadata | null
): AnalyticsMetadata | null {
  if (!raw || typeof raw !== "object") return null;
  const out: AnalyticsMetadata = {};
  let count = 0;

  for (const [rawKey, value] of Object.entries(raw)) {
    if (count >= 16) break;
    const key = sanitizeMetadataKey(rawKey);
    if (!key) continue;

    if (value === null || typeof value === "boolean") {
      out[key] = value;
      count++;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      out[key] = Math.round(value * 100) / 100;
      count++;
    } else if (typeof value === "string") {
      const cleaned = sanitizeToken(value, 48);
      if (cleaned !== null) {
        out[key] = cleaned;
        count++;
      }
    }
  }

  return count > 0 ? out : null;
}

const FORBIDDEN_SNAPSHOT_KEYS = new Set([
  "displayname",
  "display_name",
  "name",
  "username",
  "handle",
  "phone",
  "phone_or_handle",
  "email",
  "chatid",
  "chat_id",
  "externalchatid",
  "external_chat_id",
  "externaluserid",
  "external_user_id",
  "rawuserid",
  "raw_user_id",
  "groupname",
  "group_name",
  "householdlabel",
  "household_label",
  "message",
  "text",
  "url",
]);

function sanitizeSnapshotValue(value: unknown, depth = 0): unknown {
  if (depth > 2) return null;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  }
  if (typeof value === "string") {
    return value
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 80);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => sanitizeSnapshotValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let keys = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (keys >= 24) break;
      const normalized = k.trim();
      if (!normalized || FORBIDDEN_SNAPSHOT_KEYS.has(normalized.toLowerCase())) continue;
      out[normalized.slice(0, 40)] = sanitizeSnapshotValue(v, depth + 1);
      keys++;
    }
    return out;
  }
  return null;
}

function sanitizeSnapshotMetrics(raw: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeSnapshotValue(raw, 0);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {};
}

function parseJsonObject<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : null;
  } catch {
    return null;
  }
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

function clampYear(raw: number): number {
  const fallback = new Date().getUTCFullYear();
  if (!Number.isFinite(raw)) return fallback;
  const rounded = Math.trunc(raw);
  return rounded >= 2020 && rounded <= 2100 ? rounded : fallback;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let str: string;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object") {
    str = JSON.stringify(value);
  } else {
    str = String(value);
  }
  // Neutralize spreadsheet formula injection on string cells
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatAnnualExportCsv(
  data: AnnualExportDataset,
  dataset: "rollups" | "snapshots"
): string {
  if (dataset === "snapshots") {
    const header = [
      "recap_year",
      "anon_user_id",
      "channel",
      "schema_version",
      "delivery_status",
      "computed_at",
      "metrics_json",
    ];
    const rows = data.snapshots.map((row) =>
      [
        row.recapYear,
        row.anonUserId,
        row.channel,
        row.schemaVersion,
        row.deliveryStatus,
        row.computedAt,
        row.metrics,
      ]
        .map(escapeCsvCell)
        .join(",")
    );
    return [header.join(","), ...rows].join("\n") + "\n";
  }

  const header = [
    "year_month",
    "event_type",
    "action",
    "channel",
    "chat_scope",
    "status",
    "anon_user_id",
    "anon_group_id",
    "event_count",
    "latency_sum_ms",
    "latency_count",
    "updated_at",
  ];
  const rows = data.rollups.map((row) =>
    [
      row.yearMonth,
      row.eventType,
      row.action,
      row.channel,
      row.chatScope,
      row.status,
      row.anonUserId,
      row.anonGroupId,
      row.eventCount,
      row.latencySumMs,
      row.latencyCount,
      row.updatedAt,
    ]
      .map(escapeCsvCell)
      .join(",")
  );
  return [header.join(","), ...rows].join("\n") + "\n";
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
      const metadata = sanitizeAnalyticsMetadata(input.metadata);
      const metadataJson = metadata ? JSON.stringify(metadata) : null;
      const latencyMs =
        typeof input.latencyMs === "number" &&
        Number.isFinite(input.latencyMs) &&
        input.latencyMs >= 0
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
          ...(metadata ? { metadata } : {}),
        })
      );

      const nowDate = input.now ?? new Date();
      const createdAtIso = nowDate.toISOString().replace("T", " ").slice(0, 19);
      const yearMonth = createdAtIso.slice(0, 7);

      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO analytics_events (
               id, created_at, event_type, channel, chat_scope, anon_user_id, anon_group_id,
               action, status, llm_provider, llm_model, latency_ms, error_code, metadata_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            createdAtIso,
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
            errorCode,
            metadataJson
          ),
        // Permanent monthly rollup (never pruned)
        this.db
          .prepare(
            `INSERT INTO analytics_monthly_rollups (
               year_month, event_type, action, channel, chat_scope, status,
               anon_user_id, anon_group_id, event_count, latency_sum_ms, latency_count, updated_at
             ) VALUES (
               ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?
             )
             ON CONFLICT(year_month, event_type, action, channel, chat_scope, status, anon_user_id, anon_group_id)
             DO UPDATE SET
               event_count = event_count + 1,
               latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms,
               latency_count = latency_count + excluded.latency_count,
               updated_at = excluded.updated_at`
          )
          .bind(
            yearMonth,
            eventType,
            action ?? "",
            channel,
            chatScope,
            status,
            anonUserId ?? "",
            anonGroupId ?? "",
            latencyMs ?? 0,
            latencyMs !== null ? 1 : 0,
            createdAtIso
          ),
      ]);
    } catch (err) {
      // Never break user-facing bot flows on telemetry failures, but emit a safe diagnostic log
      console.error(
        JSON.stringify({
          message: "analytics_record_failed",
          error_code: sanitizeErrorCode(err),
        })
      );
    }
  }

  /** Prunes only raw analytics_events; monthly rollups and annual snapshots are permanent. */
  async pruneOldEvents(retentionDays = 400): Promise<number> {
    try {
      const days = Math.max(1, Math.floor(retentionDays));
      const modifier = `-${days} days`;
      const res = await this.db
        .prepare("DELETE FROM analytics_events WHERE created_at < datetime('now', ?)")
        .bind(modifier)
        .run();
      return Number(res.meta?.changes ?? 0);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "analytics_prune_failed",
          error_code: sanitizeErrorCode(err),
        })
      );
      return 0;
    }
  }

  async recordAnnualRecapSnapshot(params: {
    channel: string;
    rawUserId: string;
    year: number;
    schemaVersion: number;
    deliveryStatus: AnnualRecapDeliveryStatus;
    metrics: Record<string, unknown>;
  }): Promise<void> {
    try {
      const channel = sanitizeToken(params.channel, 32) ?? "unknown";
      const anonUserId = await anonymizeUserId(channel, params.rawUserId, this.salt);
      const year = clampYear(params.year);
      const schemaVersion = Math.max(1, Math.trunc(params.schemaVersion || 1));
      const safeMetrics = sanitizeSnapshotMetrics(params.metrics);

      await this.db
        .prepare(
          `INSERT INTO analytics_annual_snapshots (
             recap_year, anon_user_id, channel, schema_version, delivery_status, metrics_json, computed_at
           ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(recap_year, anon_user_id)
           DO UPDATE SET
             channel = excluded.channel,
             schema_version = excluded.schema_version,
             delivery_status = CASE
               WHEN analytics_annual_snapshots.delivery_status = 'sent' AND excluded.delivery_status = 'on_demand'
                 THEN 'sent'
               ELSE excluded.delivery_status
             END,
             metrics_json = excluded.metrics_json,
             computed_at = datetime('now')`
        )
        .bind(
          year,
          anonUserId,
          channel,
          schemaVersion,
          params.deliveryStatus,
          JSON.stringify(safeMetrics)
        )
        .run();
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "analytics_snapshot_failed",
          error_code: sanitizeErrorCode(err),
        })
      );
    }
  }

  async getDashboardData(params: {
    hours: number;
    status?: string;
    eventType?: string;
    action?: string;
    anonUserId?: string;
    anonGroupId?: string;
    limit?: number;
  }): Promise<AnalyticsDashboardData> {
    const windowHours = Math.min(8760, Math.max(1, Math.floor(params.hours || 168)));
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
    const actionFilter = sanitizeToken(params.action, 64);
    if (actionFilter) {
      conditions.push("action = ?");
      bindings.push(actionFilter);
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
           ORDER BY created_at DESC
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
             llm_provider, llm_model, latency_ms, error_code, metadata_json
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
        metadata: parseJsonObject<AnalyticsMetadata>(r.metadata_json),
      })),
    };
  }

  /** Durable annual interaction counts backed by permanent monthly rollups. */
  async getUserYearInteractionCounts(params: {
    channel: string;
    rawUserId: string;
    year: number;
    rawGroupId?: string;
  }): Promise<{ totalInteractions: number; wasteQuestions: number }> {
    try {
      const anonUserId = await anonymizeUserId(params.channel, params.rawUserId, this.salt);
      const yearStart = `${params.year}-01`;
      const yearEnd = `${params.year}-12`;

      const conditions = [
        "anon_user_id = ?",
        "year_month >= ?",
        "year_month <= ?",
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
             COALESCE(SUM(event_count), 0) AS total_interactions,
             COALESCE(SUM(CASE WHEN action IN ('cmd_dove', 'waste_question') THEN event_count ELSE 0 END), 0) AS waste_questions
           FROM analytics_monthly_rollups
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

  /** Aggregated, zero-PII annual report combining permanent rollups, domain metrics, and versioned snapshots. */
  async getAnnualAnalytics(params: { year: number }): Promise<AnnualAnalyticsReport> {
    const year = clampYear(params.year);
    const ymStart = `${year}-01`;
    const ymEnd = `${year}-12`;
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const [
      rollupYearsRes,
      shiftYearsRes,
      snapshotYearsRes,
      totalsRow,
      monthlyRollupsRes,
      featureRes,
      monthlyShiftsRes,
      domainRow,
      swapsRow,
      binsRes,
      deliveryRes,
      snapshotMetaRes,
      snapshotsPreviewRes,
    ] = await Promise.all([
      this.db
        .prepare(
          `SELECT DISTINCT CAST(substr(year_month, 1, 4) AS INTEGER) AS y
           FROM analytics_monthly_rollups
           WHERE length(year_month) >= 4`
        )
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT DISTINCT CAST(substr(shift_date, 1, 4) AS INTEGER) AS y
           FROM shifts
           WHERE length(shift_date) >= 4`
        )
        .all<Record<string, unknown>>(),

      this.db
        .prepare(`SELECT DISTINCT recap_year AS y FROM analytics_annual_snapshots`)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             COALESCE(SUM(event_count), 0) AS total_events,
             COUNT(DISTINCT NULLIF(anon_user_id, '')) AS unique_users,
             COUNT(DISTINCT NULLIF(anon_group_id, '')) AS unique_groups,
             COALESCE(SUM(CASE WHEN status = 'ok' THEN event_count ELSE 0 END), 0) AS ok_count,
             COALESCE(SUM(CASE WHEN status IN ('error', 'timeout') THEN event_count ELSE 0 END), 0) AS error_count,
             COALESCE(SUM(CASE WHEN status = 'blocked' THEN event_count ELSE 0 END), 0) AS blocked_count,
             COALESCE(SUM(latency_sum_ms), 0) AS latency_sum_ms,
             COALESCE(SUM(latency_count), 0) AS latency_count
           FROM analytics_monthly_rollups
           WHERE year_month >= ? AND year_month <= ?`
        )
        .bind(ymStart, ymEnd)
        .first<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             year_month,
             COALESCE(SUM(event_count), 0) AS total_events,
             COUNT(DISTINCT NULLIF(anon_user_id, '')) AS unique_users,
             COUNT(DISTINCT NULLIF(anon_group_id, '')) AS unique_groups,
             COALESCE(SUM(CASE WHEN status IN ('error', 'timeout') THEN event_count ELSE 0 END), 0) AS error_count
           FROM analytics_monthly_rollups
           WHERE year_month >= ? AND year_month <= ?
           GROUP BY year_month
           ORDER BY year_month ASC`
        )
        .bind(ymStart, ymEnd)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             event_type,
             COALESCE(NULLIF(action, ''), '(none)') AS action,
             COALESCE(SUM(event_count), 0) AS cnt,
             COUNT(DISTINCT NULLIF(anon_user_id, '')) AS unique_users,
             COALESCE(SUM(CASE WHEN status IN ('error', 'timeout') THEN event_count ELSE 0 END), 0) AS err_cnt,
             COALESCE(SUM(latency_sum_ms), 0) AS latency_sum_ms,
             COALESCE(SUM(latency_count), 0) AS latency_count
           FROM analytics_monthly_rollups
           WHERE year_month >= ? AND year_month <= ?
           GROUP BY event_type, COALESCE(NULLIF(action, ''), '(none)')
           ORDER BY cnt DESC
           LIMIT 50`
        )
        .bind(ymStart, ymEnd)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             substr(shift_date, 1, 7) AS year_month,
             COUNT(*) AS total_shifts,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_shifts
           FROM shifts
           WHERE shift_date BETWEEN ? AND ?
           GROUP BY substr(shift_date, 1, 7)
           ORDER BY year_month ASC`
        )
        .bind(yearStart, yearEnd)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             COUNT(DISTINCT group_id) AS active_groups,
             COUNT(DISTINCT household_id) AS active_households,
             COUNT(*) AS total_shifts,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_shifts,
             SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_shifts
           FROM shifts
           WHERE shift_date BETWEEN ? AND ?`
        )
        .bind(yearStart, yearEnd)
        .first<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT
             COUNT(*) AS swaps_total,
             SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS swaps_accepted,
             SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS swaps_rejected,
             SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS swaps_pending
           FROM shift_swaps
           WHERE (requester_week_start BETWEEN ? AND ? OR target_week_start BETWEEN ? AND ?)`
        )
        .bind(yearStart, yearEnd, yearStart, yearEnd)
        .first<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT bin_name, COUNT(*) AS cnt
           FROM shifts
           WHERE shift_date BETWEEN ? AND ?
           GROUP BY bin_name`
        )
        .bind(yearStart, yearEnd)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT status, COUNT(*) AS cnt
           FROM year_end_recaps_sent
           WHERE recap_year = ?
           GROUP BY status`
        )
        .bind(year)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT schema_version, COUNT(*) AS cnt
           FROM analytics_annual_snapshots
           WHERE recap_year = ?
           GROUP BY schema_version
           ORDER BY schema_version ASC`
        )
        .bind(year)
        .all<Record<string, unknown>>(),

      this.db
        .prepare(
          `SELECT recap_year, anon_user_id, channel, schema_version, delivery_status, metrics_json, computed_at
           FROM analytics_annual_snapshots
           WHERE recap_year = ?
           ORDER BY computed_at DESC
           LIMIT 25`
        )
        .bind(year)
        .all<Record<string, unknown>>(),
    ]);

    const yearSet = new Set<number>([year]);
    for (const res of [rollupYearsRes, shiftYearsRes, snapshotYearsRes]) {
      for (const r of res.results ?? []) {
        const y = Number(r.y);
        if (Number.isInteger(y) && y >= 2020 && y <= 2100) {
          yearSet.add(y);
        }
      }
    }
    const availableYears = Array.from(yearSet).sort((a, b) => b - a);

    const rollupByMonth = new Map<
      string,
      { totalEvents: number; uniqueUsers: number; uniqueGroups: number; errorCount: number }
    >();
    for (const r of monthlyRollupsRes.results ?? []) {
      rollupByMonth.set(String(r.year_month), {
        totalEvents: Number(r.total_events ?? 0),
        uniqueUsers: Number(r.unique_users ?? 0),
        uniqueGroups: Number(r.unique_groups ?? 0),
        errorCount: Number(r.error_count ?? 0),
      });
    }

    const shiftsByMonth = new Map<string, { totalShifts: number; completedShifts: number }>();
    for (const r of monthlyShiftsRes.results ?? []) {
      shiftsByMonth.set(String(r.year_month), {
        totalShifts: Number(r.total_shifts ?? 0),
        completedShifts: Number(r.completed_shifts ?? 0),
      });
    }

    const monthlyTrend: AnnualMonthlyTrendRow[] = [];
    for (let m = 1; m <= 12; m++) {
      const ym = `${year}-${String(m).padStart(2, "0")}`;
      const ev = rollupByMonth.get(ym);
      const sh = shiftsByMonth.get(ym);
      monthlyTrend.push({
        yearMonth: ym,
        totalEvents: ev?.totalEvents ?? 0,
        uniqueUsers: ev?.uniqueUsers ?? 0,
        uniqueGroups: ev?.uniqueGroups ?? 0,
        errorCount: ev?.errorCount ?? 0,
        totalShifts: sh?.totalShifts ?? 0,
        completedShifts: sh?.completedShifts ?? 0,
      });
    }

    const binCounts = new Map<string, { label: string; count: number }>();
    for (const r of binsRes.results ?? []) {
      const rawBin = String(r.bin_name ?? "").trim();
      if (!rawBin) continue;
      const label = mapAnalyticsBinCategory(rawBin);
      const cnt = Number(r.cnt ?? 0);
      const existing = binCounts.get(label);
      if (existing) {
        existing.count += cnt;
      } else {
        binCounts.set(label, { label, count: cnt });
      }
    }
    const topBins = Array.from(binCounts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 10)
      .map((b) => ({ binName: b.label, count: b.count }));

    let sent = 0;
    let skipped = 0;
    let unreachable = 0;
    for (const r of deliveryRes.results ?? []) {
      const st = String(r.status);
      const cnt = Number(r.cnt ?? 0);
      if (st === "sent") sent = cnt;
      else if (st === "skipped") skipped = cnt;
      else if (st === "unreachable") unreachable = cnt;
    }

    let snapshotsCount = 0;
    const schemaVersions: number[] = [];
    for (const r of snapshotMetaRes.results ?? []) {
      const v = Number(r.schema_version ?? 0);
      if (v > 0) schemaVersions.push(v);
      snapshotsCount += Number(r.cnt ?? 0);
    }

    const totalShifts = Number(domainRow?.total_shifts ?? 0);
    const completedShifts = Number(domainRow?.completed_shifts ?? 0);
    const completionRatePct =
      totalShifts > 0 ? Math.round((completedShifts / totalShifts) * 100) : 0;

    const totalLatencySum = Number(totalsRow?.latency_sum_ms ?? 0);
    const totalLatencyCount = Number(totalsRow?.latency_count ?? 0);

    return {
      year,
      generatedAtIso: new Date().toISOString(),
      availableYears,
      totals: {
        totalEvents: Number(totalsRow?.total_events ?? 0),
        uniqueUsers: Number(totalsRow?.unique_users ?? 0),
        uniqueGroups: Number(totalsRow?.unique_groups ?? 0),
        okCount: Number(totalsRow?.ok_count ?? 0),
        errorCount: Number(totalsRow?.error_count ?? 0),
        blockedCount: Number(totalsRow?.blocked_count ?? 0),
        avgLatencyMs:
          totalLatencyCount > 0 ? Math.round(totalLatencySum / totalLatencyCount) : null,
      },
      monthlyTrend,
      featureBreakdown: (featureRes.results ?? []).map((r) => {
        const lSum = Number(r.latency_sum_ms ?? 0);
        const lCnt = Number(r.latency_count ?? 0);
        return {
          eventType: String(r.event_type),
          action: String(r.action),
          count: Number(r.cnt ?? 0),
          uniqueUsers: Number(r.unique_users ?? 0),
          errorCount: Number(r.err_cnt ?? 0),
          avgLatencyMs: lCnt > 0 ? Math.round(lSum / lCnt) : null,
        };
      }),
      domainMetrics: {
        activeGroups: Number(domainRow?.active_groups ?? 0),
        activeHouseholds: Number(domainRow?.active_households ?? 0),
        totalShifts,
        completedShifts,
        skippedShifts: Number(domainRow?.skipped_shifts ?? 0),
        completionRatePct,
        swapsTotal: Number(swapsRow?.swaps_total ?? 0),
        swapsAccepted: Number(swapsRow?.swaps_accepted ?? 0),
        swapsRejected: Number(swapsRow?.swaps_rejected ?? 0),
        swapsPending: Number(swapsRow?.swaps_pending ?? 0),
        topBins,
      },
      recapDelivery: {
        sent,
        skipped,
        unreachable,
        total: sent + skipped + unreachable,
        snapshotsCount,
        schemaVersions,
      },
      snapshotsPreview: (snapshotsPreviewRes.results ?? []).map((r) => ({
        recapYear: Number(r.recap_year),
        anonUserId: String(r.anon_user_id),
        channel: String(r.channel),
        schemaVersion: Number(r.schema_version),
        deliveryStatus: String(r.delivery_status) as AnnualRecapDeliveryStatus,
        computedAt: String(r.computed_at),
        metrics: parseJsonObject<Record<string, unknown>>(r.metrics_json) ?? {},
      })),
    };
  }

  /** Exports the complete zero-PII annual analytics dataset (summary, rollups, snapshots). */
  async exportAnnualDataset(params: {
    year: number;
    dataset?: "all" | "summary" | "rollups" | "snapshots";
  }): Promise<AnnualExportDataset> {
    const year = clampYear(params.year);
    const dataset = params.dataset ?? "all";
    const ymStart = `${year}-01`;
    const ymEnd = `${year}-12`;

    const needSummary = dataset === "all" || dataset === "summary";
    const needRollups = dataset === "all" || dataset === "rollups";
    const needSnapshots = dataset === "all" || dataset === "snapshots";

    const [summary, rollupsRes, snapshotsRes] = await Promise.all([
      needSummary ? this.getAnnualAnalytics({ year }) : Promise.resolve(null),
      needRollups
        ? this.db
            .prepare(
              `SELECT
                 year_month, event_type, action, channel, chat_scope, status,
                 anon_user_id, anon_group_id, event_count, latency_sum_ms, latency_count, updated_at
               FROM analytics_monthly_rollups
               WHERE year_month >= ? AND year_month <= ?
               ORDER BY year_month ASC, event_count DESC`
            )
            .bind(ymStart, ymEnd)
            .all<Record<string, unknown>>()
        : Promise.resolve({ results: [] as Record<string, unknown>[] }),
      needSnapshots
        ? this.db
            .prepare(
              `SELECT recap_year, anon_user_id, channel, schema_version, delivery_status, metrics_json, computed_at
               FROM analytics_annual_snapshots
               WHERE recap_year = ?
               ORDER BY computed_at DESC`
            )
            .bind(year)
            .all<Record<string, unknown>>()
        : Promise.resolve({ results: [] as Record<string, unknown>[] }),
    ]);

    return {
      year,
      generatedAtIso: new Date().toISOString(),
      summary: summary as AnnualAnalyticsReport,
      rollups: (rollupsRes.results ?? []).map((r) => ({
        yearMonth: String(r.year_month),
        eventType: String(r.event_type),
        action: String(r.action),
        channel: String(r.channel),
        chatScope: String(r.chat_scope),
        status: String(r.status),
        anonUserId: String(r.anon_user_id),
        anonGroupId: String(r.anon_group_id),
        eventCount: Number(r.event_count ?? 0),
        latencySumMs: Number(r.latency_sum_ms ?? 0),
        latencyCount: Number(r.latency_count ?? 0),
        updatedAt: String(r.updated_at),
      })),
      snapshots: (snapshotsRes.results ?? []).map((r) => ({
        recapYear: Number(r.recap_year),
        anonUserId: String(r.anon_user_id),
        channel: String(r.channel),
        schemaVersion: Number(r.schema_version),
        deliveryStatus: String(r.delivery_status) as AnnualRecapDeliveryStatus,
        computedAt: String(r.computed_at),
        metrics: parseJsonObject<Record<string, unknown>>(r.metrics_json) ?? {},
      })),
    };
  }
}
