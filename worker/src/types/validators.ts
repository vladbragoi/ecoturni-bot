/**
 * Zero-dependency strict runtime validators for LLM outputs and Bridge webhook payloads.
 * Keeps the Cloudflare Worker bundle tiny (~35 KiB) for minimal edge cold starts.
 */

import type { ChannelWebhookEvent, MediaAttachment } from "../types/channel.js";
import type {
  CollectionFrequency,
  ExtractedExistingCalendar,
  ExtractedMunicipalSchedule,
} from "../types/domain.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const VALID_FREQUENCIES = new Set<CollectionFrequency>([
  "weekly",
  "biweekly_even",
  "biweekly_odd",
]);

const VALID_INTENTS = new Set([
  "today_shift",
  "next_shift",
  "my_next_shift",
  "upcoming_shifts",
  "show_calendar_link",
  "mark_done",
  "request_swap",
  "accept_swap",
  "reject_swap",
  "waste_question",
  "regulation_summary",
  "regulation_full",
  "update_regulation",
  "update_municipality",
  "census_status",
  "start_census",
  "census_update",
  "add_external_household",
  "remove_household",
  "municipal_schedule",
  "import_calendar",
  "confirm_schedule",
  "confirm_action",
  "cancel_action",
  "year_recap",
  "help",
  "chat",
  "unknown",
] as const);

export type ValidIntent =
  | "today_shift"
  | "next_shift"
  | "my_next_shift"
  | "upcoming_shifts"
  | "show_calendar_link"
  | "mark_done"
  | "request_swap"
  | "accept_swap"
  | "reject_swap"
  | "waste_question"
  | "regulation_summary"
  | "regulation_full"
  | "update_regulation"
  | "update_municipality"
  | "census_status"
  | "start_census"
  | "census_update"
  | "add_external_household"
  | "remove_household"
  | "municipal_schedule"
  | "import_calendar"
  | "confirm_schedule"
  | "confirm_action"
  | "cancel_action"
  | "year_recap"
  | "help"
  | "chat"
  | "unknown";

export interface ParsedCensusReply {
  understood: boolean;
  participates: boolean | null;
  householdLabel: string | null;
  sharedWithNames: string[];
  isPrimaryContact: boolean;
  notifyAllMembers: boolean;
  clarificationQuestion: string | null;
}

export interface ParsedUserIntent {
  intent: ValidIntent;
  targetHouseholdHint: string | null;
  senderHouseholdHint?: string | null;
  swapMode?: "swap" | "takeover" | null;
  wasteItemQuery: string | null;
  binFilter: string | null;
  targetDateIso: string | null;
  municipalityName: string | null;
  regulationText: string | null;
  recapYear?: number | null;
  conversationalReply: string | null;
}

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseWeekdayInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 6) {
    return raw;
  }
  if (typeof raw === "string" && /^[0-6]$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return null;
}

export function parseStrictFrequency(raw: unknown, label: string): CollectionFrequency {
  if (raw === undefined || raw === null || raw === "") {
    return "weekly";
  }
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase() as CollectionFrequency;
    if (VALID_FREQUENCIES.has(clean)) return clean;
  }
  throw new Error(`${label}.frequency must be one of weekly, biweekly_even, biweekly_odd`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function validateCensusReply(raw: unknown): ParsedCensusReply {
  const obj = asRecord(raw, "CensusReply");
  if (typeof obj.understood !== "boolean") {
    throw new Error("CensusReply.understood must be boolean");
  }
  if (obj.participates !== null && typeof obj.participates !== "boolean") {
    throw new Error("CensusReply.participates must be boolean or null");
  }
  const sharedRaw = Array.isArray(obj.sharedWithNames) ? obj.sharedWithNames : [];
  return {
    understood: obj.understood,
    participates: obj.participates,
    householdLabel: asNullableTrimmedString(obj.householdLabel),
    sharedWithNames: sharedRaw
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean),
    isPrimaryContact:
      typeof obj.isPrimaryContact === "boolean" ? obj.isPrimaryContact : true,
    notifyAllMembers:
      typeof obj.notifyAllMembers === "boolean" ? obj.notifyAllMembers : false,
    clarificationQuestion: asNullableTrimmedString(obj.clarificationQuestion),
  };
}

