/**
 * Public read-only, responsive, print-ready HTML calendar & PDF export page (/c/:publicToken).
 * Exposes only household labels, dates, bin names, and waste rules — never phone numbers or private IDs.
 * Zero <script> tags are emitted so strict XSS/CSP expectations remain intact.
 */

import {
  ITALIAN_WEEKDAYS,
  formatItalianDate,
  getIsoWeekday,
  parseIsoDate,
} from "../calendar/engine.js";
import type { CondoGroup, Household, ShiftWithHousehold } from "../types/domain.js";
import { ITALIAN_MONTHS, escapeHtml } from "./html.js";

export const CALENDAR_PRINT_SCRIPT =
  "document.getElementById('print-btn')?.addEventListener('click',()=>window.print());";
export const CALENDAR_PRINT_SCRIPT_CSP_HASH =
  "'sha256-SGgPP7SbVnnn4kJuUNCJ96OI5x9OvcDI4Oc6+MiZ+v4='";

const ITALIAN_WEEKDAYS_SHORT = ["Lun", "Mar", "Mer", "Gio", "Ven", "Sab", "Dom"] as const;

const ITALIAN_MONTHS_SHORT = [
  "Gen",
  "Feb",
  "Mar",
  "Apr",
  "Mag",
  "Giu",
  "Lug",
  "Ago",
  "Set",
  "Ott",
  "Nov",
  "Dic",
] as const;

const PRESERVED_ACRONYMS = new Set(["AMIA", "RAEE", "PLA", "CD", "DVD", "URP", "FAQ"]);

type BinClass =
  | "bin-paper"
  | "bin-plastic"
  | "bin-organic"
  | "bin-glass"
  | "bin-dry"
  | "bin-garden"
  | "bin-other";

interface ShiftDateParts {
  weekdayShort: string;
  weekdayLong: string;
  dayNum: string;
  monthKey: string;
  monthLabel: string;
  shortDateLabel: string;
  fullDateLabel: string;
  numericDate: string;
}

interface ParsedRuleSection {
  title: string;
  binClass: BinClass;
  allowed: string;
  forbidden: string | null;
}

interface ParsedWasteRules {
  intro: string | null;
  sections: ParsedRuleSection[];
  fallbackPlain: string | null;
}

function formatHeading(
  groupName: string,
  municipality: string | null,
  botName?: string
): { docTitle: string; eyebrow: string; heading: string } {
  const brand = botName?.trim() || "EcoTurni";
  const trimmedName = groupName.trim() || brand;
  const normalized = trimmedName.toLowerCase();
  const isDefaultBrand = normalized === "ecoturni" || normalized === brand.toLowerCase();

  if (isDefaultBrand) {
    const trimmedMunicipality = municipality?.trim();
    return {
      docTitle: trimmedMunicipality ? `${brand} — ${trimmedMunicipality}` : brand,
      eyebrow: "Calendario turni",
      heading: brand,
    };
  }

  return {
    docTitle: `${brand} — ${trimmedName}`,
    eyebrow: brand,
    heading: trimmedName,
  };
}

function formatBinLabel(binName: string): string {
  const trimmed = binName.trim();
  if (!trimmed) return "Raccolta";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function classifyBin(name: string): BinClass {
  const lower = name.toLowerCase();
  if (/carta|cartone|tetrapak|tetra\s*pak|brick/.test(lower)) return "bin-paper";
  if (/plastica|multi|metall|lattin|imballagg/.test(lower)) return "bin-plastic";
  if (/umido|organico|biodegrad/.test(lower)) return "bin-organic";
  if (/vetro|campana/.test(lower)) return "bin-glass";
  if (/secco|indifferenz|residuo/.test(lower)) return "bin-dry";
  if (/verde|sfalci|potatur/.test(lower)) return "bin-garden";
  return "bin-other";
}

function formatShiftDateParts(isoDate: string): ShiftDateParts {
  const date = parseIsoDate(isoDate);
  const wdIdx = getIsoWeekday(date);
  const year = date.getUTCFullYear();
  const monthIdx = date.getUTCMonth();
  const day = date.getUTCDate();

  const weekdayShort = ITALIAN_WEEKDAYS_SHORT[wdIdx] ?? "";
  const weekdayLong = ITALIAN_WEEKDAYS[wdIdx] ?? "";
  const monthLong = ITALIAN_MONTHS[monthIdx] ?? "";
  const monthShort = ITALIAN_MONTHS_SHORT[monthIdx] ?? "";
  const monthPadded = String(monthIdx + 1).padStart(2, "0");

  return {
    weekdayShort,
    weekdayLong,
    dayNum: String(day),
    monthKey: `${year}-${monthPadded}`,
    monthLabel: `${monthLong} ${year}`,
    shortDateLabel: `${weekdayShort} ${day} ${monthShort}`,
    fullDateLabel: `${weekdayLong} ${day} ${monthLong} ${year}`,
    numericDate: formatItalianDate(isoDate),
  };
}

function normalizeRuleTitle(rawTitle: string, properNouns: Map<string, string>): string {
  const trimmed = rawTitle.trim();
  const parenIdx = trimmed.indexOf("(");
  const head = (parenIdx >= 0 ? trimmed.slice(0, parenIdx) : trimmed).trim();
  const tail = parenIdx >= 0 ? ` ${trimmed.slice(parenIdx).trim()}` : "";

  const isAllCaps = head === head.toUpperCase() && /[A-ZÀ-ÖØ-Þ]/.test(head);
  if (!isAllCaps) {
    return trimmed;
  }

  const words = head.split(/\s+/).map((word, idx) => {
    const clean = word.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ]/g, "");
    const upper = clean.toUpperCase();
    if (PRESERVED_ACRONYMS.has(upper)) {
      return word.toUpperCase();
    }
    const proper = properNouns.get(clean.toLowerCase());
    if (proper) {
      return word.replace(clean, proper);
    }
    const lower = word.toLowerCase();
    if (idx === 0) {
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    }
    return lower;
  });

  return `${words.join(" ")}${tail}`;
}

