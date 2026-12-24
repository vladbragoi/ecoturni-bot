/**
 * RFC 5545 iCalendar (.ics) generator so residents can subscribe directly
 * from Apple Calendar, Google Calendar, or Outlook.
 */

import type { CondoGroup, ShiftWithHousehold } from "../types/domain.js";
import { addDays, formatIsoDate, parseIsoDate } from "./engine.js";

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function toIcsDate(isoDate: string): string {
  return isoDate.replace(/-/g, "");
}

export function generateIcalFeed(
  group: CondoGroup,
  shifts: ShiftWithHousehold[]
): string {
  const calName = escapeIcsText(`Turni Rifiuti - ${group.name}`);
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//EcoTurni Bot//Condo Waste Calendar//IT",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${calName}`,
    `X-WR-TIMEZONE:${group.timezone}`,
  ];

  const dtStamp = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  for (const shift of shifts) {
    if (shift.status === "skipped") continue;
    const dtStart = toIcsDate(shift.shiftDate);
    const dtEnd = toIcsDate(formatIsoDate(addDays(parseIsoDate(shift.shiftDate), 1)));
    const summary = escapeIcsText(`${shift.binName} - ${shift.householdLabel}`);
    const description = escapeIcsText(
      `Turno esposizione ${shift.binName} assegnato a ${shift.householdLabel}` +
        (shift.note ? `\nNota: ${shift.note}` : "")
    );

    lines.push(
      "BEGIN:VEVENT",
      `UID:${shift.id}@ecoturni.local`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEnd}`,
      `SUMMARY:${summary}`,
      `DESCRIPTION:${description}`,
      "END:VEVENT"
    );
  }

  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}