export function validateMunicipalSchedule(raw: unknown): ExtractedMunicipalSchedule {
  const obj = asRecord(raw, "MunicipalSchedule");
  const municipality =
    typeof obj.municipality === "string" && obj.municipality.trim()
      ? obj.municipality.trim()
      : "Comune";
  if (!Array.isArray(obj.rules) || obj.rules.length === 0) {
    throw new Error("MunicipalSchedule.rules must be a non-empty array");
  }

  const rules = obj.rules.map((item, idx) => {
    const r = asRecord(item, `rules[${idx}]`);
    const weekday = parseWeekdayInt(r.weekday);
    if (weekday === null) {
      throw new Error(`rules[${idx}].weekday must be integer 0..6`);
    }
    if (typeof r.binName !== "string" || !r.binName.trim()) {
      throw new Error(`rules[${idx}].binName must be non-empty string`);
    }
    const freq = parseStrictFrequency(r.frequency, `rules[${idx}]`);
    return {
      weekday,
      binName: r.binName.trim(),
      frequency: freq,
      notes: typeof r.notes === "string" ? r.notes : null,
    };
  });

  const holidaysRaw = Array.isArray(obj.holidays) ? obj.holidays : [];
  const holidays: ExtractedMunicipalSchedule["holidays"] = [];
  for (const item of holidaysRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const h = item as Record<string, unknown>;
    if (typeof h.originalDate !== "string" || !isValidIsoDate(h.originalDate)) {
      continue;
    }
    const movedToDate =
      typeof h.movedToDate === "string" && isValidIsoDate(h.movedToDate)
        ? h.movedToDate
        : null;
    const note =
      typeof h.note === "string" && h.note.trim()
        ? h.note.trim()
        : "Eccezione festività";
    holidays.push({
      originalDate: h.originalDate,
      movedToDate,
      binName: typeof h.binName === "string" ? h.binName : null,
      note,
    });
  }

  return {
    municipality,
    rules,
    holidays,
    wasteRulesSummary:
      typeof obj.wasteRulesSummary === "string" ? obj.wasteRulesSummary : "",
  };
}

function asNullableTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function validateUserIntent(raw: unknown): ParsedUserIntent {
  const obj = asRecord(raw, "UserIntent");
  const rawIntent = typeof obj.intent === "string" ? obj.intent.trim() : "";
  if (!rawIntent || !VALID_INTENTS.has(rawIntent as ValidIntent)) {
    throw new Error(`UserIntent.intent invalid: ${rawIntent || "(empty)"}`);
  }
  const intent = rawIntent as ValidIntent;
  const rawDate = asNullableTrimmedString(obj.targetDateIso);
  const rawSwapMode =
    obj.swapMode === "swap" || obj.swapMode === "takeover" ? obj.swapMode : null;
  const rawRecapYear =
    typeof obj.recapYear === "number" &&
    Number.isInteger(obj.recapYear) &&
    obj.recapYear >= 2020 &&
    obj.recapYear <= 2100
      ? obj.recapYear
      : null;
  return {
    intent,
    targetHouseholdHint: asNullableTrimmedString(obj.targetHouseholdHint),
    senderHouseholdHint: asNullableTrimmedString(obj.senderHouseholdHint),
    swapMode: rawSwapMode,
    wasteItemQuery: asNullableTrimmedString(obj.wasteItemQuery),
    binFilter: asNullableTrimmedString(obj.binFilter),
    targetDateIso: rawDate && isValidIsoDate(rawDate) ? rawDate : null,
    municipalityName: asNullableTrimmedString(obj.municipalityName),
    regulationText: asNullableTrimmedString(obj.regulationText),
    recapYear: rawRecapYear,
    conversationalReply: asNullableTrimmedString(obj.conversationalReply),
  };
}

export interface ParsedWasteRegulation {
  municipality: string | null;
  wasteRulesSummary: string;
}

export function validateWasteRegulation(raw: unknown): ParsedWasteRegulation {
  const obj = asRecord(raw, "WasteRegulation");
  const municipality =
    typeof obj.municipality === "string" && obj.municipality.trim()
      ? obj.municipality.trim()
      : null;
  const summary =
    typeof obj.wasteRulesSummary === "string" ? obj.wasteRulesSummary.trim() : "";
  if (!summary) {
    throw new Error("WasteRegulation.wasteRulesSummary must be a non-empty string");
  }
  return {
    municipality,
    wasteRulesSummary: summary.slice(0, 6000),
  };
}

