/**
 * Public read-only, print-ready HTML calendar & PDF export page (/c/:publicToken).
 * Exposes only household labels, dates, and bin names — never phone numbers or private IDs.
 */

import { formatItalianDate } from "../calendar/engine.js";
import type { CondoGroup, Household, ShiftWithHousehold } from "../types/domain.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderCalendarHtml(params: {
  group: CondoGroup;
  households: Household[];
  shifts: ShiftWithHousehold[];
  icsUrl: string;
}): string {
  const title = escapeHtml(params.group.name);
  const municipality = params.group.municipality
    ? escapeHtml(params.group.municipality)
    : "Calendario Condominiale";
  const icsHref = escapeHtml(params.icsUrl);

  const activeHouseholds = params.households.filter((h) => h.participates);
  const householdChips = activeHouseholds
    .map((h) => `<span class="chip">${escapeHtml(h.label)}</span>`)
    .join("");

  const rowsHtml =
    params.shifts.length > 0
      ? params.shifts
          .map((s) => {
            const statusLabel =
              s.status === "completed"
                ? '<span class="badge done">Completato</span>'
                : s.status === "skipped"
                  ? '<span class="badge skip">Sospeso</span>'
                  : '<span class="badge sched">Programmato</span>';
            const noteHtml = s.note
              ? `<div class="note">${escapeHtml(s.note)}</div>`
              : "";
            return `<tr>
              <td><strong>${escapeHtml(formatItalianDate(s.shiftDate))}</strong></td>
              <td>${escapeHtml(s.binName)}${noteHtml}</td>
              <td>${escapeHtml(s.householdLabel)}</td>
              <td class="no-print">${statusLabel}</td>
            </tr>`;
          })
          .join("\n")
      : `<tr><td colspan="4" class="empty">Nessun turno programmato.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>EcoTurni — ${title}</title>
  <style>
    :root { --primary: #2d6a4f; --bg: #f6f8f7; --card: #ffffff; --text: #1b2621; --muted: #5c6f66; --border: #dce5e0; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px 16px; }
    .wrap { max-width: 900px; margin: 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-shadow: 0 4px 16px rgba(0,0,0,0.04); }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 16px; }
    h1 { margin: 0; font-size: 1.4rem; color: var(--primary); }
    .sub { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn { display: inline-block; padding: 8px 14px; border-radius: 8px; text-decoration: none; font-size: 0.88rem; font-weight: 600; cursor: pointer; border: 1px solid var(--primary); }
    .btn-primary { background: var(--primary); color: #fff; }
    .btn-outline { background: transparent; color: var(--primary); }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; }
    .chip { background: #e8f3ee; color: var(--primary); padding: 4px 10px; border-radius: 999px; font-size: 0.82rem; font-weight: 500; }
    table { width: 100%; border-collapse: collapse; font-size: 0.94rem; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; }
    th { background: var(--primary); color: #fff; font-weight: 600; }
    tr:nth-child(even) td { background: #fafcfb; }
    .note { font-size: 0.8rem; color: var(--muted); margin-top: 2px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; }
    .done { background: #d8f3dc; color: #1b4332; }
    .skip { background: #fde2e4; color: #9d0208; }
    .sched { background: #e9ecef; color: #495057; }
    .empty { text-align: center; color: var(--muted); padding: 24px; }
    .rules { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--border); }
    .rules h2 { margin: 0 0 10px 0; font-size: 1.1rem; color: var(--primary); }
    .rules-text { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 0.9rem; line-height: 1.5; background: #fafcfb; border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin: 0; }
    footer { margin-top: 16px; font-size: 0.8rem; color: var(--muted); text-align: right; }
    @media print {
      body { background: #fff; padding: 0; }
      .wrap { border: none; box-shadow: none; padding: 0; }
      .no-print { display: none !important; }
      th { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>EcoTurni — ${title}</h1>
        <div class="sub">${municipality} &middot; Promemoria ore ${escapeHtml(params.group.reminderTime)}</div>
      </div>
      <div class="actions no-print">
        <button class="btn btn-primary" onclick="window.print()">Stampa / Salva PDF</button>
        <a class="btn btn-outline" href="${icsHref}">Abbonati (.ics)</a>
      </div>
    </header>
    <div class="chips">${householdChips}</div>
    <table>
      <thead>
        <tr>
          <th>Data</th>
          <th>Bidone</th>
          <th>Nucleo Familiare</th>
          <th class="no-print">Stato</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
    ${
      params.group.wasteRulesText
        ? `<section class="rules">
      <h2>Regolamento raccolta differenziata${params.group.municipality ? ` — ${escapeHtml(params.group.municipality)}` : ""}</h2>
      <pre class="rules-text">${escapeHtml(params.group.wasteRulesText)}</pre>
    </section>`
        : ""
    }
    <footer>Generato automaticamente da EcoTurni AI</footer>
  </div>
</body>
</html>`;
}
