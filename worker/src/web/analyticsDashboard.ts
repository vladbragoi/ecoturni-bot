/**
 * Separate Authenticated Anonymous Analytics & Debugging Dashboard (/admin/analytics).
 *
 * Strictly zero PII: displays only aggregated metrics and recent rows keyed by
 * salted pseudonymized IDs (`u_...` / `g_...`).
 * Zero <script> tags so strict CSP (`default-src 'none'; style-src 'unsafe-inline'`) applies.
 */

import type {
  AnalyticsDashboardData,
  AnalyticsMetadata,
  AnnualAnalyticsReport,
} from "../services/analytics.js";
import { escapeHtml } from "./html.js";

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value} ms`;
}

function formatMetadataSummary(metadata: AnalyticsMetadata | null): string {
  if (!metadata) return "";
  const entries = Object.entries(metadata);
  if (entries.length === 0) return "";
  const text = entries.map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`).join(" · ");
  return `<div class="meta-kv"><code>${escapeHtml(text)}</code></div>`;
}

function buildFilterUrl(
  basePath: string,
  params: {
    hours: number;
    year?: number;
    status?: string;
    eventType?: string;
    action?: string;
    anonUserId?: string;
    anonGroupId?: string;
  }
): string {
  const qs = new URLSearchParams();
  qs.set("hours", String(params.hours));
  if (params.year) qs.set("year", String(params.year));
  if (params.status) qs.set("status", params.status);
  if (params.eventType) qs.set("event_type", params.eventType);
  if (params.action) qs.set("action", params.action);
  if (params.anonUserId) qs.set("anon_user_id", params.anonUserId);
  if (params.anonGroupId) qs.set("anon_group_id", params.anonGroupId);
  return `${basePath}?${qs.toString()}`;
}

function renderStatusBadge(status: string): string {
  const safe = escapeHtml(status);
  if (status === "ok") {
    return `<span class="badge ok">${safe}</span>`;
  }
  if (status === "blocked") {
    return `<span class="badge blocked">${safe}</span>`;
  }
  if (status === "error" || status === "timeout") {
    return `<span class="badge error">${safe}</span>`;
  }
  return `<span class="badge neutral">${safe}</span>`;
}

