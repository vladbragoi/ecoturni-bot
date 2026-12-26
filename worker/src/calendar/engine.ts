/**
 * 100% Deterministic Calendar Rotation Engine.
 * Dates, ISO week parity, municipal holiday overrides, and household turn fairness
 * are computed purely in deterministic TypeScript (never delegated to an LLM).
 */

import type {
  CollectionRule,
  HolidayOverride,
  Household,
  Shift,
} from "../types/domain.js";

export const ITALIAN_WEEKDAYS = [
  "Lunedì",
  "Martedì",
  "Mercoledì",
  "Giovedì",
  "Venerdì",
  "Sabato",
  "Domenica",
] as const;

/** Parse YYYY-MM-DD into a UTC Date at midnight (avoids local DST shifts). */
export function parseIsoDate(isoDate: string): Date {
  const parts = isoDate.split("-").map(Number);
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  return new Date(Date.UTC(year, month - 1, day));
}

/** Format a UTC Date into YYYY-MM-DD. */
export function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Format YYYY-MM-DD into DD/MM/YYYY for Italian chat/UI display. */
export function formatItalianDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  if (!y || !m || !d) return isoDate;
  return `${d}/${m}/${y}`;
}

/** Add days to a UTC Date, returning a new Date. */
export function addDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

/** Return 0 = Monday .. 6 = Sunday for a UTC Date. */
export function getIsoWeekday(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

/** Return Monday (YYYY-MM-DD) of the ISO week containing isoDate. */
export function getMondayOfWeek(isoDate: string): string {
  const d = parseIsoDate(isoDate);
  const offset = getIsoWeekday(d);
  return formatIsoDate(addDays(d, -offset));
}

/** Return the next Monday strictly after isoDate (or same day if includeToday && Monday). */
export function getNextMonday(isoDate: string, includeToday = false): string {
  const d = parseIsoDate(isoDate);
  const wd = getIsoWeekday(d);
  if (includeToday && wd === 0) {
    return formatIsoDate(d);
  }
  const daysToAdd = wd === 0 ? 7 : 7 - wd;
  return formatIsoDate(addDays(d, daysToAdd));
}

/** Compute ISO 8601 week number (1..53) for biweekly even/odd collection schedules. */
export function getIsoWeekNumber(date: Date): number {
  const temp = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
  // Thursday in current week decides the year
  const dayNum = temp.getUTCDay() || 7;
  temp.setUTCDate(temp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(temp.getUTCFullYear(), 0, 1));
  return Math.ceil(((temp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/** Get current local YYYY-MM-DD and HH:MM in the specified IANA timezone. */
export function getLocalDateTime(
  now: Date,
  timezone: string
): { isoDate: string; hhmm: string } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");

  return {
    isoDate: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${hour}:${get("minute")}`,
  };
}

export interface GenerateShiftsOptions {
  groupId: string;
  households: Household[];
  rules: CollectionRule[];
  holidays?: HolidayOverride[];
  startMondayIso: string;
  weeksCount: number;
  startHouseholdIndex?: number;
}

function generateShiftsForWeek(opts: {
  groupId: string;
  weekMonday: Date;
  householdId: string;
  rules: CollectionRule[];
  holidays: HolidayOverride[];
  defaultNote?: string | null;
}): Omit<Shift, "id">[] {
  const isoWeek = getIsoWeekNumber(opts.weekMonday);
  const generated: Omit<Shift, "id">[] = [];

  for (const rule of opts.rules) {
    if (rule.frequency === "biweekly_even" && isoWeek % 2 !== 0) {
      continue;
    }
    if (rule.frequency === "biweekly_odd" && isoWeek % 2 === 0) {
      continue;
    }

    const baseDate = addDays(opts.weekMonday, rule.weekday);
    const baseDateIso = formatIsoDate(baseDate);

    // Check matching holiday override (bin-specific first, then whole-day override)
    const holiday =
      opts.holidays.find(
        (h) =>
          h.originalDate === baseDateIso &&
          h.binName !== null &&
          h.binName.toLowerCase() === rule.binName.toLowerCase()
      ) ??
      opts.holidays.find((h) => h.originalDate === baseDateIso && h.binName === null);

    if (holiday) {
      if (holiday.movedToDate === null) {
        // Municipal collection cancelled on this holiday
        generated.push({
          groupId: opts.groupId,
          shiftDate: baseDateIso,
          binName: rule.binName,
          householdId: opts.householdId,
          status: "skipped",
          note: holiday.note ?? opts.defaultNote ?? null,
        });
        continue;
      }
      generated.push({
        groupId: opts.groupId,
        shiftDate: holiday.movedToDate,
        binName: rule.binName,
        householdId: opts.householdId,
        status: "scheduled",
        note: holiday.note ?? opts.defaultNote ?? null,
      });
      continue;
    }

    generated.push({
      groupId: opts.groupId,
      shiftDate: baseDateIso,
      binName: rule.binName,
      householdId: opts.householdId,
      status: "scheduled",
      note: rule.notes ?? opts.defaultNote ?? null,
    });
  }

  return generated;
}

/**
 * Deterministically generate N weeks of shifts across active participating households.
 *
 * Guarantees:
 * 1. Only households with `participates === true` receive shifts (ordered by `rotationOrder`).
 * 2. Couples/families grouped into one household get exactly ONE rotation slot.
 * 3. Weekly, biweekly-even, and biweekly-odd municipal rules are respected via ISO week numbers.
 * 4. Municipal holiday overrides deterministically reschedule or cancel affected dates.
 */
export function generateDeterministicShifts(
  opts: GenerateShiftsOptions
): Omit<Shift, "id">[] {
  const activeHouseholds = opts.households
    .filter((h) => h.participates)
    .sort((a, b) => a.rotationOrder - b.rotationOrder || a.label.localeCompare(b.label));

  if (activeHouseholds.length === 0 || opts.rules.length === 0 || opts.weeksCount <= 0) {
    return [];
  }

  const sortedRules = [...opts.rules].sort(
    (a, b) => a.weekday - b.weekday || a.binName.localeCompare(b.binName)
  );
  const holidays = opts.holidays ?? [];
  const startMonday = parseIsoDate(getMondayOfWeek(opts.startMondayIso));
  const startIdx = opts.startHouseholdIndex ?? 0;

  const generated: Omit<Shift, "id">[] = [];

  for (let weekIdx = 0; weekIdx < opts.weeksCount; weekIdx++) {
    const weekMonday = addDays(startMonday, weekIdx * 7);
    const household = activeHouseholds[(startIdx + weekIdx) % activeHouseholds.length]!;
    generated.push(
      ...generateShiftsForWeek({
        groupId: opts.groupId,
        weekMonday,
        householdId: household.id,
        rules: sortedRules,
        holidays,
      })
    );
  }

  return generated.sort(
    (a, b) => a.shiftDate.localeCompare(b.shiftDate) || a.binName.localeCompare(b.binName)
  );
}

/**
 * Deterministically expand explicit weekly household assignments into concrete shifts
 * using municipal collection rules (or a single "Turno settimanale" entry per Monday if none exist).
 */
export function expandWeeklyAssignmentsToShifts(opts: {
  groupId: string;
  weeklyAssignments: Array<{
    weekStartDate: string;
    householdId: string;
    note?: string | null;
  }>;
  rules: CollectionRule[];
  holidays?: HolidayOverride[];
}): Omit<Shift, "id">[] {
  if (opts.weeklyAssignments.length === 0) return [];

  const sortedRules = [...opts.rules].sort(
    (a, b) => a.weekday - b.weekday || a.binName.localeCompare(b.binName)
  );
  const holidays = opts.holidays ?? [];
  const seenMondays = new Set<string>();
  const generated: Omit<Shift, "id">[] = [];

  for (const w of opts.weeklyAssignments) {
    const mondayIso = getMondayOfWeek(w.weekStartDate);
    if (seenMondays.has(mondayIso)) continue;
    seenMondays.add(mondayIso);

    if (sortedRules.length === 0) {
      generated.push({
        groupId: opts.groupId,
        shiftDate: mondayIso,
        binName: "Turno settimanale",
        householdId: w.householdId,
        status: "scheduled",
        note: w.note ?? null,
      });
      continue;
    }

    generated.push(
      ...generateShiftsForWeek({
        groupId: opts.groupId,
        weekMonday: parseIsoDate(mondayIso),
        householdId: w.householdId,
        rules: sortedRules,
        holidays,
        defaultNote: w.note ?? null,
      })
    );
  }

  return generated.sort(
    (a, b) => a.shiftDate.localeCompare(b.shiftDate) || a.binName.localeCompare(b.binName)
  );
}