function normalizeLabelKey(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function validateExistingCalendar(raw: unknown): ExtractedExistingCalendar {
  const obj = asRecord(raw, "ExistingCalendar");
  const municipalityRaw = asNullableTrimmedString(obj.municipality);
  const municipality = municipalityRaw ? municipalityRaw.slice(0, 120) : null;

  const rules: ExtractedExistingCalendar["rules"] = [];
  if (Array.isArray(obj.rules)) {
    for (const item of obj.rules.slice(0, 30)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const weekday = parseWeekdayInt(r.weekday);
      if (weekday === null) {
        continue;
      }
      const binName = asNullableTrimmedString(r.binName);
      if (!binName) continue;
      const frequency = parseStrictFrequency(r.frequency, "ExistingCalendar.rules");
      rules.push({
        weekday,
        binName,
        frequency,
        notes: asNullableTrimmedString(r.notes),
      });
    }
  }

  const holidays: ExtractedExistingCalendar["holidays"] = [];
  if (Array.isArray(obj.holidays)) {
    for (const item of obj.holidays.slice(0, 60)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const h = item as Record<string, unknown>;
      if (typeof h.originalDate !== "string" || !isValidIsoDate(h.originalDate)) {
        continue;
      }
      const movedToDate =
        typeof h.movedToDate === "string" && isValidIsoDate(h.movedToDate)
          ? h.movedToDate
          : null;
      const note = asNullableTrimmedString(h.note) ?? "Eccezione festività";
      holidays.push({
        originalDate: h.originalDate,
        movedToDate,
        binName: asNullableTrimmedString(h.binName),
        note,
      });
    }
  }

  const explicitShifts: ExtractedExistingCalendar["explicitShifts"] = [];
  if (Array.isArray(obj.explicitShifts)) {
    for (const item of obj.explicitShifts.slice(0, 400)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      if (typeof s.shiftDate !== "string" || !isValidIsoDate(s.shiftDate)) {
        continue;
      }
      const binName = asNullableTrimmedString(s.binName);
      const householdLabelRaw = asNullableTrimmedString(s.householdLabel);
      if (!binName || !householdLabelRaw) continue;
      explicitShifts.push({
        shiftDate: s.shiftDate,
        binName,
        householdLabel: householdLabelRaw.replace(/\s+/g, " ").slice(0, 80),
        note: asNullableTrimmedString(s.note),
      });
    }
  }

  const weeklyAssignments: ExtractedExistingCalendar["weeklyAssignments"] = [];
  if (Array.isArray(obj.weeklyAssignments)) {
    for (const item of obj.weeklyAssignments.slice(0, 104)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const w = item as Record<string, unknown>;
      if (typeof w.weekStartDate !== "string" || !isValidIsoDate(w.weekStartDate)) {
        continue;
      }
      const householdLabelRaw = asNullableTrimmedString(w.householdLabel);
      if (!householdLabelRaw) continue;
      weeklyAssignments.push({
        weekStartDate: w.weekStartDate,
        householdLabel: householdLabelRaw.replace(/\s+/g, " ").slice(0, 80),
        note: asNullableTrimmedString(w.note),
      });
    }
  }

  const seenHouseholds = new Set<string>();
  const households: string[] = [];
  const pushHousehold = (label: unknown) => {
    if (households.length >= 100) return;
    const cleaned = asNullableTrimmedString(label)?.replace(/\s+/g, " ").slice(0, 80);
    if (!cleaned) return;
    const key = normalizeLabelKey(cleaned);
    if (!key || seenHouseholds.has(key)) return;
    seenHouseholds.add(key);
    households.push(cleaned);
  };

  if (Array.isArray(obj.households)) {
    for (const h of obj.households) pushHousehold(h);
  }
  for (const w of weeklyAssignments) pushHousehold(w.householdLabel);
  for (const s of explicitShifts) pushHousehold(s.householdLabel);

  if (households.length === 0) {
    throw new Error("ExistingCalendar.households must contain at least one household");
  }
  if (
    explicitShifts.length === 0 &&
    weeklyAssignments.length === 0 &&
    rules.length === 0
  ) {
    throw new Error(
      "ExistingCalendar must contain explicitShifts, weeklyAssignments, or rules"
    );
  }

  return {
    municipality,
    households,
    rules,
    holidays,
    explicitShifts,
    weeklyAssignments,
  };
}

function validateMedia(raw: unknown): MediaAttachment | undefined {
  if (raw === undefined || raw === null) return undefined;
  const obj = asRecord(raw, "media");
  if (obj.kind !== "image" && obj.kind !== "document" && obj.kind !== "audio") {
    throw new Error("media.kind must be image, document, or audio");
  }
  if (typeof obj.mimeType !== "string" || obj.mimeType.length < 3) {
    throw new Error("media.mimeType is required");
  }
  if (typeof obj.dataBase64 !== "string" || !obj.dataBase64) {
    throw new Error("media.dataBase64 is required");
  }
  return {
    kind: obj.kind,
    mimeType: obj.mimeType,
    dataBase64: obj.dataBase64,
    filename: typeof obj.filename === "string" ? obj.filename : undefined,
  };
}

export function validateBridgeEvent(raw: unknown): ChannelWebhookEvent {
  const obj = asRecord(raw, "BridgeEvent");
  if (obj.type === "group_joined") {
    if (
      typeof obj.channel !== "string" ||
      !obj.channel ||
      typeof obj.eventId !== "string" ||
      !obj.eventId ||
      typeof obj.chatId !== "string" ||
      !obj.chatId ||
      typeof obj.chatName !== "string" ||
      !obj.chatName ||
      !Array.isArray(obj.participants)
    ) {
      throw new Error("Invalid group_joined event payload");
    }
    const participants = obj.participants.map((p, idx) => {
      const rec = asRecord(p, `participants[${idx}]`);
      if (typeof rec.externalUserId !== "string" || typeof rec.displayName !== "string") {
        throw new Error(`Invalid participant at index ${idx}`);
      }
      return {
        externalUserId: rec.externalUserId,
        displayName: rec.displayName,
        phoneOrHandle: typeof rec.phoneOrHandle === "string" ? rec.phoneOrHandle : undefined,
        isBot: typeof rec.isBot === "boolean" ? rec.isBot : undefined,
      };
    });
    return {
      type: "group_joined",
      channel: obj.channel,
      eventId: obj.eventId,
      chatId: obj.chatId,
      chatName: obj.chatName,
      botName: asCappedNullableString(obj.botName, 80) ?? undefined,
      participants,
      timestampIso:
        typeof obj.timestampIso === "string" ? obj.timestampIso : new Date().toISOString(),
    };
  }

  if (obj.type === "message") {
    if (
      typeof obj.channel !== "string" ||
      !obj.channel ||
      typeof obj.eventId !== "string" ||
      !obj.eventId ||
      typeof obj.chatId !== "string" ||
      !obj.chatId ||
      typeof obj.isGroup !== "boolean" ||
      typeof obj.senderId !== "string" ||
      !obj.senderId ||
      typeof obj.senderName !== "string" ||
      !obj.senderName
    ) {
      throw new Error("Invalid message event payload");
    }
    return {
      type: "message",
      channel: obj.channel,
      eventId: obj.eventId,
      chatId: obj.chatId,
      chatName: typeof obj.chatName === "string" ? obj.chatName : undefined,
      botName: asCappedNullableString(obj.botName, 80) ?? undefined,
      isGroup: obj.isGroup,
      senderId: obj.senderId,
      senderName: obj.senderName,
      senderHandle: typeof obj.senderHandle === "string" ? obj.senderHandle : undefined,
      text: typeof obj.text === "string" ? obj.text : "",
      isMentioningBot: Boolean(obj.isMentioningBot),
      isReplyToBot: Boolean(obj.isReplyToBot),
      replyToText: asNullableTrimmedString(obj.replyToText) ?? undefined,
      mentionedUserIds: Array.isArray(obj.mentionedUserIds)
        ? obj.mentionedUserIds.filter((x): x is string => typeof x === "string")
        : undefined,
      media: validateMedia(obj.media),
      timestampIso:
        typeof obj.timestampIso === "string" ? obj.timestampIso : new Date().toISOString(),
    };
  }

  if (obj.type === "bridge_disconnected") {
    if (
      typeof obj.channel !== "string" ||
      !obj.channel ||
      typeof obj.eventId !== "string" ||
      !obj.eventId
    ) {
      throw new Error("Invalid bridge_disconnected event payload");
    }
    return {
      type: "bridge_disconnected",
      channel: obj.channel,
      eventId: obj.eventId,
      reason: asNullableTrimmedString(obj.reason) ?? undefined,
      timestampIso:
        typeof obj.timestampIso === "string" ? obj.timestampIso : new Date().toISOString(),
    };
  }

  throw new Error("Unsupported BridgeEvent type");
}

// --- ADMIN STAGING COMMAND ROUTER VALIDATION ---

export type AdminStagingCommandName =
  | "list_members"
  | "show_shifts"
  | "show_status"
  | "show_links"
  | "create_household"
  | "link_member"
  | "exempt_member"
  | "unlink_member"
  | "remove_member"
  | "set_municipality"
  | "mute_group"
  | "unmute_group"
  | "send_group_welcome"
  | "unknown";

export interface ParsedAdminStagingCommand {
  command: AdminStagingCommandName;
  memberSelector?: string | null;
  householdSelector?: string | null;
  householdLabel?: string | null;
  participates?: boolean | null;
  displayNameHint?: string | null;
  municipality?: string | null;
  shiftScope?: "today" | "upcoming" | null;
  customNote?: string | null;
}

export interface ParsedAdminStagingPlan {
  understood: boolean;
  commands: ParsedAdminStagingCommand[];
  clarificationQuestion: string | null;
}

const VALID_ADMIN_STAGING_COMMANDS = new Set<AdminStagingCommandName>([
  "list_members",
  "show_shifts",
  "show_status",
  "show_links",
  "create_household",
  "link_member",
  "exempt_member",
  "unlink_member",
  "remove_member",
  "set_municipality",
  "mute_group",
  "unmute_group",
  "send_group_welcome",
  "unknown",
]);

function asCappedNullableString(value: unknown, maxLen: number): string | null {
  const s = asNullableTrimmedString(value);
  if (!s) return null;
  return s.slice(0, maxLen);
}

export function validateAdminStagingPlan(raw: unknown): ParsedAdminStagingPlan {
  const obj = asRecord(raw, "AdminStagingPlan");
  const clarificationQuestion = asCappedNullableString(obj.clarificationQuestion, 280);
  const rawCommands = Array.isArray(obj.commands) ? obj.commands.slice(0, 15) : [];

  const commands: ParsedAdminStagingCommand[] = [];
  for (const item of rawCommands) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawCmd =
      typeof rec.command === "string" ? rec.command.trim().toLowerCase() : "";
    if (!VALID_ADMIN_STAGING_COMMANDS.has(rawCmd as AdminStagingCommandName)) {
      continue;
    }
    const command = rawCmd as AdminStagingCommandName;
    if (command === "unknown") continue;

    const shiftScopeRaw =
      typeof rec.shiftScope === "string" ? rec.shiftScope.trim().toLowerCase() : "";
    const shiftScope: "today" | "upcoming" | null =
      shiftScopeRaw === "today" || shiftScopeRaw === "upcoming"
        ? shiftScopeRaw
        : null;

    commands.push({
      command,
      memberSelector: asCappedNullableString(rec.memberSelector, 120),
      householdSelector: asCappedNullableString(rec.householdSelector, 120),
      householdLabel: asCappedNullableString(rec.householdLabel, 120),
      participates: typeof rec.participates === "boolean" ? rec.participates : null,
      displayNameHint: asCappedNullableString(rec.displayNameHint, 120),
      municipality: asCappedNullableString(rec.municipality, 120),
      shiftScope,
      customNote: asCappedNullableString(rec.customNote, 400),
    });
  }

  if (commands.length === 0) {
    return {
      understood: false,
      commands: [{ command: "unknown" }],
      clarificationQuestion,
    };
  }

  const understood =
    typeof obj.understood === "boolean" ? obj.understood : commands.length > 0;
  if (!understood) {
    return {
      understood: false,
      commands: [{ command: "unknown" }],
      clarificationQuestion,
    };
  }

  return {
    understood: true,
    commands,
    clarificationQuestion,
  };
}