function baseStyles(): string {
  return `
    :root {
      --bg-light: #f4f7f6;
      --bg-dark: #0d1412;
      --surface-light: #ffffff;
      --surface-dark: #16201d;
      --surface-alt-light: #edf3f0;
      --surface-alt-dark: #1e2c28;
      --border-light: #d2dfda;
      --border-dark: #2a3c36;
      --text-light: #13201c;
      --text-dark: #eaf3f0;
      --muted-light: #4a6058;
      --muted-dark: #9cb2aa;
      --brand-light: #0f6b53;
      --brand-dark: #58d6ac;
      --brand-soft-light: #e2f3ec;
      --brand-soft-dark: #16372c;
      --ok-bg-light: #dff4e8;
      --ok-fg-light: #0f5a33;
      --ok-bg-dark: #123624;
      --ok-fg-dark: #7de4ae;
      --err-bg-light: #fde8e8;
      --err-fg-light: #8f1d1d;
      --err-bg-dark: #3f1818;
      --err-fg-dark: #f79b9b;
      --blk-bg-light: #fef3d6;
      --blk-fg-light: #7c4d00;
      --blk-bg-dark: #3b2d0d;
      --blk-fg-dark: #f7cf72;

      --bg: var(--bg-light);
      --surface: var(--surface-light);
      --surface-alt: var(--surface-alt-light);
      --border: var(--border-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --brand: var(--brand-light);
      --brand-soft: var(--brand-soft-light);
      --ok-bg: var(--ok-bg-light);
      --ok-fg: var(--ok-fg-light);
      --err-bg: var(--err-bg-light);
      --err-fg: var(--err-fg-light);
      --blk-bg: var(--blk-bg-light);
      --blk-fg: var(--blk-fg-light);

      color-scheme: light dark;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --surface: var(--surface-dark);
        --surface-alt: var(--surface-alt-dark);
        --border: var(--border-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --brand: var(--brand-dark);
        --brand-soft: var(--brand-soft-dark);
        --ok-bg: var(--ok-bg-dark);
        --ok-fg: var(--ok-fg-dark);
        --err-bg: var(--err-bg-dark);
        --err-fg: var(--err-fg-dark);
        --blk-bg: var(--blk-bg-dark);
        --blk-fg: var(--blk-fg-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --surface: light-dark(var(--surface-light), var(--surface-dark));
        --surface-alt: light-dark(var(--surface-alt-light), var(--surface-alt-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --brand: light-dark(var(--brand-light), var(--brand-dark));
        --brand-soft: light-dark(var(--brand-soft-light), var(--brand-soft-dark));
        --ok-bg: light-dark(var(--ok-bg-light), var(--ok-bg-dark));
        --ok-fg: light-dark(var(--ok-fg-light), var(--ok-fg-dark));
        --err-bg: light-dark(var(--err-bg-light), var(--err-bg-dark));
        --err-fg: light-dark(var(--err-fg-light), var(--err-fg-dark));
        --blk-bg: light-dark(var(--blk-bg-light), var(--blk-bg-dark));
        --blk-fg: light-dark(var(--blk-fg-light), var(--blk-fg-dark));
      }
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.45;
    }
    .page {
      max-width: 82rem;
      margin: 0 auto;
      padding: 1.25rem 1rem 3rem;
      display: grid;
      gap: 1.25rem;
    }
    header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 1rem;
      padding: 1.25rem 1.35rem;
      display: grid;
      gap: 0.75rem;
    }
    .eyebrow {
      margin: 0;
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--brand);
    }
    h1 {
      margin: 0;
      font-size: clamp(1.3rem, 2.2vw, 1.75rem);
      line-height: 1.2;
    }
    h2 {
      margin: 0 0 0.65rem;
      font-size: 1.05rem;
    }
    .privacy-banner {
      margin: 0;
      padding: 0.65rem 0.85rem;
      border-radius: 0.65rem;
      background: var(--brand-soft);
      color: var(--text);
      font-size: 0.88rem;
      border: 1px solid var(--border);
    }
    .filters {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 0.35rem 0.7rem;
      border-radius: 999px;
      font-size: 0.84rem;
      font-weight: 600;
      text-decoration: none;
      color: var(--text);
      background: var(--surface-alt);
      border: 1px solid var(--border);
    }
    .pill.active {
      background: var(--brand);
      color: var(--surface);
      border-color: var(--brand);
    }
    .pill-sep {
      color: var(--muted);
      font-size: 0.8rem;
      padding-inline: 0.15rem;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr));
      gap: 0.75rem;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 0.85rem;
      padding: 0.9rem 1rem;
    }
    .kpi-label {
      font-size: 0.78rem;
      color: var(--muted);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .kpi-value {
      margin-top: 0.2rem;
      font-size: 1.55rem;
      font-weight: 750;
      font-variant-numeric: tabular-nums;
    }
    .kpi-sub {
      margin-top: 0.15rem;
      font-size: 0.78rem;
      color: var(--muted);
    }
    .panel-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr));
      gap: 1rem;
    }
    section.panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 0.95rem;
      padding: 1rem 1.1rem;
      min-width: 0;
    }
    .table-wrapper {
      overflow: auto;
      max-inline-size: 100%;
      max-block-size: min(520px, 75vh);
      container-type: inline-size;
      border: 1px solid var(--border);
      border-radius: 0.65rem;
    }
    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.84rem;
      font-variant-numeric: tabular-nums;
    }
    thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 2;
      background: var(--surface-alt);
    }
    th, td {
      text-align: left;
      padding: 0.55rem 0.65rem;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }
    thead th {
      font-size: 0.76rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      white-space: nowrap;
    }
    tbody th {
      position: sticky;
      inset-inline-start: 0;
      z-index: 1;
      background: var(--surface);
      font-weight: 600;
      white-space: nowrap;
    }
    tbody tr:last-child th,
    tbody tr:last-child td {
      border-bottom: none;
    }
    .bar-track {
      height: 0.45rem;
      border-radius: 999px;
      background: var(--surface-alt);
      overflow: hidden;
      min-width: 4.5rem;
    }
    .bar-fill {
      height: 100%;
      background: var(--brand);
      border-radius: 999px;
    }
    .badge {
      display: inline-block;
      padding: 0.14rem 0.48rem;
      border-radius: 999px;
      font-size: 0.74rem;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.error { background: var(--err-bg); color: var(--err-fg); }
    .badge.blocked { background: var(--blk-bg); color: var(--blk-fg); }
    .badge.neutral { background: var(--surface-alt); color: var(--muted); }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.8em;
    }
    .id-link {
      color: var(--brand);
      text-decoration: none;
    }
    .id-link:hover { text-decoration: underline; }
    .empty {
      margin: 0;
      padding: 1rem 0.25rem;
      color: var(--muted);
      font-size: 0.9rem;
    }
    .meta {
      margin: 0;
      font-size: 0.8rem;
      color: var(--muted);
    }
    .meta-kv {
      margin-top: 0.2rem;
      font-size: 0.75rem;
      color: var(--muted);
      word-break: break-word;
    }
    .section-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 1rem;
      padding: 1.15rem 1.25rem;
      display: grid;
      gap: 1rem;
    }
    .section-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 0.75rem;
    }
    .section-head h2 {
      margin: 0;
      font-size: 1.18rem;
    }

    @container (width < 600px) {
      table, thead, tbody, tr, th, td { display: block; }
      thead { display: none; }
      tbody tr {
        margin-block-end: 0.75rem;
        border: 1px solid var(--border);
        border-radius: 0.55rem;
        overflow: hidden;
      }
      tbody tr:last-child { margin-block-end: 0; }
      tbody th {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        background: var(--surface-alt);
        border-bottom: 1px solid var(--border);
      }
      tbody td {
        padding: 0.4rem 0.65rem;
        border-bottom: 1px solid var(--border);
      }
      tbody td::before {
        font-weight: 600;
        color: var(--muted);
        display: inline-block;
        margin-inline-end: 0.35rem;
      }
      .tbl-actions td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-actions td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-actions td:nth-child(4)::before { content: var(--label-4) ": "; }
      .tbl-actions td:nth-child(5)::before { content: var(--label-5) ": "; }

      .tbl-llm td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-llm td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-llm td:nth-child(4)::before { content: var(--label-4) ": "; }
      .tbl-llm td:nth-child(5)::before { content: var(--label-5) ": "; }

      .tbl-channels td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-channels td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-channels td:nth-child(4)::before { content: var(--label-4) ": "; }

      .tbl-errors td:nth-child(2)::before { content: var(--label-2) ": "; }

      .tbl-monthly td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-monthly td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-monthly td:nth-child(4)::before { content: var(--label-4) ": "; }
      .tbl-monthly td:nth-child(5)::before { content: var(--label-5) ": "; }
      .tbl-monthly td:nth-child(6)::before { content: var(--label-6) ": "; }
      .tbl-monthly td:nth-child(7)::before { content: var(--label-7) ": "; }

      .tbl-bins td:nth-child(2)::before { content: var(--label-2) ": "; }

      .tbl-features td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-features td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-features td:nth-child(4)::before { content: var(--label-4) ": "; }
      .tbl-features td:nth-child(5)::before { content: var(--label-5) ": "; }
      .tbl-features td:nth-child(6)::before { content: var(--label-6) ": "; }

      .tbl-events td:nth-child(2)::before { content: var(--label-2) ": "; }
      .tbl-events td:nth-child(3)::before { content: var(--label-3) ": "; }
      .tbl-events td:nth-child(4)::before { content: var(--label-4) ": "; }
      .tbl-events td:nth-child(5)::before { content: var(--label-5) ": "; }
      .tbl-events td:nth-child(6)::before { content: var(--label-6) ": "; }
      .tbl-events td:nth-child(7)::before { content: var(--label-7) ": "; }
      .tbl-events td:nth-child(8)::before { content: var(--label-8) ": "; }
      .tbl-events td:nth-child(9)::before { content: var(--label-9) ": "; }
      .tbl-events td:nth-child(10)::before { content: var(--label-10) ": "; }
    }
  `;
}