function buildProperNounMap(municipality: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!municipality) return map;
  for (const token of municipality.split(/[^A-Za-zÀ-ÖØ-öø-ÿ]+/)) {
    if (token.length >= 2 && token[0] === token[0]?.toUpperCase() && token !== token.toUpperCase()) {
      map.set(token.toLowerCase(), token);
    }
  }
  return map;
}

function parseWasteRules(rawText: string, municipality: string | null): ParsedWasteRules {
  const properNouns = buildProperNounMap(municipality);
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const introLines: string[] = [];
  const sections: ParsedRuleSection[] = [];
  let seenBullet = false;

  for (const line of lines) {
    const match = line.match(/^[-•*]\s+([^:\n]{2,90}):\s*(.+)$/);
    if (match) {
      seenBullet = true;
      const rawTitle = (match[1] ?? "").trim();
      const body = (match[2] ?? "").trim();
      const noParts = body.split(/\s+NO:\s*/i);
      const allowed = (noParts[0] ?? "").trim();
      const forbidden = noParts.length > 1 ? noParts.slice(1).join(" NO: ").trim() : null;
      const isDedicated = /raccolte?\s+dedicat/i.test(rawTitle);

      sections.push({
        title: normalizeRuleTitle(rawTitle, properNouns),
        binClass: isDedicated ? "bin-other" : classifyBin(rawTitle),
        allowed,
        forbidden: forbidden && forbidden.length > 0 ? forbidden : null,
      });
    } else if (!seenBullet) {
      introLines.push(line);
    } else if (sections.length > 0) {
      const last = sections[sections.length - 1];
      if (last) {
        if (last.forbidden) {
          last.forbidden = `${last.forbidden} ${line}`;
        } else {
          last.allowed = `${last.allowed} ${line}`;
        }
      }
    }
  }

  if (sections.length === 0) {
    return {
      intro: null,
      sections: [],
      fallbackPlain: rawText.trim(),
    };
  }

  return {
    intro: introLines.length > 0 ? introLines.join(" ") : null,
    sections,
    fallbackPlain: null,
  };
}

function renderStatusBadge(status: ShiftWithHousehold["status"]): string {
  if (status === "completed") {
    return '<span class="badge done">Completato</span>';
  }
  if (status === "skipped") {
    return '<span class="badge skip">Sospeso</span>';
  }
  return '<span class="badge sched">Programmato</span>';
}

const PRINT_ICON_SVG =
  '<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>';

const CALENDAR_ICON_SVG =
  '<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>';

const CHEVRON_DATA_URI =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")";

