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

function sanitizeIcsHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function toIcsDate(isoDate: string): string {
  return isoDate.replace(/-/g, "");
}

function slugifyBin(binName: string): string {
  return binName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "rifiuti";
}

/** Fold an iCalendar content line to at most 75 UTF-8 octets per RFC 5545 §3.1. */
function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  const maxBytes = 75;
  if (encoder.encode(line).byteLength <= maxBytes) return line;

  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of line) {
    const chBytes = encoder.encode(ch).byteLength;
    const limit = parts.length === 0 ? maxBytes : maxBytes - 1;
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts.join("\r\n ");
}

export function generateIcalFeed(
  group: CondoGroup,
  shifts: ShiftWithHousehold[],
  now: Date = new Date()
): string {
  const calName = escapeIcsText(`Turni Rifiuti - ${group.name}`);
  const timezone = sanitizeIcsHeaderValue(group.timezone || "Europe/Rome");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//EcoTurni Bot//Condo Waste Calendar//IT",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${calName}`,
    `X-WR-TIMEZONE:${timezone}`,
  ];

  const dtStamp = now.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  for (const shift of shifts) {
    if (shift.status === "skipped") continue;
    const dtStart = toIcsDate(shift.shiftDate);
    const dtEnd = toIcsDate(formatIsoDate(addDays(parseIsoDate(shift.shiftDate), 1)));
    const summary = escapeIcsText(`${shift.binName} - ${shift.householdLabel}`);
    const description = escapeIcsText(
      `Turno esposizione ${shift.binName} assegnato a ${shift.householdLabel}` +
        (shift.note ? `\nNota: ${shift.note}` : "")
    );
    const uid = `${group.id}-${shift.shiftDate}-${slugifyBin(shift.binName)}@ecoturni.local`;

    lines.push(
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEnd}`,
      `SUMMARY:${summary}`,
      `DESCRIPTION:${description}`,
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText(`Promemoria esposizione ${shift.binName}`)}`,
      "TRIGGER:-PT12H",
      "END:VALARM",
      "END:VEVENT"
    );
  }

  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