export function renderAnalyticsDashboardHtml(params: {
  data: AnalyticsDashboardData;
  annual: AnnualAnalyticsReport;
  selectedYear: number;
  hours: number;
  statusFilter?: string;
  eventTypeFilter?: string;
  actionFilter?: string;
  anonUserFilter?: string;
  anonGroupFilter?: string;
}): string {
  const {
    data,
    annual,
    selectedYear,
    hours,
    statusFilter,
    eventTypeFilter,
    actionFilter,
    anonUserFilter,
    anonGroupFilter,
  } = params;
  const total = data.totals.totalEvents;
  const successRate = total > 0 ? Math.round((data.totals.okCount / total) * 100) : 100;
  const maxActionCount = Math.max(1, ...data.topActions.map((a) => a.count));
  const maxBinCount = Math.max(1, ...annual.domainMetrics.topBins.map((b) => b.count));
  const maxFeatureCount = Math.max(1, ...annual.featureBreakdown.map((f) => f.count));

  const timeWindows = [
    { hours: 24, label: "24 ore" },
    { hours: 168, label: "7 giorni" },
    { hours: 720, label: "30 giorni" },
    { hours: 2160, label: "90 giorni" },
    { hours: 8760, label: "365 giorni" },
  ];

  const filterHref = (overrides: {
    hours?: number;
    year?: number;
    status?: string;
    eventType?: string;
    action?: string;
    anonUserId?: string;
    anonGroupId?: string;
  }) =>
    buildFilterUrl("/admin/analytics", {
      hours: overrides.hours ?? hours,
      year: overrides.year ?? selectedYear,
      status: "status" in overrides ? overrides.status : statusFilter,
      eventType: "eventType" in overrides ? overrides.eventType : eventTypeFilter,
      action: "action" in overrides ? overrides.action : actionFilter,
      anonUserId: "anonUserId" in overrides ? overrides.anonUserId : anonUserFilter,
      anonGroupId: "anonGroupId" in overrides ? overrides.anonGroupId : anonGroupFilter,
    });

  const apiUrl = buildFilterUrl("/api/analytics", {
    hours,
    year: selectedYear,
    status: statusFilter,
    eventType: eventTypeFilter,
    action: actionFilter,
    anonUserId: anonUserFilter,
    anonGroupId: anonGroupFilter,
  });

  const annualApiUrl = `/api/analytics/annual?year=${encodeURIComponent(String(selectedYear))}`;
  const exportRollupsCsvUrl = `/api/analytics/export?year=${encodeURIComponent(String(selectedYear))}&dataset=rollups&format=csv`;
  const exportSnapshotsCsvUrl = `/api/analytics/export?year=${encodeURIComponent(String(selectedYear))}&dataset=snapshots&format=csv`;
  const exportAllJsonUrl = `/api/analytics/export?year=${encodeURIComponent(String(selectedYear))}&dataset=all&format=json`;

  const activeChips: string[] = [];
  if (anonUserFilter) {
    activeChips.push(
      `<a class="pill active" href="${escapeHtml(filterHref({ anonUserId: undefined }))}">Utente: ${escapeHtml(anonUserFilter)} ×</a>`
    );
  }
  if (anonGroupFilter) {
    activeChips.push(
      `<a class="pill active" href="${escapeHtml(filterHref({ anonGroupId: undefined }))}">Gruppo: ${escapeHtml(anonGroupFilter)} ×</a>`
    );
  }
  if (eventTypeFilter) {
    activeChips.push(
      `<a class="pill active" href="${escapeHtml(filterHref({ eventType: undefined }))}">Tipo: ${escapeHtml(eventTypeFilter)} ×</a>`
    );
  }
  if (actionFilter) {
    activeChips.push(
      `<a class="pill active" href="${escapeHtml(filterHref({ action: undefined }))}">Azione: ${escapeHtml(actionFilter)} ×</a>`
    );
  }

  const actionsRows = data.topActions
    .map((a) => {
      const pct = Math.max(4, Math.round((a.count / maxActionCount) * 100));
      return `<tr>
        <th><a class="id-link" href="${escapeHtml(filterHref({ action: a.action === "(none)" ? undefined : a.action }))}"><code>${escapeHtml(a.action)}</code></a></th>
        <td>${escapeHtml(a.eventType)}</td>
        <td><strong>${a.count}</strong><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></td>
        <td>${a.errorCount > 0 ? `<span class="badge error">${a.errorCount}</span>` : "0"}</td>
        <td>${formatMs(a.avgLatencyMs)}</td>
      </tr>`;
    })
    .join("");

  const llmRows = data.llmProviders
    .map(
      (p) => `<tr>
        <th>${escapeHtml(p.llmProvider)}</th>
        <td><code>${escapeHtml(p.llmModel)}</code></td>
        <td><strong>${p.calls}</strong></td>
        <td>${p.errorCount > 0 ? `<span class="badge error">${p.errorCount}</span>` : "0"}</td>
        <td>${formatMs(p.avgLatencyMs)}</td>
      </tr>`
    )
    .join("");

  const channelRows = data.channels
    .map(
      (ch) => `<tr>
        <th>${escapeHtml(ch.channel)}</th>
        <td>${escapeHtml(ch.chatScope)}</td>
        <td><strong>${ch.count}</strong></td>
        <td>${ch.errorCount > 0 ? `<span class="badge error">${ch.errorCount}</span>` : "0"}</td>
      </tr>`
    )
    .join("");

  const errorRows = data.errorBreakdown
    .map(
      (e) => `<tr>
        <th><code>${escapeHtml(e.errorCode)}</code></th>
        <td><span class="badge error">${e.count}</span></td>
      </tr>`
    )
    .join("");

  const monthlyRows = annual.monthlyTrend
    .map(
      (m) => `<tr>
        <th><code>${escapeHtml(m.yearMonth)}</code></th>
        <td><strong>${m.totalEvents}</strong></td>
        <td>${m.uniqueUsers}</td>
        <td>${m.uniqueGroups}</td>
        <td>${m.totalShifts}</td>
        <td>${m.completedShifts}</td>
        <td>${m.errorCount > 0 ? `<span class="badge error">${m.errorCount}</span>` : "0"}</td>
      </tr>`
    )
    .join("");

  const binRows = annual.domainMetrics.topBins
    .map((b) => {
      const pct = Math.max(4, Math.round((b.count / maxBinCount) * 100));
      return `<tr>
        <th>${escapeHtml(b.binName)}</th>
        <td><strong>${b.count}</strong><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></td>
      </tr>`;
    })
    .join("");

  const featureRows = annual.featureBreakdown
    .map((f) => {
      const pct = Math.max(4, Math.round((f.count / maxFeatureCount) * 100));
      return `<tr>
        <th><code>${escapeHtml(f.action)}</code></th>
        <td>${escapeHtml(f.eventType)}</td>
        <td><strong>${f.count}</strong><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></td>
        <td>${f.uniqueUsers}</td>
        <td>${f.errorCount > 0 ? `<span class="badge error">${f.errorCount}</span>` : "0"}</td>
        <td>${formatMs(f.avgLatencyMs)}</td>
      </tr>`;
    })
    .join("");

  const recentRows = data.recentEvents
    .map((ev) => {
      const userCell = ev.anonUserId
        ? `<a class="id-link" href="${escapeHtml(filterHref({ anonUserId: ev.anonUserId }))}"><code>${escapeHtml(ev.anonUserId)}</code></a>`
        : "—";
      const groupCell = ev.anonGroupId
        ? `<a class="id-link" href="${escapeHtml(filterHref({ anonGroupId: ev.anonGroupId }))}"><code>${escapeHtml(ev.anonGroupId)}</code></a>`
        : "—";
      const modelCell = ev.llmProvider
        ? `<code>${escapeHtml(ev.llmProvider)}${ev.llmModel ? ` / ${escapeHtml(ev.llmModel)}` : ""}</code>`
        : "—";
      const actionCell = ev.action
        ? `<code>${escapeHtml(ev.action)}</code>${formatMetadataSummary(ev.metadata)}`
        : formatMetadataSummary(ev.metadata) || "—";
      return `<tr>
        <th><code>${escapeHtml(ev.createdAt)}</code></th>
        <td>${escapeHtml(ev.eventType)}</td>
        <td>${escapeHtml(ev.channel)} / ${escapeHtml(ev.chatScope)}</td>
        <td>${userCell}</td>
        <td>${groupCell}</td>
        <td>${actionCell}</td>
        <td>${modelCell}</td>
        <td>${renderStatusBadge(ev.status)}</td>
        <td>${formatMs(ev.latencyMs)}</td>
        <td>${ev.errorCode ? `<code>${escapeHtml(ev.errorCode)}</code>` : "—"}</td>
      </tr>`;
    })
    .join("");

  const schemaLabel =
    annual.recapDelivery.schemaVersions.length > 0
      ? `schema ${annual.recapDelivery.schemaVersions.map((v) => `v${v}`).join(", ")}`
      : "nessuno snapshot";

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>EcoTurni — Dashboard Analytics &amp; Debug (Anonima)</title>
  <style>${baseStyles()}</style>
</head>
<body>
  <main class="page">
    <header>
      <p class="eyebrow">📊 EcoTurni · Observability Separata</p>
      <h1>Dashboard Analytics &amp; Debug (Anonima)</h1>
      <p class="privacy-banner">
        🔒 <strong>Zero dati personali:</strong> tutte le statistiche sono associate esclusivamente ad ID pseudonimizzati
        (<code>u_…</code> per utente, <code>g_…</code> per gruppo). Nessun nome, numero di telefono, handle, ID chat o testo dei messaggi viene salvato o mostrato.
      </p>
      <nav class="filters" aria-label="Filtri dashboard">
        ${timeWindows
          .map(
            (w) =>
              `<a class="pill${hours === w.hours ? " active" : ""}" href="${escapeHtml(filterHref({ hours: w.hours }))}">${w.label}</a>`
          )
          .join("")}
        <span class="pill-sep">|</span>
        <a class="pill${!statusFilter ? " active" : ""}" href="${escapeHtml(filterHref({ status: undefined }))}">Tutti</a>
        <a class="pill${statusFilter === "error" ? " active" : ""}" href="${escapeHtml(filterHref({ status: "error" }))}">Solo errori</a>
        <a class="pill${statusFilter === "blocked" ? " active" : ""}" href="${escapeHtml(filterHref({ status: "blocked" }))}">Solo blocchi privacy</a>
        <span class="pill-sep">|</span>
        <a class="pill" href="${escapeHtml(apiUrl)}">JSON API</a>
        <a class="pill" href="/admin/whatsapp">📱 WhatsApp Bridge</a>
        <a class="pill" href="/admin/presentation">📑 Presentazione AMIA</a>
        <a class="pill" href="/admin/presentation/download" download="ecoturni-amia-verona-presentazione.html">⬇ Scarica HTML</a>
        ${activeChips.join("")}
        <form method="post" action="/admin/logout" style="display:inline;margin-inline-start:auto;">
          <button type="submit" class="pill" style="cursor:pointer;">Esci</button>
        </form>
      </nav>
      <p class="meta">Aggiornato: <code>${escapeHtml(data.generatedAtIso)}</code> · Retention raw: 400 giorni · Rollup mensili e snapshot annuali: permanenti · Finestra: ultime ${data.windowHours} ore.</p>
    </header>

    <section class="kpi-grid" aria-label="Indicatori principali">
      <div class="kpi">
        <div class="kpi-label">Eventi totali</div>
        <div class="kpi-value">${data.totals.totalEvents}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Utenti anonimi</div>
        <div class="kpi-value">${data.totals.uniqueUsers}</div>
        <div class="kpi-sub">solo ID <code>u_…</code></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Gruppi attivi</div>
        <div class="kpi-value">${data.totals.uniqueGroups}</div>
        <div class="kpi-sub">solo ID <code>g_…</code></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Tasso successo</div>
        <div class="kpi-value">${successRate}%</div>
        <div class="kpi-sub">${data.totals.okCount} ok</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Errori / Timeout</div>
        <div class="kpi-value">${data.totals.errorCount}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Blocchi privacy</div>
        <div class="kpi-value">${data.totals.blockedCount}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Latenza media</div>
        <div class="kpi-value">${formatMs(data.totals.avgLatencyMs)}</div>
        <div class="kpi-sub">p95: ${formatMs(data.totals.p95LatencyMs)}</div>
      </div>
    </section>

    <section class="section-card" aria-labelledby="annual-heading">
      <div class="section-head">
        <div>
          <p class="eyebrow">📅 Storico Permanente Multi-Anno</p>
          <h2 id="annual-heading">Analisi Annuale, Riepiloghi &amp; Feature (${selectedYear})</h2>
        </div>
        <nav class="filters" aria-label="Anno ed export annuale">
          ${annual.availableYears
            .map(
              (y) =>
                `<a class="pill${y === selectedYear ? " active" : ""}" href="${escapeHtml(filterHref({ year: y }))}">${y}</a>`
            )
            .join("")}
          <span class="pill-sep">|</span>
          <a class="pill" href="${escapeHtml(annualApiUrl)}">API Annuale JSON</a>
          <a class="pill" href="${escapeHtml(exportRollupsCsvUrl)}">Export Rollup CSV</a>
          <a class="pill" href="${escapeHtml(exportSnapshotsCsvUrl)}">Export Snapshot CSV</a>
          <a class="pill" href="${escapeHtml(exportAllJsonUrl)}">Export Completo JSON</a>
        </nav>
      </div>

      <div class="kpi-grid" aria-label="Indicatori annuali">
        <div class="kpi">
          <div class="kpi-label">Gruppi attivi (${selectedYear})</div>
          <div class="kpi-value">${annual.domainMetrics.activeGroups}</div>
          <div class="kpi-sub">da turni registrati</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Nuclei attivi</div>
          <div class="kpi-value">${annual.domainMetrics.activeHouseholds}</div>
          <div class="kpi-sub">partecipanti in turnazione</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Turni totali</div>
          <div class="kpi-value">${annual.domainMetrics.totalShifts}</div>
          <div class="kpi-sub">${annual.domainMetrics.completionRatePct}% confermati /fatto (${annual.domainMetrics.completedShifts})</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Scambi turno</div>
          <div class="kpi-value">${annual.domainMetrics.swapsAccepted} / ${annual.domainMetrics.swapsTotal}</div>
          <div class="kpi-sub">accettati / totali (${annual.domainMetrics.swapsPending} in attesa)</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Riepiloghi inviati</div>
          <div class="kpi-value">${annual.recapDelivery.sent}</div>
          <div class="kpi-sub">skip: ${annual.recapDelivery.skipped} · irraggiung.: ${annual.recapDelivery.unreachable}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Snapshot annuali</div>
          <div class="kpi-value">${annual.recapDelivery.snapshotsCount}</div>
          <div class="kpi-sub">${escapeHtml(schemaLabel)}</div>
        </div>
      </div>

      <section class="panel" style="padding:0.9rem 1rem;">
        <h2 id="monthly-heading">Andamento Mensile (${selectedYear}-01 → ${selectedYear}-12)</h2>
        <div tabindex="0" role="region" aria-labelledby="monthly-heading" class="table-wrapper">
          <table class="tbl-monthly" style="--label-2:'Eventi';--label-3:'Utenti';--label-4:'Gruppi';--label-5:'Turni';--label-6:'Completati';--label-7:'Errori'">
            <thead>
              <tr>
                <th>Mese</th>
                <th>Eventi</th>
                <th>Utenti anonimi</th>
                <th>Gruppi</th>
                <th>Turni</th>
                <th>Completati /fatto</th>
                <th>Errori</th>
              </tr>
            </thead>
            <tbody>${monthlyRows}</tbody>
          </table>
        </div>
      </section>

      <div class="panel-grid">
        <section class="panel" style="padding:0.9rem 1rem;">
          <h2 id="bins-heading">Frazioni Rifiuti dell&rsquo;Anno</h2>
          ${
            annual.domainMetrics.topBins.length === 0
              ? '<p class="empty">Nessun turno registrato per questo anno.</p>'
              : `<div tabindex="0" role="region" aria-labelledby="bins-heading" class="table-wrapper">
                  <table class="tbl-bins" style="--label-2:'Turni'">
                    <thead>
                      <tr><th>Frazione</th><th>Turni</th></tr>
                    </thead>
                    <tbody>${binRows}</tbody>
                  </table>
                </div>`
          }
        </section>

        <section class="panel" style="padding:0.9rem 1rem;">
          <h2 id="features-heading">Adozione Feature &amp; Comandi (Rollup Permanente)</h2>
          ${
            annual.featureBreakdown.length === 0
              ? '<p class="empty">Nessun evento nei rollup permanenti per questo anno.</p>'
              : `<div tabindex="0" role="region" aria-labelledby="features-heading" class="table-wrapper">
                  <table class="tbl-features" style="--label-2:'Tipo';--label-3:'Conteggio';--label-4:'Utenti';--label-5:'Errori';--label-6:'Latenza'">
                    <thead>
                      <tr><th>Azione</th><th>Tipo</th><th>Conteggio</th><th>Utenti</th><th>Errori</th><th>Latenza</th></tr>
                    </thead>
                    <tbody>${featureRows}</tbody>
                  </table>
                </div>`
          }
        </section>
      </div>
    </section>

    <div class="panel-grid">
      <section class="panel">
        <h2 id="actions-heading">Top Comandi &amp; Intenti</h2>
        ${
          data.topActions.length === 0
            ? '<p class="empty">Nessun evento nella finestra selezionata.</p>'
            : `<div tabindex="0" role="region" aria-labelledby="actions-heading" class="table-wrapper">
                <table class="tbl-actions" style="--label-2:'Tipo';--label-3:'Conteggio';--label-4:'Errori';--label-5:'Latenza media'">
                  <thead>
                    <tr><th>Azione</th><th>Tipo</th><th>Conteggio</th><th>Errori</th><th>Latenza</th></tr>
                  </thead>
                  <tbody>${actionsRows}</tbody>
                </table>
              </div>`
        }
      </section>

      <section class="panel">
        <h2 id="llm-heading">Provider &amp; Modelli LLM</h2>
        ${
          data.llmProviders.length === 0
            ? '<p class="empty">Nessuna chiamata LLM registrata nel periodo.</p>'
            : `<div tabindex="0" role="region" aria-labelledby="llm-heading" class="table-wrapper">
                <table class="tbl-llm" style="--label-2:'Modello';--label-3:'Chiamate';--label-4:'Errori';--label-5:'Latenza media'">
                  <thead>
                    <tr><th>Provider</th><th>Modello</th><th>Chiamate</th><th>Errori</th><th>Latenza</th></tr>
                  </thead>
                  <tbody>${llmRows}</tbody>
                </table>
              </div>`
        }
      </section>

      <section class="panel">
        <h2 id="channels-heading">Canali &amp; Ambiti</h2>
        ${
          data.channels.length === 0
            ? '<p class="empty">Nessun dato per canale.</p>'
            : `<div tabindex="0" role="region" aria-labelledby="channels-heading" class="table-wrapper">
                <table class="tbl-channels" style="--label-2:'Ambito';--label-3:'Conteggio';--label-4:'Errori'">
                  <thead>
                    <tr><th>Canale</th><th>Ambito</th><th>Conteggio</th><th>Errori</th></tr>
                  </thead>
                  <tbody>${channelRows}</tbody>
                </table>
              </div>`
        }
      </section>

      <section class="panel">
        <h2 id="errors-heading">Riepilogo Errori</h2>
        ${
          data.errorBreakdown.length === 0
            ? '<p class="empty">Nessun errore registrato nel periodo.</p>'
            : `<div tabindex="0" role="region" aria-labelledby="errors-heading" class="table-wrapper">
                <table class="tbl-errors" style="--label-2:'Conteggio'">
                  <thead>
                    <tr><th>Codice errore</th><th>Conteggio</th></tr>
                  </thead>
                  <tbody>${errorRows}</tbody>
                </table>
              </div>`
        }
      </section>
    </div>

    <section class="panel">
      <h2 id="recent-heading">Log Recente Debug (ultimi ${data.recentEvents.length} eventi anonimi)</h2>
      ${
        data.recentEvents.length === 0
          ? '<p class="empty">Nessun evento recente corrispondente ai filtri.</p>'
          : `<div tabindex="0" role="region" aria-labelledby="recent-heading" class="table-wrapper">
              <table class="tbl-events" style="--label-2:'Tipo';--label-3:'Canale/Ambito';--label-4:'ID Utente';--label-5:'ID Gruppo';--label-6:'Azione';--label-7:'LLM';--label-8:'Stato';--label-9:'Latenza';--label-10:'Errore'">
                <thead>
                  <tr>
                    <th>Timestamp UTC</th>
                    <th>Tipo</th>
                    <th>Canale / Ambito</th>
                    <th>ID Utente</th>
                    <th>ID Gruppo</th>
                    <th>Azione / Meta</th>
                    <th>LLM</th>
                    <th>Stato</th>
                    <th>Latenza</th>
                    <th>Errore</th>
                  </tr>
                </thead>
                <tbody>${recentRows}</tbody>
              </table>
            </div>`
      }
    </section>
  </main>
</body>
</html>`;
}

export function renderAnalyticsUnauthorizedHtml(customMessage?: string): string {
  const alertHtml = customMessage
    ? `<p class="privacy-banner" style="margin-top:0.85rem;">${escapeHtml(customMessage)}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>EcoTurni — Accesso Analytics Protetto</title>
  <style>${baseStyles()}
    .auth-wrap { min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
    .auth-card { max-width: 32rem; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: 1rem; padding: 1.5rem; }
  </style>
</head>
<body>
  <div class="auth-wrap">
    <main class="auth-card">
      <p class="eyebrow">🔐 Accesso Riservato</p>
      <h1>Dashboard Analytics Protetta</h1>
      ${alertHtml}
      <p class="meta" style="margin-top:0.75rem;font-size:0.92rem;color:var(--text);">
        <strong>Accesso rapido senza password (Magic Link):</strong><br />
        Scrivi <code>/admin</code> in chat privata al bot su Telegram (o WhatsApp) con un account autorizzato per ricevere un link monouso valido 5 minuti.
      </p>
      <p class="meta" style="margin-top:0.75rem;font-size:0.82rem;">
        In alternativa, per automazioni API è supportato il token amministrativo tramite header
        <code>Authorization: Bearer &lt;token&gt;</code> o <code>X-Analytics-Token</code>.
      </p>
    </main>
  </div>
</body>
</html>`;
}

export function renderAdminMagicLoginConfirmHtml(
  token: string,
  nextPath?: "/admin/analytics" | "/admin/whatsapp" | "/admin/presentation"
): string {
  const safeNext =
    nextPath === "/admin/whatsapp" || nextPath === "/admin/presentation"
      ? nextPath
      : "/admin/analytics";
  const targetLabel =
    safeNext === "/admin/whatsapp"
      ? "la Dashboard WhatsApp Bridge"
      : safeNext === "/admin/presentation"
        ? "la Presentazione AMIA Verona"
        : "la Dashboard Analytics";
  const hiddenNext =
    safeNext === "/admin/analytics"
      ? ""
      : `<input type="hidden" name="next" value="${safeNext}" />`;
  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>EcoTurni — Conferma accesso Admin</title>
  <style>${baseStyles()}
    .auth-wrap { min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
    .auth-card { max-width: 30rem; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: 1rem; padding: 1.5rem; }
  </style>
</head>
<body>
  <div class="auth-wrap">
    <main class="auth-card">
      <p class="eyebrow">🔐 Accesso Admin Monouso</p>
      <h1>Conferma accesso Admin</h1>
      <p class="meta" style="margin-top:0.75rem;font-size:0.92rem;color:var(--text);">
        Clicca il pulsante qui sotto per aprire ${targetLabel} (sessione sicura valida 8 ore).
      </p>
      <form method="post" action="/admin/login" style="margin-top:1rem;">
        <input type="hidden" name="m" value="${escapeHtml(token)}" />
        ${hiddenNext}
        <button type="submit" class="pill active" style="cursor:pointer;width:100%;justify-content:center;padding:0.7rem 1rem;font-size:0.95rem;">
          🔓 Accedi a ${targetLabel}
        </button>
      </form>
      <p class="meta" style="margin-top:0.75rem;font-size:0.8rem;">
        Questo passaggio protegge il link monouso dai crawler di anteprima delle app di messaggistica.
      </p>
    </main>
  </div>
</body>
</html>`;
}