export function renderCalendarHtml(params: {
  group: CondoGroup;
  households: Household[];
  shifts: ShiftWithHousehold[];
  icsUrl: string;
  botName?: string;
}): string {
  const brand = params.botName?.trim() || "EcoTurni";
  const safeFooterBrand = escapeHtml(brand === "EcoTurni" ? "EcoTurni AI" : brand);
  const { docTitle, eyebrow, heading } = formatHeading(
    params.group.name,
    params.group.municipality,
    brand
  );
  const safeDocTitle = escapeHtml(docTitle);
  const safeEyebrow = escapeHtml(eyebrow);
  const safeHeading = escapeHtml(heading);
  const municipalityText = params.group.municipality?.trim() || "Calendario condominiale";
  const safeMunicipality = escapeHtml(municipalityText);
  const safeReminder = escapeHtml(params.group.reminderTime);
  const icsHref = escapeHtml(params.icsUrl);

  const activeHouseholds = params.households.filter((h) => h.participates);
  const householdsHtml =
    activeHouseholds.length > 0
      ? `<section class="households" aria-label="Nuclei in rotazione">
      <span class="section-label">Nuclei in rotazione (${activeHouseholds.length})</span>
      <div class="chips">
        ${activeHouseholds.map((h) => `<span class="chip">${escapeHtml(h.label)}</span>`).join("")}
      </div>
    </section>`
      : "";

  const nextShift =
    params.shifts.find((s) => s.status === "scheduled");

  const nextShiftHtml = nextShift
    ? (() => {
        const dp = formatShiftDateParts(nextShift.shiftDate);
        const binClass = classifyBin(nextShift.binName);
        const binLabel = escapeHtml(formatBinLabel(nextShift.binName));
        const householdLabel = escapeHtml(nextShift.householdLabel);
        const noteHtml = nextShift.note
          ? `<div class="next-note">${escapeHtml(nextShift.note)}</div>`
          : "";
        return `<section class="next-shift" aria-label="Prossima esposizione">
      <div class="next-shift-top">
        <span class="next-label">Prossima esposizione</span>
        <span class="bin-pill ${binClass}"><span class="bin-dot" aria-hidden="true"></span>${binLabel}</span>
      </div>
      <div class="next-shift-main">
        <time class="next-date" datetime="${escapeHtml(nextShift.shiftDate)}">${escapeHtml(dp.fullDateLabel)}</time>
        <span class="next-household">Turno: <strong>${householdLabel}</strong></span>
      </div>
      ${noteHtml}
    </section>`;
      })()
    : "";

  const monthGroups = new Map<
    string,
    { label: string; items: Array<{ shift: ShiftWithHousehold; dp: ShiftDateParts }> }
  >();

  for (const shift of params.shifts) {
    const dp = formatShiftDateParts(shift.shiftDate);
    let bucket = monthGroups.get(dp.monthKey);
    if (!bucket) {
      bucket = { label: dp.monthLabel, items: [] };
      monthGroups.set(dp.monthKey, bucket);
    }
    bucket.items.push({ shift, dp });
  }

  const scheduleHtml =
    monthGroups.size > 0
      ? Array.from(monthGroups.entries())
          .map(([monthKey, bucket]) => {
            const count = bucket.items.length;
            const countLabel = `${count} ${count === 1 ? "turno" : "turni"}`;
            const safeMonthKey = escapeHtml(monthKey);
            const safeMonthLabel = escapeHtml(bucket.label);

            const rowsHtml = bucket.items
              .map(({ shift, dp }) => {
                const binClass = classifyBin(shift.binName);
                const binLabel = escapeHtml(formatBinLabel(shift.binName));
                const noteHtml = shift.note
                  ? `<div class="note">${escapeHtml(shift.note)}</div>`
                  : "";
                return `<tr>
                  <th scope="row" class="col-date"><time datetime="${escapeHtml(shift.shiftDate)}"><span class="wd">${escapeHtml(dp.weekdayShort)}</span> <span class="dt">${escapeHtml(dp.numericDate)}</span></time></th>
                  <td class="col-bin"><span class="bin-pill ${binClass}"><span class="bin-dot" aria-hidden="true"></span>${binLabel}</span>${noteHtml}</td>
                  <td class="col-household"><span class="household-name">${escapeHtml(shift.householdLabel)}</span></td>
                  <td class="col-status no-print">${renderStatusBadge(shift.status)}</td>
                </tr>`;
              })
              .join("\n");

            return `<section class="month-group" aria-labelledby="month-${safeMonthKey}">
      <div class="month-header">
        <h2 id="month-${safeMonthKey}">${safeMonthLabel}</h2>
        <span class="month-count">${escapeHtml(countLabel)}</span>
      </div>
      <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="month-${safeMonthKey}">
        <table class="shifts-table">
          <caption class="sr-only">Turni di ${safeMonthLabel}</caption>
          <thead>
            <tr>
              <th scope="col">Data</th>
              <th scope="col">Bidone</th>
              <th scope="col">Nucleo</th>
              <th scope="col" class="col-status-head no-print">Stato</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    </section>`;
          })
          .join("\n")
      : `<section class="empty-state" aria-label="Turni">Nessun turno programmato.</section>`;

  const rulesSource =
    params.group.wasteRulesText?.trim() || params.group.wasteRulesSummary?.trim() || "";

  const rulesHtml = rulesSource
    ? (() => {
        const parsed = parseWasteRules(rulesSource, params.group.municipality);
        const municipalitySuffix = params.group.municipality?.trim()
          ? ` — ${escapeHtml(params.group.municipality.trim())}`
          : "";
        const introHtml = parsed.intro
          ? `<p class="rules-intro">${escapeHtml(parsed.intro)}</p>`
          : "";
        const bodyHtml =
          parsed.sections.length > 0
            ? parsed.sections
                .map((sec) => {
                  const allowedPrefix = sec.forbidden
                    ? "<strong>Cosa conferire:</strong> "
                    : "";
                  const forbiddenHtml = sec.forbidden
                    ? `<p class="rule-forbidden"><strong>Non conferire:</strong> ${escapeHtml(sec.forbidden)}</p>`
                    : "";
                  return `<details class="rule-item">
          <summary><span class="bin-dot ${sec.binClass}" aria-hidden="true"></span><span class="rule-title">${escapeHtml(sec.title)}</span></summary>
          <div class="rule-body">
            <p class="rule-allowed">${allowedPrefix}${escapeHtml(sec.allowed)}</p>
            ${forbiddenHtml}
          </div>
        </details>`;
                })
                .join("\n")
            : `<details class="rule-item" open>
          <summary><span class="rule-title">Consulta il regolamento</span></summary>
          <div class="rule-body">
            <p class="rules-plain">${escapeHtml(parsed.fallbackPlain ?? "")}</p>
          </div>
        </details>`;

        return `<section class="rules accordion" aria-labelledby="rules-heading">
      <h2 id="rules-heading">Regolamento raccolta differenziata${municipalitySuffix}</h2>
      ${introHtml}
      ${bodyHtml}
    </section>`;
      })()
    : "";

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeDocTitle}</title>
  <style>
    :root {
      color-scheme: light dark;

      --primary-light: #1f6f50;
      --primary-dark: #52b788;
      --primary-hover-light: #18583f;
      --primary-hover-dark: #74c69d;
      --on-primary-light: #ffffff;
      --on-primary-dark: #0d2118;

      --bg-light: #f4f7f5;
      --bg-dark: #0f1512;
      --card-light: #ffffff;
      --card-dark: #161e1a;
      --card-subtle-light: #f9fbfa;
      --card-subtle-dark: #1c2621;
      --text-light: #16221c;
      --text-dark: #e6f0ea;
      --muted-light: #50635a;
      --muted-dark: #9cb0a5;
      --border-light: #d7e2dc;
      --border-dark: #2a3931;
      --chip-bg-light: #e4f2eb;
      --chip-bg-dark: #1d352a;
      --chip-text-light: #18583f;
      --chip-text-dark: #95d5b2;

      --next-bg-light: #edf7f2;
      --next-bg-dark: #152b21;
      --next-border-light: #b7decb;
      --next-border-dark: #2d5a45;

      --scrollbar-track-light: #e8efeb;
      --scrollbar-track-dark: #1a241f;
      --scrollbar-thumb-light: #7c9086;
      --scrollbar-thumb-dark: #5e7469;

      --done-bg-light: #d8f3dc;
      --done-bg-dark: #183d29;
      --done-text-light: #16442d;
      --done-text-dark: #a3e4b7;
      --skip-bg-light: #fde2e4;
      --skip-bg-dark: #451c20;
      --skip-text-light: #8f1422;
      --skip-text-dark: #f8b4ba;
      --sched-bg-light: #e9eef0;
      --sched-bg-dark: #24302c;
      --sched-text-light: #3e4d52;
      --sched-text-dark: #c5d3cd;

      --forb-bg-light: #fdf2f3;
      --forb-bg-dark: #2e191b;
      --forb-border-light: #d9534f;
      --forb-border-dark: #e06c75;
      --forb-text-light: #7a1a21;
      --forb-text-dark: #f6b8be;

      --bin-paper-bg-light: #e6f2fc;
      --bin-paper-bg-dark: #132c42;
      --bin-paper-border-light: #b6d7f5;
      --bin-paper-border-dark: #28567d;
      --bin-paper-text-light: #0d4a7c;
      --bin-paper-text-dark: #9fd0fb;
      --bin-paper-dot-light: #1d70b8;
      --bin-paper-dot-dark: #5da9ef;

      --bin-plastic-bg-light: #fff3e0;
      --bin-plastic-bg-dark: #3b260f;
      --bin-plastic-border-light: #f6cf92;
      --bin-plastic-border-dark: #7a4e17;
      --bin-plastic-text-light: #8a4300;
      --bin-plastic-text-dark: #ffd18a;
      --bin-plastic-dot-light: #d97706;
      --bin-plastic-dot-dark: #f5a623;

      --bin-organic-bg-light: #f5ede6;
      --bin-organic-bg-dark: #332419;
      --bin-organic-border-light: #dfc6b1;
      --bin-organic-border-dark: #694933;
      --bin-organic-text-light: #5c3415;
      --bin-organic-text-dark: #e6c3a5;
      --bin-organic-dot-light: #8b4f21;
      --bin-organic-dot-dark: #c98a5b;

      --bin-glass-bg-light: #e3f5ec;
      --bin-glass-bg-dark: #123324;
      --bin-glass-border-light: #a9dec4;
      --bin-glass-border-dark: #276649;
      --bin-glass-text-light: #0f5132;
      --bin-glass-text-dark: #95e0b8;
      --bin-glass-dot-light: #198754;
      --bin-glass-dot-dark: #4ec48b;

      --bin-dry-bg-light: #eef1f4;
      --bin-dry-bg-dark: #242b31;
      --bin-dry-border-light: #cfd6dd;
      --bin-dry-border-dark: #45515c;
      --bin-dry-text-light: #334155;
      --bin-dry-text-dark: #cbd5e1;
      --bin-dry-dot-light: #556475;
      --bin-dry-dot-dark: #94a3b8;

      --bin-garden-bg-light: #edf5e1;
      --bin-garden-bg-dark: #253314;
      --bin-garden-border-light: #c9dea9;
      --bin-garden-border-dark: #4a6626;
      --bin-garden-text-light: #365314;
      --bin-garden-text-dark: #cbe69c;
      --bin-garden-dot-light: #5c8a1f;
      --bin-garden-dot-dark: #95cc4c;

      --primary: var(--primary-light);
      --primary-hover: var(--primary-hover-light);
      --on-primary: var(--on-primary-light);
      --bg: var(--bg-light);
      --card: var(--card-light);
      --card-subtle: var(--card-subtle-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --border: var(--border-light);
      --chip-bg: var(--chip-bg-light);
      --chip-text: var(--chip-text-light);
      --next-bg: var(--next-bg-light);
      --next-border: var(--next-border-light);
      --scrollbar-track: var(--scrollbar-track-light);
      --scrollbar-thumb: var(--scrollbar-thumb-light);
      --done-bg: var(--done-bg-light);
      --done-text: var(--done-text-light);
      --skip-bg: var(--skip-bg-light);
      --skip-text: var(--skip-text-light);
      --sched-bg: var(--sched-bg-light);
      --sched-text: var(--sched-text-light);
      --forb-bg: var(--forb-bg-light);
      --forb-border: var(--forb-border-light);
      --forb-text: var(--forb-text-light);

      --bin-paper-bg: var(--bin-paper-bg-light);
      --bin-paper-border: var(--bin-paper-border-light);
      --bin-paper-text: var(--bin-paper-text-light);
      --bin-paper-dot: var(--bin-paper-dot-light);

      --bin-plastic-bg: var(--bin-plastic-bg-light);
      --bin-plastic-border: var(--bin-plastic-border-light);
      --bin-plastic-text: var(--bin-plastic-text-light);
      --bin-plastic-dot: var(--bin-plastic-dot-light);

      --bin-organic-bg: var(--bin-organic-bg-light);
      --bin-organic-border: var(--bin-organic-border-light);
      --bin-organic-text: var(--bin-organic-text-light);
      --bin-organic-dot: var(--bin-organic-dot-light);

      --bin-glass-bg: var(--bin-glass-bg-light);
      --bin-glass-border: var(--bin-glass-border-light);
      --bin-glass-text: var(--bin-glass-text-light);
      --bin-glass-dot: var(--bin-glass-dot-light);

      --bin-dry-bg: var(--bin-dry-bg-light);
      --bin-dry-border: var(--bin-dry-border-light);
      --bin-dry-text: var(--bin-dry-text-light);
      --bin-dry-dot: var(--bin-dry-dot-light);

      --bin-garden-bg: var(--bin-garden-bg-light);
      --bin-garden-border: var(--bin-garden-border-light);
      --bin-garden-text: var(--bin-garden-text-light);
      --bin-garden-dot: var(--bin-garden-dot-light);

      accent-color: var(--primary);
      scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --primary: var(--primary-dark);
        --primary-hover: var(--primary-hover-dark);
        --on-primary: var(--on-primary-dark);
        --bg: var(--bg-dark);
        --card: var(--card-dark);
        --card-subtle: var(--card-subtle-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --border: var(--border-dark);
        --chip-bg: var(--chip-bg-dark);
        --chip-text: var(--chip-text-dark);
        --next-bg: var(--next-bg-dark);
        --next-border: var(--next-border-dark);
        --scrollbar-track: var(--scrollbar-track-dark);
        --scrollbar-thumb: var(--scrollbar-thumb-dark);
        --done-bg: var(--done-bg-dark);
        --done-text: var(--done-text-dark);
        --skip-bg: var(--skip-bg-dark);
        --skip-text: var(--skip-text-dark);
        --sched-bg: var(--sched-bg-dark);
        --sched-text: var(--sched-text-dark);
        --forb-bg: var(--forb-bg-dark);
        --forb-border: var(--forb-border-dark);
        --forb-text: var(--forb-text-dark);
        --bin-paper-bg: var(--bin-paper-bg-dark);
        --bin-paper-border: var(--bin-paper-border-dark);
        --bin-paper-text: var(--bin-paper-text-dark);
        --bin-paper-dot: var(--bin-paper-dot-dark);
        --bin-plastic-bg: var(--bin-plastic-bg-dark);
        --bin-plastic-border: var(--bin-plastic-border-dark);
        --bin-plastic-text: var(--bin-plastic-text-dark);
        --bin-plastic-dot: var(--bin-plastic-dot-dark);
        --bin-organic-bg: var(--bin-organic-bg-dark);
        --bin-organic-border: var(--bin-organic-border-dark);
        --bin-organic-text: var(--bin-organic-text-dark);
        --bin-organic-dot: var(--bin-organic-dot-dark);
        --bin-glass-bg: var(--bin-glass-bg-dark);
        --bin-glass-border: var(--bin-glass-border-dark);
        --bin-glass-text: var(--bin-glass-text-dark);
        --bin-glass-dot: var(--bin-glass-dot-dark);
        --bin-dry-bg: var(--bin-dry-bg-dark);
        --bin-dry-border: var(--bin-dry-border-dark);
        --bin-dry-text: var(--bin-dry-text-dark);
        --bin-dry-dot: var(--bin-dry-dot-dark);
        --bin-garden-bg: var(--bin-garden-bg-dark);
        --bin-garden-border: var(--bin-garden-border-dark);
        --bin-garden-text: var(--bin-garden-text-dark);
        --bin-garden-dot: var(--bin-garden-dot-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --primary: light-dark(var(--primary-light), var(--primary-dark));
        --primary-hover: light-dark(var(--primary-hover-light), var(--primary-hover-dark));
        --on-primary: light-dark(var(--on-primary-light), var(--on-primary-dark));
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --card: light-dark(var(--card-light), var(--card-dark));
        --card-subtle: light-dark(var(--card-subtle-light), var(--card-subtle-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --chip-bg: light-dark(var(--chip-bg-light), var(--chip-bg-dark));
        --chip-text: light-dark(var(--chip-text-light), var(--chip-text-dark));
        --next-bg: light-dark(var(--next-bg-light), var(--next-bg-dark));
        --next-border: light-dark(var(--next-border-light), var(--next-border-dark));
        --scrollbar-track: light-dark(var(--scrollbar-track-light), var(--scrollbar-track-dark));
        --scrollbar-thumb: light-dark(var(--scrollbar-thumb-light), var(--scrollbar-thumb-dark));
        --done-bg: light-dark(var(--done-bg-light), var(--done-bg-dark));
        --done-text: light-dark(var(--done-text-light), var(--done-text-dark));
        --skip-bg: light-dark(var(--skip-bg-light), var(--skip-bg-dark));
        --skip-text: light-dark(var(--skip-text-light), var(--skip-text-dark));
        --sched-bg: light-dark(var(--sched-bg-light), var(--sched-bg-dark));
        --sched-text: light-dark(var(--sched-text-light), var(--sched-text-dark));
        --forb-bg: light-dark(var(--forb-bg-light), var(--forb-bg-dark));
        --forb-border: light-dark(var(--forb-border-light), var(--forb-border-dark));
        --forb-text: light-dark(var(--forb-text-light), var(--forb-text-dark));
        --bin-paper-bg: light-dark(var(--bin-paper-bg-light), var(--bin-paper-bg-dark));
        --bin-paper-border: light-dark(var(--bin-paper-border-light), var(--bin-paper-border-dark));
        --bin-paper-text: light-dark(var(--bin-paper-text-light), var(--bin-paper-text-dark));
        --bin-paper-dot: light-dark(var(--bin-paper-dot-light), var(--bin-paper-dot-dark));
        --bin-plastic-bg: light-dark(var(--bin-plastic-bg-light), var(--bin-plastic-bg-dark));
        --bin-plastic-border: light-dark(var(--bin-plastic-border-light), var(--bin-plastic-border-dark));
        --bin-plastic-text: light-dark(var(--bin-plastic-text-light), var(--bin-plastic-text-dark));
        --bin-plastic-dot: light-dark(var(--bin-plastic-dot-light), var(--bin-plastic-dot-dark));
        --bin-organic-bg: light-dark(var(--bin-organic-bg-light), var(--bin-organic-bg-dark));
        --bin-organic-border: light-dark(var(--bin-organic-border-light), var(--bin-organic-border-dark));
        --bin-organic-text: light-dark(var(--bin-organic-text-light), var(--bin-organic-text-dark));
        --bin-organic-dot: light-dark(var(--bin-organic-dot-light), var(--bin-organic-dot-dark));
        --bin-glass-bg: light-dark(var(--bin-glass-bg-light), var(--bin-glass-bg-dark));
        --bin-glass-border: light-dark(var(--bin-glass-border-light), var(--bin-glass-border-dark));
        --bin-glass-text: light-dark(var(--bin-glass-text-light), var(--bin-glass-text-dark));
        --bin-glass-dot: light-dark(var(--bin-glass-dot-light), var(--bin-glass-dot-dark));
        --bin-dry-bg: light-dark(var(--bin-dry-bg-light), var(--bin-dry-bg-dark));
        --bin-dry-border: light-dark(var(--bin-dry-border-light), var(--bin-dry-border-dark));
        --bin-dry-text: light-dark(var(--bin-dry-text-light), var(--bin-dry-text-dark));
        --bin-dry-dot: light-dark(var(--bin-dry-dot-light), var(--bin-dry-dot-dark));
        --bin-garden-bg: light-dark(var(--bin-garden-bg-light), var(--bin-garden-bg-dark));
        --bin-garden-border: light-dark(var(--bin-garden-border-light), var(--bin-garden-border-dark));
        --bin-garden-text: light-dark(var(--bin-garden-text-light), var(--bin-garden-text-dark));
        --bin-garden-dot: light-dark(var(--bin-garden-dot-light), var(--bin-garden-dot-dark));
      }
    }

    @supports not (scrollbar-color: auto) {
      .table-wrapper {
        scrollbar-width: auto;
      }
      .table-wrapper::-webkit-scrollbar {
        width: 10px;
        height: 10px;
      }
      .table-wrapper::-webkit-scrollbar-thumb {
        background: var(--scrollbar-thumb);
        border-radius: 999px;
      }
      .table-wrapper::-webkit-scrollbar-track {
        background: var(--scrollbar-track);
      }
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
      padding: 12px 10px 28px;
      -webkit-font-smoothing: antialiased;
    }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
      border: 0;
    }

    .wrap {
      max-width: 920px;
      width: 100%;
      margin: 0 auto;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px 14px;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.05);
    }

    .page-header {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }

    .eyebrow {
      display: inline-block;
      font-size: 0.72rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--primary);
      margin-bottom: 2px;
    }

    h1 {
      margin: 0;
      font-size: 1.45rem;
      line-height: 1.2;
      color: var(--text);
      letter-spacing: -0.015em;
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 8px;
      margin-top: 8px;
    }

    .meta-pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--card-subtle);
      border: 1px solid var(--border);
      color: var(--muted);
      font-size: 0.8rem;
      font-weight: 500;
    }

    .actions {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      width: 100%;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 9px 12px;
      border-radius: 10px;
      text-decoration: none;
      font-family: inherit;
      font-size: 0.84rem;
      font-weight: 600;
      line-height: 1.2;
      cursor: pointer;
      border: 1px solid var(--primary);
      white-space: nowrap;
      transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }

    .btn:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
    }

    .btn-icon {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }

    .btn-primary {
      background: var(--primary);
      color: var(--on-primary);
    }

    .btn-primary:hover {
      background: var(--primary-hover);
      border-color: var(--primary-hover);
    }

    .btn-outline {
      background: transparent;
      color: var(--primary);
    }

    .btn-outline:hover {
      background: var(--chip-bg);
    }

    .next-shift {
      margin-top: 16px;
      padding: 14px 16px;
      background: var(--next-bg);
      border: 1px solid var(--next-border);
      border-left: 4px solid var(--primary);
      border-radius: 12px;
    }

    .next-shift-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .next-label {
      font-size: 0.75rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--primary);
    }

    .next-shift-main {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 4px 12px;
    }

    .next-date {
      font-size: 1.08rem;
      font-weight: 700;
      color: var(--text);
    }

    .next-household {
      font-size: 0.9rem;
      color: var(--muted);
    }

    .next-household strong {
      color: var(--text);
    }

    .next-note {
      margin-top: 6px;
      font-size: 0.82rem;
      color: var(--muted);
    }

    .households {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 10px;
      margin-top: 16px;
      padding: 10px 12px;
      background: var(--card-subtle);
      border: 1px solid var(--border);
      border-radius: 10px;
    }

    .section-label {
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--muted);
    }

    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .chip {
      display: inline-flex;
      align-items: center;
      background: var(--chip-bg);
      color: var(--chip-text);
      padding: 2px 10px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
    }

    .month-group {
      margin-top: 22px;
    }

    .month-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
      padding-bottom: 6px;
      border-bottom: 2px solid var(--border);
    }

    .month-header h2 {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 700;
      color: var(--primary);
    }

    .month-count {
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .table-wrapper {
      overflow-x: auto;
      max-inline-size: 100%;
      container-type: inline-size;
      border-radius: 12px;
    }

    .table-wrapper:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
    }

    .shifts-table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.92rem;
      --label-household: "Nucleo";
    }

    .shifts-table thead {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
    }

    .shifts-table thead th {
      background: var(--primary);
      color: var(--on-primary);
      font-weight: 600;
      font-size: 0.82rem;
      letter-spacing: 0.02em;
      text-align: left;
      padding: 10px 12px;
      border-bottom: 1px solid var(--primary);
    }

    .shifts-table thead th:first-child {
      border-top-left-radius: 10px;
    }

    .shifts-table thead th:last-child {
      border-top-right-radius: 10px;
    }

    .shifts-table thead th.col-status-head {
      text-align: right;
    }

    .shifts-table tbody th,
    .shifts-table tbody td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: middle;
    }

    .shifts-table tbody tr:nth-child(even) th,
    .shifts-table tbody tr:nth-child(even) td {
      background: var(--card-subtle);
    }

    .shifts-table tbody tr:last-child th,
    .shifts-table tbody tr:last-child td {
      border-bottom: 0;
    }

    .col-date {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      color: var(--text);
    }

    .col-date .wd {
      display: inline-block;
      min-width: 2.3em;
      color: var(--muted);
      font-weight: 600;
      font-size: 0.84rem;
    }

    .col-date .dt {
      color: var(--text);
      font-weight: 700;
    }

    .col-status {
      text-align: right;
      white-space: nowrap;
    }

    .household-name {
      font-weight: 600;
      color: var(--text);
    }

    .bin-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      font-size: 0.82rem;
      font-weight: 600;
      line-height: 1.3;
      max-width: 100%;
    }

    .bin-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 999px;
      flex-shrink: 0;
      background: var(--primary);
    }

    .bin-pill.bin-paper { background: var(--bin-paper-bg); border-color: var(--bin-paper-border); color: var(--bin-paper-text); }
    .bin-pill.bin-paper .bin-dot, .bin-dot.bin-paper { background: var(--bin-paper-dot); }

    .bin-pill.bin-plastic { background: var(--bin-plastic-bg); border-color: var(--bin-plastic-border); color: var(--bin-plastic-text); }
    .bin-pill.bin-plastic .bin-dot, .bin-dot.bin-plastic { background: var(--bin-plastic-dot); }

    .bin-pill.bin-organic { background: var(--bin-organic-bg); border-color: var(--bin-organic-border); color: var(--bin-organic-text); }
    .bin-pill.bin-organic .bin-dot, .bin-dot.bin-organic { background: var(--bin-organic-dot); }

    .bin-pill.bin-glass { background: var(--bin-glass-bg); border-color: var(--bin-glass-border); color: var(--bin-glass-text); }
    .bin-pill.bin-glass .bin-dot, .bin-dot.bin-glass { background: var(--bin-glass-dot); }

    .bin-pill.bin-dry { background: var(--bin-dry-bg); border-color: var(--bin-dry-border); color: var(--bin-dry-text); }
    .bin-pill.bin-dry .bin-dot, .bin-dot.bin-dry { background: var(--bin-dry-dot); }

    .bin-pill.bin-garden { background: var(--bin-garden-bg); border-color: var(--bin-garden-border); color: var(--bin-garden-text); }
    .bin-pill.bin-garden .bin-dot, .bin-dot.bin-garden { background: var(--bin-garden-dot); }

    .bin-pill.bin-other { background: var(--chip-bg); border-color: var(--next-border); color: var(--chip-text); }
    .bin-pill.bin-other .bin-dot, .bin-dot.bin-other { background: var(--primary); }

    .note {
      font-size: 0.78rem;
      color: var(--muted);
      margin-top: 3px;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1.4;
    }

    .badge.done { background: var(--done-bg); color: var(--done-text); }
    .badge.skip { background: var(--skip-bg); color: var(--skip-text); }
    .badge.sched { background: var(--sched-bg); color: var(--sched-text); }

    .empty-state {
      margin-top: 20px;
      padding: 28px 16px;
      text-align: center;
      color: var(--muted);
      background: var(--card-subtle);
      border: 1px dashed var(--border);
      border-radius: 12px;
      font-size: 0.92rem;
    }

    @container (width < 540px) {
      .shifts-table,
      .shifts-table tbody {
        display: block;
        width: 100%;
      }

      .shifts-table thead {
        display: none;
      }

      .shifts-table tbody tr {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: 7px 10px;
        padding: 11px 12px;
        margin-block-end: 8px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--card-subtle);
      }

      .shifts-table tbody tr:last-child {
        margin-block-end: 0;
      }

      .shifts-table tbody tr:nth-child(even) th,
      .shifts-table tbody tr:nth-child(even) td {
        background: transparent;
      }

      .shifts-table tbody th.col-date {
        grid-column: 1;
        grid-row: 1;
        display: block;
        padding: 0;
        border: 0;
        background: transparent;
        font-size: 0.94rem;
      }

      .shifts-table tbody td.col-status {
        grid-column: 2;
        grid-row: 1;
        justify-self: end;
        display: block;
        padding: 0;
        border: 0;
        background: transparent;
      }

      .shifts-table tbody td.col-bin {
        grid-column: 1;
        grid-row: 2;
        display: block;
        padding: 0;
        border: 0;
        min-width: 0;
        background: transparent;
      }

      .shifts-table tbody td.col-household {
        grid-column: 2;
        grid-row: 2;
        justify-self: end;
        display: block;
        padding: 0;
        border: 0;
        font-size: 0.84rem;
        text-align: right;
        background: transparent;
      }

      .shifts-table tbody td.col-household::before {
        content: var(--label-household) ": ";
        color: var(--muted);
        font-weight: 500;
      }
    }

    .rules {
      margin-top: 28px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
    }

    .rules h2 {
      margin: 0 0 8px 0;
      font-size: 1.12rem;
      color: var(--primary);
    }

    .rules-intro {
      margin: 0 0 12px 0;
      font-size: 0.84rem;
      color: var(--muted);
    }

    .rule-item {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--card-subtle);
      margin-bottom: 8px;
      overflow: hidden;
    }

    .rule-item:last-of-type {
      margin-bottom: 0;
    }

    .rule-item summary {
      list-style: none;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 12px 14px;
      font-weight: 600;
      font-size: 0.92rem;
      color: var(--text);
      cursor: pointer;
    }

    .rule-item summary::-webkit-details-marker {
      display: none;
    }

    .rule-item summary:hover {
      background: var(--chip-bg);
    }

    .rule-item summary:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: -2px;
    }

    .rule-item summary::before {
      content: "";
      inline-size: 1em;
      block-size: 1em;
      flex-shrink: 0;
      background-color: var(--muted);
      -webkit-mask: ${CHEVRON_DATA_URI} no-repeat center / contain;
      mask: ${CHEVRON_DATA_URI} no-repeat center / contain;
      rotate: -90deg;
    }

    .rule-item[open] > summary::before {
      rotate: 0deg;
    }

    .rule-item[open] > summary {
      border-bottom: 1px solid var(--border);
    }

    .rule-title {
      flex: 1;
      min-width: 0;
    }

    .rule-body {
      padding: 12px 14px;
      font-size: 0.88rem;
      line-height: 1.55;
      color: var(--text);
      background: var(--card);
    }

    .rule-allowed {
      margin: 0;
    }

    .rule-forbidden {
      margin: 10px 0 0 0;
      padding: 8px 11px;
      background: var(--forb-bg);
      border-left: 3px solid var(--forb-border);
      border-radius: 6px;
      color: var(--forb-text);
      font-size: 0.84rem;
    }

    .rules-plain {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .rule-item::details-content {
      interpolate-size: allow-keywords;
      overflow: clip;
      contain: layout;
    }

    .rule-item:not([open])::details-content {
      block-size: 0;
    }

    @media (prefers-reduced-motion: no-preference) {
      .rule-item summary::before {
        transition: rotate 0.2s ease;
      }

      .rule-item::details-content {
        transition: block-size, content-visibility, display;
        transition-duration: 0.25s;
        transition-timing-function: ease-in-out;
        transition-behavior: allow-discrete;
      }
    }

    footer {
      margin-top: 22px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 0.78rem;
      color: var(--muted);
      text-align: center;
    }

    @media (min-width: 640px) {
      body {
        padding: 28px 20px 44px;
      }

      .wrap {
        padding: 28px 32px;
      }

      .page-header {
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
      }

      h1 {
        font-size: 1.7rem;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        width: auto;
      }

      footer {
        text-align: right;
      }
    }

    @media print {
      :root {
        color-scheme: light;
        --primary: #1f6f50;
        --on-primary: #ffffff;
        --bg: #ffffff;
        --card: #ffffff;
        --card-subtle: #f6f8f7;
        --text: #111815;
        --muted: #4b5c54;
        --border: #cbd5d0;
        --chip-bg: #e8f3ee;
        --chip-text: #16442d;
        --next-bg: #edf7f2;
        --next-border: #b7decb;
        --forb-bg: #fdf2f3;
        --forb-border: #c93b37;
        --forb-text: #6e141a;
      }

      body {
        background: #fff;
        color: #111815;
        padding: 0;
      }

      .wrap {
        max-width: none;
        border: none;
        border-radius: 0;
        box-shadow: none;
        padding: 0;
      }

      .no-print {
        display: none !important;
      }

      .table-wrapper {
        overflow: visible;
        container-type: normal;
      }

      .shifts-table {
        display: table !important;
        width: 100% !important;
        border-collapse: collapse !important;
      }

      .shifts-table thead {
        display: table-header-group !important;
        position: static !important;
      }

      .shifts-table tbody {
        display: table-row-group !important;
      }

      .shifts-table tr {
        display: table-row !important;
        border: none !important;
        margin: 0 !important;
        padding: 0 !important;
        background: transparent !important;
        break-inside: avoid;
      }

      .shifts-table th,
      .shifts-table td {
        display: table-cell !important;
        padding: 7px 10px !important;
        border-bottom: 1px solid #cbd5d0 !important;
        font-size: 0.88rem !important;
        text-align: left !important;
      }

      .shifts-table thead th {
        background: #1f6f50 !important;
        color: #ffffff !important;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }

      .shifts-table tbody td.col-household::before {
        content: none !important;
      }

      .bin-pill,
      .bin-dot,
      .next-shift,
      .rule-forbidden,
      .chip {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }

      .rule-item {
        break-inside: avoid;
      }

      .rule-item::details-content {
        content-visibility: visible !important;
        block-size: auto !important;
        display: block !important;
      }

      .rule-item summary::before {
        display: none;
      }

      .rule-item > summary {
        border-bottom: 1px solid #cbd5d0;
      }
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="page-header">
      <div>
        <span class="eyebrow">${safeEyebrow}</span>
        <h1>${safeHeading}</h1>
        <div class="meta">
          <span class="meta-pill">${safeMunicipality}</span>
          <span class="meta-pill">Promemoria ore ${safeReminder}</span>
        </div>
      </div>
      <div class="actions no-print">
        <button type="button" id="print-btn" class="btn btn-primary">${PRINT_ICON_SVG}<span>Stampa / PDF</span></button>
        <a class="btn btn-outline" href="${icsHref}">${CALENDAR_ICON_SVG}<span>Abbonati (.ics)</span></a>
      </div>
    </header>
    ${nextShiftHtml}
    ${householdsHtml}
    ${scheduleHtml}
    ${rulesHtml}
    <footer>Generato automaticamente da ${safeFooterBrand}</footer>
  </main>
  <script>${CALENDAR_PRINT_SCRIPT}</script>
</body>
</html>`;
}
