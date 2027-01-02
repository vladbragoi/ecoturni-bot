/**
 * Main Bot Orchestrator — Channel-agnostic event handling, strict AI activation gating,
 * and Cron scheduled jobs (daily reminders, staggered census DMs, auto-cycle extension).
 */

import {
  ITALIAN_WEEKDAYS,
  addDays,
  expandWeeklyAssignmentsToShifts,
  formatIsoDate,
  formatItalianDate,
  generateDeterministicShifts,
  getIsoWeekday,
  getLocalDateTime,
  getMondayOfWeek,
  getNextMonday,
  parseIsoDate,
} from "../calendar/engine.js";
import {
  extractStreetSearchTerms,
  municipalitiesMatch,
  type CondoRepository,
} from "../db/repository.js";
import type {
  AdminStagingCommandContext,
  LLMClient,
  ParsedAdminStagingCommand,
  UserIntentContext,
} from "../llm/router.js";
import {
  DEFAULT_BOT_NAME,
  sanitizeBotDisplayName,
  type ChannelAdapter,
  type ChannelWebhookEvent,
  type IncomingMessageEvent,
  type MediaAttachment,
} from "../types/channel.js";
import type {
  CondoGroup,
  ExtractedExistingCalendar,
  GroupMember,
  Household,
  ImportCalendarMemberLink,
  PendingAction,
  ResolvedAdminStagingOp,
  Shift,
  StagingPendingMeta,
} from "../types/domain.js";
import {
  DM_CONDO_SHIFT_BLOCK_RE,
  DM_ELLIPTICAL_EXCLUDE_RE,
  DM_ELLIPTICAL_WASTE_RE,
  DM_GREETING_ONLY_RE,
  DM_BOT_MESSAGE_META_RE,
  DM_GROUP_QUERY_RE,
  DM_META_OR_ACK_RE,
  DM_PUBLIC_COLLECTION_RE,
  FALLBACK_CANCEL_RE,
  FALLBACK_CONFIRM_RE,
  IMPORT_CALENDAR_RE,
  MULTI_MUNICIPALITY_DM_REG_REPLY,
  PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY,
  REGULATION_KEYWORD_RE,
  UNMENTIONED_CONFIRM_CANCEL_RE,
  WASTE_QUESTION_RE,
  isFuzzyCancelReply,
  isFuzzyConfirmReply,
  isNearConfirmOrCancelTypo,
} from "./intentPatterns.js";
import {
  describePendingAction,
  getPendingActionRemainingMs,
  isAuthorizedToResolvePendingAction,
  isPendingActionExpired,
  parsePendingAction,
} from "./pendingActions.js";
import { CensusService } from "./census.js";
import { OnboardingService } from "./onboarding.js";
import { SwapService, formatInGroupMention } from "./swaps.js";
import { AdminAuthService } from "./adminAuth.js";
import {
  AnalyticsService,
  sanitizeErrorCode,
  type AnalyticsMetadata,
} from "./analytics.js";
import type { HttpBridgeAdapter } from "../adapters/bridge.js";
import { YearRecapService } from "./yearRecap.js";
import { buildSignedCalendarUrls } from "../web/calendarAuth.js";

function extractYearFromText(text: string): number | null {
  const m = text.match(/\b(20[2-9]\d)\b/);
  return m ? Number(m[1]) : null;
}

const WA_INVITE_LINK_RE =
  /https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]{16,40})(?:\?[^\s]*)?/i;
const TG_INVITE_LINK_RE =
  /https?:\/\/(?:t\.me|telegram\.me)\/(?:\+[A-Za-z0-9_-]{8,}|joinchat\/[A-Za-z0-9_-]{8,})/i;
const ADMIN_SILENT_CMD_RE = /^\/(?:silenzioso|staging|setup_silenzioso)(?:@\w+)?(?:\s|$)/i;
const ADMIN_UNMUTE_CMD_RE = /^\/(?:attiva|unmute)(?:@\w+)?(?:\s|$)/i;
const ADMIN_MUTE_CMD_RE = /^\/(?:muta|silenzia)(?:@\w+)?(?:\s|$)/i;
const ADMIN_SILENT_TTL_MS = 60 * 60_000;
const ADMIN_SILENT_SESSION_TTL_MS = 24 * 60 * 60_000;
const ADMIN_FIRST_PERSON_SELF_RE =
  /\b(?:mi[oa]|mie[i]?|nostr[oaie]|(?:con|da|insieme\s+a|a)\s+me|con\s+noi|sono\s+io|io\s+sono)\b/i;
const STAGING_PENDING_WARNING_WINDOW_MS = 16 * 60_000;
const STAGING_ARMED_WARNING_WINDOW_MS = 16 * 60_000;
const STAGING_SESSION_WARNING_WINDOW_MS = 60 * 60_000;
const STAGING_EXPIRY_NOTIFY_GRACE_MS = 60 * 60_000;

function resolveAdminDmChannel(stagingChannel: string, adminUserId: string): string {
  if (stagingChannel === "telegram" && adminUserId.includes("@")) {
    return "whatsapp";
  }
  if (stagingChannel === "whatsapp" && /^\d+$/.test(adminUserId)) {
    return "telegram";
  }
  return stagingChannel;
}
const ADMIN_SILENT_HOWTO_RE =
  /(?:(?:aggiung\w*|inseri\w*|metter\w*|configur\w*)[\s\S]{0,30}\bgrupp\w*[\s\S]{0,30}\b(?:silenzios\w*|mut[oa]|senza\s+disturb\w*)|\b(?:modalit[àa]\s+silenzios\w*|grupp\w*\s+silenzios\w*|aggiung\w*\s+silenzios\w*))/i;
const DM_STAGING_QUERY_RE =
  /\b(?:prossim[oi]\s+turn[oi]|turn[oi]\s+(?:del|di|attuale|attuali)|a\s+chi\s+tocca|chi\s+(?:è|e)\s+di\s+turno|oggi|calendario\s+attuale|mostrami\s+il\s+calendario|stato\s+del\s+gruppo)\b/i;
const DM_STAGING_MEMBERS_QUERY_RE =
  /\b(?:(?:elenc\w*|mostr\w*|lista|ved\w*|qual[ie]|chi\s+(?:sono|manca|non\s+[èe]\s+associat\w*|non\s+[èe]\s+collegat\w*|[èe]\s+esentat\w*))[\s\S]{0,30}\b(?:membr\w*|nucle[oi]|contatt\w*|esentat\w*)|membr\w*\s+(?:mancant\w*|non\s+associat\w*|non\s+collegat\w*|del\s+gruppo|esentat\w*)|nucle[oi]\s+(?:scopert\w*|senza\s+contatt\w*|non\s+collegat\w*|mancant\w*)|chi\s+manca(?:\s+(?:nel|dal|al)\s+calendario)?\b)\b/i;
const DM_STAGING_LINK_QUERY_RE =
  /\b(?:link\s+(?:del\s+)?calendario|link\s+(?:web|ics|\.ics)|url\s+(?:del\s+)?calendario)\b/i;

export interface OrchestratorConfig {
  defaultTimezone: string;
  defaultReminderTime: string;
  publicBaseUrl: string;
  censusDmsPerTick: number;
  calendarSigningSecret?: string;
  yearEndRecapTime?: string;
  yearEndRecapsPerTick?: number;
}

function truncatePreview(text: string, maxLen = 220): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

const RULE_FREQ_LABELS: Record<string, string> = {
  weekly: "ogni settimana",
  biweekly_even: "settimane pari",
  biweekly_odd: "settimane dispari",
};

function formatCollectionRuleCompact(rule: {
  weekday: number;
  binName: string;
  frequency: string;
}): string {
  const day = ITALIAN_WEEKDAYS[rule.weekday] ?? `Giorno ${rule.weekday}`;
  const freq = RULE_FREQ_LABELS[rule.frequency] ?? rule.frequency;
  return `${day}: ${rule.binName} (${freq})`;
}

function normalizeHouseholdName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatItalianDateWithWeekday(isoDate: string): string {
  const wd = ITALIAN_WEEKDAYS[getIsoWeekday(parseIsoDate(isoDate))] ?? "";
  return `${wd} ${formatItalianDate(isoDate)}`.trim();
}

function normalizeBinToken(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function matchesBinFilter(binName: string, filter: string): boolean {
  const hay = normalizeBinToken(binName);
  const needle = normalizeBinToken(filter);
  if (!needle) return true;
  if (hay.includes(needle) || needle.includes(hay)) return true;

  const synonymGroups = [
    ["umido", "organico", "biodegrad"],
    ["secco", "indifferenziat", "residuo", "rsu"],
    ["plastica", "multi", "metall", "lattin", "imballagg"],
    ["carta", "cartone", "tetrapak", "brick"],
    ["vetro", "campana"],
    ["verde", "sfalci", "potatur", "giardin"],
  ];

  for (const group of synonymGroups) {
    if (group.some((k) => needle.includes(k)) && group.some((k) => hay.includes(k))) {
      return true;
    }
  }
  return false;
}

function combineWithReplyContext(text: string, replyToText?: string): string {
  const trimmed = text.trim();
  const reply = replyToText?.trim() ?? "";
  if (reply && trimmed) {
    return `${trimmed}\n(Riferito a: "${reply}")`;
  }
  return trimmed || reply;
}

interface DmWasteContext {
  municipality: string | null;
  wasteRulesText: string | null;
  wasteRulesSummary: string | null;
  multiMunicipality: boolean;
}

const PHONE_CANDIDATE_RE = /(?:\+|00)?\d[\d\s\-().]{7,18}\d/g;
const HANDLE_CANDIDATE_RE = /(?:^|\s)@([a-zA-Z0-9_]{3,32})\b/g;
const DATE_LIKE_RE = /^\d{1,2}[\/.-]\d{1,2}(?:[\/.-]\d{2,4})?$/;
const MEMBER_LINE_HEADER_RE =
  /\b(?:condomino|condomini|nome|nominativo|telefono|cellulare|tel|cel|numero|contatto|whatsapp|telegram)\b/gi;

function normalizePhoneDigits(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return digits.startsWith("00") && digits.length >= 12 ? digits.slice(2) : digits;
}

export function extractHouseholdMemberLinksFromText(params: {
  text: string;
  households: string[];
  members: GroupMember[];
}): { links: ImportCalendarMemberLink[]; unmatchedPhones: number } {
  const links: ImportCalendarMemberLink[] = [];
  if (params.households.length === 0 || params.members.length === 0) {
    return { links, unmatchedPhones: 0 };
  }

  const memberByPhone = new Map<string, GroupMember>();
  const ambiguousKeys = new Set<string>();
  const indexPhoneKey = (key: string, member: GroupMember, strict = false) => {
    if (key.length < 8) return;
    if (strict) {
      memberByPhone.set(key, member);
      return;
    }
    if (ambiguousKeys.has(key)) return;
    const existing = memberByPhone.get(key);
    if (existing && existing.id !== member.id) {
      memberByPhone.delete(key);
      ambiguousKeys.add(key);
      return;
    }
    memberByPhone.set(key, member);
  };

  const memberByHandle = new Map<string, GroupMember>();
  for (const m of params.members) {
    const rawCandidates = [m.phoneOrHandle ?? "", (m.externalUserId.split("@")[0] ?? "")];
    for (const raw of rawCandidates) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const digits = normalizePhoneDigits(trimmed);
      if (digits.length >= 8 && /^\+?[\d\s\-().]+$/.test(trimmed)) {
        indexPhoneKey(digits, m, true);
        if (digits.startsWith("39") && digits.length >= 11) {
          indexPhoneKey(digits.slice(2), m, false);
        }
        if (digits.length > 10) {
          indexPhoneKey(digits.slice(-10), m, false);
        }
      }
    }
    if (m.phoneOrHandle) {
      const handle = m.phoneOrHandle.trim().replace(/^@+/, "").toLowerCase();
      if (handle && !/^\+?[\d\s\-().]+$/.test(handle)) {
        memberByHandle.set(handle, m);
      }
    }
  }

  const lookupMemberByPhone = (rawDigits: string): GroupMember | undefined => {
    const direct = memberByPhone.get(rawDigits);
    if (direct) return direct;
    if (rawDigits.length >= 9 && rawDigits.length <= 10) {
      const withIt = memberByPhone.get(`39${rawDigits}`);
      if (withIt) return withIt;
    }
    if (rawDigits.length > 10) {
      return memberByPhone.get(rawDigits.slice(-10));
    }
    return undefined;
  };

  const householdEntries = params.households.map((label) => {
    const norm = normalizeHouseholdName(label);
    const tokens = new Set(norm.split(" ").filter((t) => t.length >= 2));
    return { label, norm, tokens };
  });

  const matchLineToHousehold = (rawLabel: string): string | null => {
    const cleaned = rawLabel
      .replace(MEMBER_LINE_HEADER_RE, " ")
      .replace(/[:\-|,;()[\]{}•*]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const norm = normalizeHouseholdName(cleaned);
    if (norm.length < 2) return null;

    // 1. Exact normalized match
    const exact = householdEntries.find((h) => h.norm === norm);
    if (exact) return exact.label;

    // 2. Unique substring containment (either direction)
    const contained = householdEntries.filter(
      (h) => h.norm.includes(norm) || norm.includes(h.norm)
    );
    if (contained.length === 1) return contained[0]!.label;

    // 3. Unique best token-overlap match (distinctive tokens len >= 3)
    const lineTokens = Array.from(new Set(norm.split(" ").filter((t) => t.length >= 3)));
    if (lineTokens.length === 0) return null;
    const lineTokenSet = new Set(lineTokens);

    let bestLabel: string | null = null;
    let bestScore = 0;
    let tied = false;
    for (const h of householdEntries) {
      const hhDistinctive = Array.from(h.tokens).filter((t) => t.length >= 3);
      if (hhDistinctive.length === 0) continue;
      const overlap = hhDistinctive.filter((t) => lineTokenSet.has(t)).length;
      if (overlap === 0) continue;
      const denom = Math.max(hhDistinctive.length, lineTokens.length);
      const ratio = overlap / denom;
      if (ratio > bestScore + 1e-6) {
        bestScore = ratio;
        bestLabel = h.label;
        tied = false;
      } else if (Math.abs(ratio - bestScore) <= 1e-6) {
        tied = true;
      }
    }
    return bestLabel && !tied ? bestLabel : null;
  };

  const assignedMemberIds = new Set<string>();
  const countByHouseholdNorm = new Map<string, number>();
  let unmatchedPhones = 0;

  const addLink = (householdLabel: string, member: GroupMember) => {
    if (assignedMemberIds.has(member.id)) return;
    assignedMemberIds.add(member.id);
    const norm = normalizeHouseholdName(householdLabel);
    const prevCount = countByHouseholdNorm.get(norm) ?? 0;
    countByHouseholdNorm.set(norm, prevCount + 1);
    links.push({
      householdLabel,
      memberId: member.id,
      displayName: member.displayName,
      isPrimaryContact: prevCount === 0,
    });
  };

  for (const rawLine of params.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const phones: string[] = [];
    const phoneMatches = line.match(PHONE_CANDIDATE_RE) ?? [];
    let strippedLine = line;
    for (const pm of phoneMatches) {
      const trimmedPm = pm.trim();
      if (DATE_LIKE_RE.test(trimmedPm)) continue;
      const digits = normalizePhoneDigits(trimmedPm);
      if (digits.length < 8 || digits.length > 15) continue;
      phones.push(digits);
      strippedLine = strippedLine.replace(pm, " ");
    }

    const handles: string[] = [];
    let hm: RegExpExecArray | null;
    HANDLE_CANDIDATE_RE.lastIndex = 0;
    while ((hm = HANDLE_CANDIDATE_RE.exec(strippedLine)) !== null) {
      const handle = (hm[1] ?? "").toLowerCase();
      if (handle) handles.push(handle);
    }
    strippedLine = strippedLine.replace(HANDLE_CANDIDATE_RE, " ");

    if (phones.length === 0 && handles.length === 0) continue;

    const matchedHousehold = matchLineToHousehold(strippedLine);
    if (!matchedHousehold) continue;

    for (const digits of phones) {
      const member = lookupMemberByPhone(digits);
      if (member) {
        addLink(matchedHousehold, member);
      } else {
        unmatchedPhones++;
      }
    }
    for (const handle of handles) {
      const member = memberByHandle.get(handle);
      if (member) {
        addLink(matchedHousehold, member);
      }
    }
  }

  // Fallback pass: exact non-numeric display name match for households still unlinked
  for (const h of householdEntries) {
    if ((countByHouseholdNorm.get(h.norm) ?? 0) > 0) continue;
    const candidates = params.members.filter((m) => {
      if (assignedMemberIds.has(m.id)) return false;
      const d = m.displayName.trim();
      if (!d || /^\+?[\d\s\-().]+$/.test(d)) return false;
      return normalizeHouseholdName(d) === h.norm;
    });
    if (candidates.length === 1) {
      addLink(h.label, candidates[0]!);
    }
  }

  return { links, unmatchedPhones };
}

export class BotOrchestrator {
  readonly census: CensusService;
  readonly onboarding: OnboardingService;
  readonly swaps: SwapService;
  readonly yearRecap: YearRecapService;
  private readonly botNameCache = new Map<string, { name: string; fetchedAtMs: number }>();
  private static readonly BOT_NAME_CACHE_TTL_MS = 15 * 60 * 1000;

  constructor(
    private readonly repo: CondoRepository,
    private readonly llm: LLMClient,
    private readonly cfg: OrchestratorConfig,
    private readonly analytics?: AnalyticsService,
    private readonly adminAuth?: AdminAuthService,
    private readonly whatsappBridge?: HttpBridgeAdapter | null
  ) {
    this.census = new CensusService(repo, llm);
    this.onboarding = new OnboardingService(repo, llm);
    this.swaps = new SwapService(repo);
    this.yearRecap = new YearRecapService(repo, analytics);
  }

  private async syncBotNameFromEvent(channel: string, rawBotName?: string): Promise<void> {
    if (!rawBotName?.trim()) return;
    const cleaned = sanitizeBotDisplayName(rawBotName);
    const cached = this.botNameCache.get(channel);
    if (cached && cached.name === cleaned && Date.now() - cached.fetchedAtMs < BotOrchestrator.BOT_NAME_CACHE_TTL_MS) {
      return;
    }
    this.botNameCache.set(channel, { name: cleaned, fetchedAtMs: Date.now() });
    await this.repo.upsertBotProfileName(channel, cleaned).catch(() => {});
  }

  private async resolveBotName(
    channel: string,
    adapter?: ChannelAdapter | null
  ): Promise<string> {
    const nowMs = Date.now();
    const cached = this.botNameCache.get(channel);
    if (cached && nowMs - cached.fetchedAtMs < BotOrchestrator.BOT_NAME_CACHE_TTL_MS) {
      return cached.name;
    }
    const stored = await this.repo.getBotProfileName(channel).catch(() => null);
    if (stored) {
      const cleaned = sanitizeBotDisplayName(stored);
      this.botNameCache.set(channel, { name: cleaned, fetchedAtMs: nowMs });
      return cleaned;
    }
    if (adapter?.getBotDisplayName) {
      const fetched = await adapter.getBotDisplayName().catch(() => null);
      if (fetched?.trim()) {
        const cleaned = sanitizeBotDisplayName(fetched);
        await this.repo.upsertBotProfileName(channel, cleaned).catch(() => {});
        this.botNameCache.set(channel, { name: cleaned, fetchedAtMs: nowMs });
        return cleaned;
      }
    }
    this.botNameCache.set(channel, { name: DEFAULT_BOT_NAME, fetchedAtMs: nowMs });
    return DEFAULT_BOT_NAME;
  }

  private async handlePersonalYearRecap(params: {
    channel: string;
    externalUserId: string;
    requestedYear?: number | null;
    now: Date;
    timezone: string;
    groupId?: string;
    adapter?: ChannelAdapter | null;
  }): Promise<string> {
    const { isoDate: localIso } = getLocalDateTime(params.now, params.timezone);
    const currentYear = Number(localIso.slice(0, 4));
    const year =
      params.requestedYear &&
      params.requestedYear >= 2020 &&
      params.requestedYear <= currentYear + 1
        ? params.requestedYear
        : currentYear;
    const botName = await this.resolveBotName(params.channel, params.adapter);
    const { message } = await this.yearRecap.buildUserRecap({
      channel: params.channel,
      externalUserId: params.externalUserId,
      year,
      cutoffDateIso: localIso,
      groupId: params.groupId,
      isAutomaticYearEnd: false,
      botName,
    });
    return message;
  }

  private async getCalendarUrls(
    group: Pick<CondoGroup, "id" | "publicToken">,
    now: Date = new Date()
  ): Promise<{ webUrl: string; icsUrl: string; expiresAtIso: string | null }> {
    return buildSignedCalendarUrls({
      baseUrl: this.cfg.publicBaseUrl,
      group,
      signingSecret: this.cfg.calendarSigningSecret,
      nowMs: now.getTime(),
    });
  }

  private async resolveGroupWasteContext(group: CondoGroup): Promise<{
    municipality: string | null;
    wasteRulesText: string | null;
    wasteRulesSummary: string | null;
  }> {
    if (group.wasteRulesText) {
      return {
        municipality: group.municipality,
        wasteRulesText: group.wasteRulesText,
        wasteRulesSummary: group.wasteRulesSummary,
      };
    }
    if (group.municipality) {
      const shared = await this.repo.findMunicipalRegulation(group.municipality);
      if (shared) {
        return {
          municipality: group.municipality,
          wasteRulesText: shared.wasteRulesText,
          wasteRulesSummary: shared.wasteRulesSummary,
        };
      }
    }
    return {
      municipality: group.municipality,
      wasteRulesText: null,
      wasteRulesSummary: null,
    };
  }

  private async resolveStreetMatchesText(
    municipality: string | null,
    queryText: string
  ): Promise<string | null> {
    if (!municipality || !queryText.trim()) return null;
    const matches = await this.repo.findMunicipalStreetSchedules(
      municipality,
      queryText
    );
    if (matches.length === 0) return null;
    return matches
      .map(
        (m) =>
          `- ${m.streetName}${m.notes ? ` (${m.notes})` : ""} — ${m.district} / ${m.zoneName}: ${m.scheduleSummary}${m.sourceUrl ? ` [Fonte: ${m.sourceUrl}]` : ""}`
      )
      .join("\n");
  }

  private async deliverReply(params: {
    adapter: ChannelAdapter;
    chatId: string;
    senderId: string;
    isDm: boolean;
    replyToEventId?: string;
    text: string;
    progressMessageId?: string | null;
  }): Promise<void> {
    if (params.progressMessageId && params.adapter.editMessage) {
      const edited = await params.adapter
        .editMessage(params.chatId, params.progressMessageId, params.text)
        .catch(() => false);
      if (edited) return;
    }
    if (params.isDm) {
      await params.adapter.sendDirectMessage(params.senderId, params.text);
      return;
    }
    await params.adapter.sendMessage({
      chatId: params.chatId,
      text: params.text,
      replyToEventId: params.replyToEventId,
    });
  }

  private getProgressAckText(
    event: IncomingMessageEvent,
    isDm: boolean
  ): string | null {
    if (!this.llm.isConfigured || !event.media) return null;
    if (event.media.kind === "document") {
      if (isDm) return null;
      const combined = [event.text, event.replyToText].filter(Boolean).join(" ");
      if (/^\/regolamento\b/i.test(combined) || REGULATION_KEYWORD_RE.test(combined)) {
        return "⏳ Ricevuto! Sto leggendo il regolamento comunale dal PDF, ti rispondo entro ~10–20 secondi...";
      }
      if (
        /^\/importa(?:_calendario)?\b/i.test(combined) ||
        IMPORT_CALENDAR_RE.test(combined)
      ) {
        return "⏳ Ricevuto! Sto importando il calendario condominiale dal PDF, ti rispondo entro ~10–20 secondi...";
      }
      return "⏳ Ricevuto! Sto estraendo il calendario comunale dal PDF, ti rispondo entro ~10–20 secondi...";
    }
    if (event.media.kind === "image") {
      const trimmed = event.text.trim();
      if (
        isDm &&
        (IMPORT_CALENDAR_RE.test(trimmed) || REGULATION_KEYWORD_RE.test(trimmed))
      ) {
        return null;
      }
      return "⏳ Ricevuto! Sto analizzando la foto, ti rispondo entro ~5–10 secondi...";
    }
    return null;
  }

  private async resolveDmWasteContext(
    memberships: Array<{ member: GroupMember; group: CondoGroup }>,
    personalMunicipality?: string | null
  ): Promise<DmWasteContext> {
    const cleanPersonal = personalMunicipality?.trim() || null;
    if (cleanPersonal) {
      // 1) Curated public municipal regulations (never leaks other tenants' group data)
      const shared = await this.repo.findMunicipalRegulation(cleanPersonal);
      if (shared) {
        return {
          municipality: shared.municipalityName,
          wasteRulesText: shared.wasteRulesText,
          wasteRulesSummary: shared.wasteRulesSummary,
          multiMunicipality: false,
        };
      }
      // 2) Fallback ONLY to the user's own group memberships matching the chosen municipality
      const ownMatch = memberships.find(
        (m) =>
          m.group.municipality &&
          municipalitiesMatch(cleanPersonal, m.group.municipality) &&
          Boolean(m.group.wasteRulesText)
      );
      if (ownMatch) {
        return {
          municipality: ownMatch.group.municipality ?? cleanPersonal,
          wasteRulesText: ownMatch.group.wasteRulesText,
          wasteRulesSummary: ownMatch.group.wasteRulesSummary,
          multiMunicipality: false,
        };
      }
      return {
        municipality: cleanPersonal,
        wasteRulesText: null,
        wasteRulesSummary: null,
        multiMunicipality: false,
      };
    }

    if (memberships.length === 0) {
      return {
        municipality: null,
        wasteRulesText: null,
        wasteRulesSummary: null,
        multiMunicipality: false,
      };
    }

    const distinctMunicipalities = new Set<string>();
    let firstWithRules: CondoGroup | null = null;
    let firstWithMunicipality: CondoGroup | null = null;

    for (const { group } of memberships) {
      const m = group.municipality?.trim();
      if (m) {
        distinctMunicipalities.add(m.toLowerCase());
        if (!firstWithMunicipality) firstWithMunicipality = group;
      }
      if (group.wasteRulesText && !firstWithRules) {
        firstWithRules = group;
      }
    }

    if (distinctMunicipalities.size > 1) {
      return {
        municipality: null,
        wasteRulesText: null,
        wasteRulesSummary: null,
        multiMunicipality: true,
      };
    }

    const source = firstWithRules ?? firstWithMunicipality ?? memberships[0]?.group ?? null;
    if (source?.municipality && !source.wasteRulesText) {
      const shared = await this.repo.findMunicipalRegulation(source.municipality);
      if (shared) {
        return {
          municipality: source.municipality,
          wasteRulesText: shared.wasteRulesText,
          wasteRulesSummary: shared.wasteRulesSummary,
          multiMunicipality: false,
        };
      }
    }

    return {
      municipality: source?.municipality ?? null,
      wasteRulesText: source?.wasteRulesText ?? null,
      wasteRulesSummary: source?.wasteRulesSummary ?? null,
      multiMunicipality: false,
    };
  }

  private async handlePersonalDmMunicipality(
    event: IncomingMessageEvent,
    rawInput: string
  ): Promise<string> {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      const current = await this.repo.getUserDmMunicipality(
        event.channel,
        event.senderId
      );
      if (current) {
        const reg = await this.repo.findMunicipalRegulation(current);
        const regNote = reg
          ? `\n📚 Regolamento comunale disponibile: *${reg.municipalityName}* (puoi consultarlo con */regolamento* o chiedere orari, isole ecologiche e dove buttare i rifiuti).`
          : `\nℹ️ Non ho ancora un regolamento locale salvato per *${current}*: applicherò le buone pratiche standard italiane.`;
        return (
          `📍 *Comune personale (chat privata):* *${current}*${regNote}\n\n` +
          `Per cambiarlo scrivi */comune <Nome Comune>* (es. */comune Milano*) oppure */comune reset* per rimuoverlo.\n` +
          `_(Impostazione valida solo in chat privata: non modifica alcun gruppo condominiale.)_`
        );
      }
      return (
        `📍 *Comune personale (chat privata):* _non impostato_\n\n` +
        `Per impostarlo scrivi */comune <Nome Comune>* (es. */comune Verona*) oppure in linguaggio naturale _"Imposta il comune a Verona"_.\n` +
        `_(Impostazione valida solo in chat privata: non modifica alcun gruppo condominiale.)_`
      );
    }

    if (/^(?:reset|nessuno|rimuovi|cancella|clear|togli)$/i.test(trimmed)) {
      await this.repo.setUserDmMunicipality(event.channel, event.senderId, null);
      return (
        `✅ *Comune personale rimosso* per la chat privata.\n` +
        `_(Nessun gruppo condominiale è stato modificato.)_`
      );
    }

    const cleaned = trimmed.replace(/\s+/g, " ").slice(0, 80);
    await this.repo.setUserDmMunicipality(event.channel, event.senderId, cleaned);
    const reg = await this.repo.findMunicipalRegulation(cleaned);
    const regNote = reg
      ? `📚 Regolamento comunale disponibile: *${reg.municipalityName}* (puoi consultarlo con */regolamento* o chiedere orari, isole ecologiche e dove buttare i rifiuti).\n`
      : `ℹ️ Non ho ancora un regolamento locale salvato per *${cleaned}*: applicherò le buone pratiche standard italiane.\n`;
    return (
      `✅ *Comune personale impostato per la chat privata:* *${cleaned}*\n\n` +
      `Le tue domande sulla raccolta differenziata in chat privata useranno ora *${cleaned}* come riferimento.\n` +
      regNote +
      `_Non modifica alcun gruppo condominiale; per cambiarlo scrivi_ \`/comune <altro comune>\` _oppure_ \`/comune reset\`.`
    );
  }

  private async recordAnalytics(params: {
    eventType: string;
    channel: string;
    chatScope: string;
    rawUserId?: string | null;
    rawGroupId?: string | null;
    action?: string | null;
    status?: "ok" | "error" | "blocked" | "not_found" | "timeout";
    latencyMs?: number | null;
    errorCode?: string | null;
    metadata?: AnalyticsMetadata | null;
  }): Promise<void> {
    if (!this.analytics) return;
    await this.analytics.record(params);
  }

  async handleEvent(
    event: ChannelWebhookEvent,
    adapter: ChannelAdapter,
    now: Date = new Date()
  ): Promise<void> {
    if (event.type === "chat_migrated") {
      await this.repo.migrateGroupChatId(
        event.channel,
        event.oldChatId,
        event.newChatId
      );
      return;
    }

    if (event.type === "group_joined") {
      await this.syncBotNameFromEvent(event.channel, event.botName);
      const armed = await this.repo.findArmedSilentJoinStaging(
        event.channel,
        event.participants.map((p) => p.externalUserId),
        now.toISOString()
      );
      if (armed) {
        const { group, created } = await this.repo.findOrCreateGroup({
          channel: event.channel,
          externalChatId: event.chatId,
          name: event.chatName,
          timezone: this.cfg.defaultTimezone,
          reminderTime: this.cfg.defaultReminderTime,
          initialOnboardingState: "active",
          remindersMuted: true,
        });
        if (!created && (!group.remindersMuted || group.onboardingState === "census_in_progress")) {
          await this.repo.updateGroupOnboarding(group.id, {
            remindersMuted: true,
            ...(group.onboardingState === "census_in_progress"
              ? { onboardingState: "active" }
              : {}),
          });
        }
        await this.repo.upsertParticipants(group.id, event.participants);
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: armed.adminUserId,
          targetGroupId: group.id,
          armedSilentJoin: false,
          expiresAtIso: new Date(now.getTime() + ADMIN_SILENT_SESSION_TTL_MS).toISOString(),
        });
        await this.recordAnalytics({
          eventType: "group_joined",
          channel: event.channel,
          chatScope: "group",
          rawGroupId: group.id,
          action: "silent_group_joined",
          status: "ok",
        });
        await adapter.sendDirectMessage(
          armed.adminUserId,
          `🔇 *Aggiunto silenziosamente al gruppo "${group.name}"!*\n\n` +
            `• Nessun messaggio di benvenuto inviato nel gruppo\n` +
            `• Nessun censimento avviato\n` +
            `• Promemoria e risposte automatiche *in pausa*\n\n` +
            `📥 *Inviami ora qui in chat privata* la foto, il PDF o il testo del calendario esistente: lo importerò senza disturbare il gruppo.\n\n` +
            `Comandi rapidi:\n` +
            `• */silenzioso comune <Nome>* — imposta il comune\n` +
            `• */silenzioso link* — ottieni link web e .ics\n` +
            `• */attiva* — riattiva risposte e promemoria nel gruppo\n` +
            `• */silenzioso fine* — esci dalla modalità staging (il gruppo resta muto)`
        );
        return;
      }

      const { group, created } = await this.repo.findOrCreateGroup({
        channel: event.channel,
        externalChatId: event.chatId,
        name: event.chatName,
        timezone: this.cfg.defaultTimezone,
        reminderTime: this.cfg.defaultReminderTime,
      });
      if (!created) {
        return;
      }
      await this.recordAnalytics({
        eventType: "group_joined",
        channel: event.channel,
        chatScope: "group",
        rawGroupId: group.id,
        action: "start_census",
        status: "ok",
      });
      const botName = await this.resolveBotName(event.channel, adapter);
      await this.census.startGroupCensus({
        group,
        adapter,
        initialParticipants: event.participants,
        botName,
      });
      return;
    }

    if (event.type === "bridge_disconnected") {
      return;
    }

    await this.syncBotNameFromEvent(event.channel, event.botName);

    if (!event.isGroup) {
      await this.handleDirectMessage(event, adapter, now);
      return;
    }

    await this.handleGroupMessage(event, adapter, now);
  }

  /**
   * Private 1-on-1 DM handler (strictly blocks condominium/group data disclosure or mutations).
   */
  private async handleDirectMessage(
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date
  ): Promise<void> {
    const startedAt = Date.now();
    const trimmedDm = event.text.trim();

    if (/^\/(admin|analytics)(?:@\w+)?(?:\s|$)/i.test(trimmedDm)) {
      if (!this.adminAuth || !this.adminAuth.isConfigured()) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_admin_unconfigured",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso amministrativo non configurato."
        );
        return;
      }

      const authCheck = this.adminAuth.authorize(
        event.channel,
        event.senderId,
        event.senderHandle
      );
      if (!authCheck.authorized) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_admin_unauthorized",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso non autorizzato."
        );
        return;
      }

      const link = await this.adminAuth.issueMagicLink({
        channel: event.channel,
        senderId: event.senderId,
        nowMs: now.getTime(),
      });
      await this.recordAnalytics({
        eventType: "admin_auth",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: "magic_link_issued",
        status: "ok",
        latencyMs: Date.now() - startedAt,
        metadata: { matched_by: authCheck.matchedBy },
      });

      const idTip =
        authCheck.matchedBy === "telegram_username"
          ? `\n\n💡 *Sicurezza extra:* il tuo Telegram User ID immutabile è \`${event.senderId}\`. Per bloccare l'accesso anche in caso di cambio username, puoi impostarlo nel secret \`ADMIN_TELEGRAM_USER_IDS\`.`
          : "";

      await adapter.sendDirectMessage(
        event.senderId,
        `🔐 *Accesso Admin EcoTurni (Magic Link)*\n\n` +
          `Apri questo link *monouso* entro *${link.expiresInMinutes} minuti* per accedere a Analytics e WhatsApp Bridge (sessione sicura valida 8 ore):\n\n` +
          `${link.url}\n\n` +
          `Non condividere questo link con nessuno.` +
          idTip
      );
      return;
    }

    if (/^\/(wa|whatsapp)(?:@\w+)?(?:\s|$)/i.test(trimmedDm)) {
      if (!this.adminAuth || !this.adminAuth.isConfigured()) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_wa_unconfigured",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso amministrativo non configurato."
        );
        return;
      }

      const authCheck = this.adminAuth.authorize(
        event.channel,
        event.senderId,
        event.senderHandle
      );
      if (!authCheck.authorized) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_wa_unauthorized",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso non autorizzato."
        );
        return;
      }

      const link = await this.adminAuth.issueMagicLink({
        channel: event.channel,
        senderId: event.senderId,
        nowMs: now.getTime(),
        redirectPath: "/admin/whatsapp",
      });
      await this.recordAnalytics({
        eventType: "admin_auth",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: "wa_magic_link_issued",
        status: "ok",
        latencyMs: Date.now() - startedAt,
        metadata: { matched_by: authCheck.matchedBy },
      });

      await adapter.sendDirectMessage(
        event.senderId,
        `📱 *Gestione WhatsApp Bridge (Magic Link)*\n\n` +
          `Apri questo link *monouso* entro *${link.expiresInMinutes} minuti* per abbinare WhatsApp (QR Code SVG in memoria o codice a 8 cifre, zero log):\n\n` +
          `${link.url}\n\n` +
          `Non condividere questo link con nessuno.`
      );
      return;
    }

    if (/^\/wa_code(?:@\w+)?(?:\s|$)/i.test(trimmedDm)) {
      if (!this.adminAuth || !this.adminAuth.isConfigured()) {
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso amministrativo non configurato."
        );
        return;
      }

      const authCheck = this.adminAuth.authorize(
        event.channel,
        event.senderId,
        event.senderHandle
      );
      if (!authCheck.authorized) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_wa_code_unauthorized",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso non autorizzato."
        );
        return;
      }

      const rawPhone = trimmedDm.replace(/^\/wa_code(?:@\w+)?\s*/i, "").trim();
      const digits = rawPhone.replace(/\D/g, "");
      if (digits.length < 8 || digits.length > 15) {
        await adapter.sendDirectMessage(
          event.senderId,
          `ℹ️ *Uso:* \`/wa_code +39 3XX XXXXXXX\`\n\nInserisci il numero WhatsApp dedicato al bot con prefisso internazionale per ricevere il codice a 8 cifre (nessun QR nei log).`
        );
        return;
      }

      if (!this.whatsappBridge) {
        await adapter.sendDirectMessage(
          event.senderId,
          "⚠️ Bridge WhatsApp non configurato (verifica `WHATSAPP_BRIDGE_URL` e `BRIDGE_SHARED_SECRET`)."
        );
        return;
      }

      const res = await this.whatsappBridge.requestPairingCode(rawPhone);
      if (!res.ok) {
        await this.recordAnalytics({
          eventType: "admin_auth",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "wa_pair_code_failed",
          status: "error",
          errorCode: res.error.slice(0, 40),
          latencyMs: Date.now() - startedAt,
        });
        if (res.status === 409) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Il bridge ha già un numero WhatsApp collegato. Usa `/wa` se vuoi scollegarlo prima."
          );
          return;
        }
        if (res.status === 400) {
          await adapter.sendDirectMessage(
            event.senderId,
            "⚠️ Numero non valido. Usa il formato internazionale completo, es. `/wa_code +39 3XX XXXXXXX`."
          );
          return;
        }
        await adapter.sendDirectMessage(
          event.senderId,
          "⚠️ Impossibile generare il codice in questo momento. Riprova tra qualche secondo oppure usa `/wa`."
        );
        return;
      }

      await this.recordAnalytics({
        eventType: "admin_auth",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: "wa_pair_code_issued",
        status: "ok",
        latencyMs: Date.now() - startedAt,
      });

      await adapter.sendDirectMessage(
        event.senderId,
        `🔢 *Codice di abbinamento WhatsApp*\n\n` +
          `\`${res.data.pairCode ?? "—"}\`\n\n` +
          `1. Apri WhatsApp sul telefono dedicato al bot.\n` +
          `2. Vai su *Dispositivi collegati → Collega un dispositivo*.\n` +
          `3. Tocca *Collega con il numero di telefono invece* e inserisci il codice sopra.\n\n` +
          `_Il codice resta solo in RAM temporanea (mai nei log) e scade in ~2 minuti._`
      );
      return;
    }

    if (await this.tryHandleAdminSilentStagingDm(event, adapter, now, startedAt)) {
      return;
    }

    const [memberships, personalMunicipality] = await Promise.all([
      this.repo.findMembersByExternalUserAcrossGroups(event.senderId, event.channel),
      this.repo.getUserDmMunicipality(event.channel, event.senderId),
    ]);
    let censusTarget: (typeof memberships)[number] | undefined;
    let group: CondoGroup;
    let dmWasteCtx: DmWasteContext;

    if (memberships.length === 0) {
      if (!event.media && (!trimmedDm || DM_GREETING_ONLY_RE.test(trimmedDm))) {
        await this.recordAnalytics({
          eventType: "message",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "dm_welcome",
          status: "ok",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "👋 Ciao! Per attivare i turni condominiali, aggiungimi al gruppo del tuo condominio e scrivi */inizia* (oppure citami nel gruppo).\n\nQui in chat privata puoi impostare il tuo comune con */comune <Nome>* (es. */comune Verona*) e chiedermi dubbi sulla raccolta differenziata o inviarmi una foto di un rifiuto!"
        );
        return;
      }

      group = {
        id: "",
        channel: event.channel,
        externalChatId: event.chatId,
        name: "",
        publicToken: "",
        municipality: null,
        timezone: this.cfg.defaultTimezone,
        reminderTime: this.cfg.defaultReminderTime,
        onboardingState: "active",
        pendingScheduleJson: null,
        pendingActionJson: null,
        wasteRulesText: null,
        wasteRulesSummary: null,
        lastReminderDate: null,
      };
      dmWasteCtx = await this.resolveDmWasteContext(memberships, personalMunicipality);
    } else {
      // Prioritize membership awaiting census confirmation during an active census onboarding
      censusTarget = memberships.find(
        (m) =>
          m.group.onboardingState === "census_in_progress" &&
          (m.member.censusStatus === "pending" || m.member.censusStatus === "dm_sent")
      );
      const target = censusTarget ?? memberships[0]!;
      group = target.group;
      dmWasteCtx = await this.resolveDmWasteContext(memberships, personalMunicipality);
    }

    if (trimmedDm.startsWith("/")) {
      const cmdToken = trimmedDm.split(/\s+/)[0]?.toLowerCase().split("@")[0] ?? "slash";
      const slashReply = await this.tryExecuteSlashCommand(
        group,
        event,
        adapter,
        now,
        true,
        dmWasteCtx
      );
      const isBlocked = slashReply === PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
      await this.recordAnalytics({
        eventType: isBlocked ? "privacy_blocked" : "command",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: cmdToken.replace(/^\//, "cmd_"),
        status: isBlocked ? "blocked" : "ok",
        latencyMs: Date.now() - startedAt,
      });
      if (slashReply) {
        await adapter.sendDirectMessage(event.senderId, slashReply);
      }
      return;
    }

    if (
      censusTarget &&
      !DM_GROUP_QUERY_RE.test(trimmedDm) &&
      !DM_META_OR_ACK_RE.test(trimmedDm) &&
      !/^(?:come\s+(?:posso|si|funzion)|cosa\s+(?:sai|puoi)|chi\s+sei|aiuto\b)/i.test(
        trimmedDm
      ) &&
      event.media?.kind !== "image" &&
      !WASTE_QUESTION_RE.test(trimmedDm) &&
      !REGULATION_KEYWORD_RE.test(trimmedDm)
    ) {
      const { replyText, censusCompleted } = await this.census.handleCensusReply({
        group: censusTarget.group,
        member: censusTarget.member,
        text: event.text,
        mentionedUserIds: event.mentionedUserIds,
        media: event.media,
      });
      await this.recordAnalytics({
        eventType: "census_reply",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        rawGroupId: censusTarget.group.id,
        action: censusCompleted ? "census_completed" : "census_updated",
        status: "ok",
        latencyMs: Date.now() - startedAt,
      });
      await adapter.sendDirectMessage(event.senderId, replyText);

      if (censusCompleted) {
        const summary = await this.census.getCensusSummary(censusTarget.group.id);
        await adapter.sendMessage({
          chatId: censusTarget.group.externalChatId,
          text:
            `🎉 *Censimento completato per ${censusTarget.group.name}!*\n` +
            `🏠 Nuclei attivi (${summary.activeHouseholds.length}): ${summary.activeHouseholds.map((h) => h.label).join(", ")}\n\n` +
            `📅 Ora invia qui la *foto o il PDF del calendario comunale* (o scrivi giorni e bidoni) citandomi!`,
        });
      }
      return;
    }

    await adapter.sendTyping?.(event.chatId).catch(() => {});
    const progressText = this.getProgressAckText(event, true);
    const progressMessageId =
      progressText && adapter.sendMessageReturningId
        ? await adapter
            .sendMessageReturningId({
              chatId: event.chatId,
              text: progressText,
              replyToEventId: event.eventId,
            })
            .catch(() => null)
        : null;

    let reply: string | null = null;
    try {
      reply = await this.dispatchNaturalLanguage(group, event, adapter, now, true, dmWasteCtx);
    } catch (err) {
      const errorCode = sanitizeErrorCode(err);
      await this.recordAnalytics({
        eventType: "natural_language",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: "dm_nl",
        status: errorCode === "timeout" ? "timeout" : "error",
        latencyMs: Date.now() - startedAt,
        errorCode,
      });
      await this.deliverReply({
        adapter,
        chatId: event.chatId,
        senderId: event.senderId,
        isDm: true,
        replyToEventId: event.eventId,
        text: "⏳ I servizi AI gratuiti sono momentaneamente sovraccarichi. Riprova tra qualche secondo!",
        progressMessageId,
      });
      return;
    }
    const isBlocked = reply === PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
    await this.recordAnalytics({
      eventType: isBlocked ? "privacy_blocked" : "natural_language",
      channel: event.channel,
      chatScope: "dm",
      rawUserId: event.senderId,
      action: isBlocked ? "dm_group_info_blocked" : "dm_nl",
      status: isBlocked ? "blocked" : "ok",
      latencyMs: Date.now() - startedAt,
    });
    if (reply) {
      await this.deliverReply({
        adapter,
        chatId: event.chatId,
        senderId: event.senderId,
        isDm: true,
        replyToEventId: event.eventId,
        text: reply,
        progressMessageId,
      });
    }
  }

  /**
   * Group message handler with strict activation gating:
   * NEVER processes normal group chatter unless explicitly addressed via @mention, reply, or `/command`
   * (or when uploading the requested calendar PDF / confirming it during onboarding).
   */
  private async handleGroupMessage(
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date
  ): Promise<void> {
    const trimmed = event.text.trim();
    const isCommand = trimmed.startsWith("/");

    const existing = await this.repo.getGroupByExternalChat(
      event.channel,
      event.chatId
    );
    if (existing?.remindersMuted) {
      const isUnmuteCmd = ADMIN_UNMUTE_CMD_RE.test(trimmed);
      const isAdmin = Boolean(
        isUnmuteCmd &&
          this.adminAuth?.isConfigured() &&
          this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle).authorized
      );
      if (isAdmin) {
        await this.repo.updateGroupOnboarding(existing.id, {
          remindersMuted: false,
        });
        await this.recordAnalytics({
          eventType: "command",
          channel: event.channel,
          chatScope: "group",
          rawUserId: event.senderId,
          rawGroupId: existing.id,
          action: "group_unmuted",
          status: "ok",
        });
        const botName = await this.resolveBotName(event.channel, adapter);
        await adapter.sendMessage({
          chatId: existing.externalChatId,
          text:
            `✅ *${botName} attivato per questo gruppo!*\n\n` +
            `Da ora rispondo quando vengo citato e invierò i promemoria giornalieri alle *${existing.reminderTime}*.`,
          replyToEventId: event.eventId,
        });
      }
      return;
    }

    if (!isCommand && !event.isMentioningBot && !event.isReplyToBot) {
      const isExpectedScheduleUpload =
        existing?.onboardingState === "awaiting_schedule" &&
        (event.media?.kind === "document" ||
          (event.media?.kind === "image" &&
            /calendario|raccolta|comune|volantino|bidon/i.test(trimmed)));
      const hasPendingConfirmation = Boolean(
        existing?.pendingActionJson ||
          existing?.pendingScheduleJson ||
          existing?.onboardingState === "awaiting_schedule_confirm"
      );
      const isExpectedConfirmationReply =
        hasPendingConfirmation && UNMENTIONED_CONFIRM_CANCEL_RE.test(trimmed);
      if (!isExpectedScheduleUpload && !isExpectedConfirmationReply) {
        return;
      }
    }

    const startedAt = Date.now();
    const { group } = await this.repo.findOrCreateGroup({
      channel: event.channel,
      externalChatId: event.chatId,
      name: event.chatName ?? "Condominio",
      timezone: this.cfg.defaultTimezone,
      reminderTime: this.cfg.defaultReminderTime,
    });

    // Ensure sender exists in members table
    await this.repo.upsertParticipants(group.id, [
      {
        externalUserId: event.senderId,
        displayName: event.senderName,
        phoneOrHandle: event.senderHandle,
      },
    ]);

    const beforePendingActionJson = group.pendingActionJson;
    const beforePendingScheduleJson = group.pendingScheduleJson;
    const beforeOnboardingState = group.onboardingState;
    const memberBefore = await this.repo.getMemberByExternalUser(
      group.id,
      event.senderId
    );
    const beforePendingSwap = memberBefore?.householdId
      ? await this.repo.findPendingSwapForTarget(group.id, memberBefore.householdId)
      : null;

    const actionLabel = isCommand
      ? (trimmed.split(/\s+/)[0]?.toLowerCase().split("@")[0] ?? "slash").replace(/^\//, "cmd_")
      : "group_nl";

    const cmdHead = isCommand
      ? (trimmed.split(/\s+/)[0]?.toLowerCase().split("@")[0] ?? "")
      : "";
    const shouldShowTyping = !isCommand || cmdHead === "/dove" || Boolean(event.media);
    if (shouldShowTyping) {
      await adapter.sendTyping?.(group.externalChatId).catch(() => {});
    }
    const progressText = this.getProgressAckText(event, false);
    const progressMessageId =
      progressText && adapter.sendMessageReturningId
        ? await adapter
            .sendMessageReturningId({
              chatId: group.externalChatId,
              text: progressText,
              replyToEventId: event.eventId,
            })
            .catch(() => null)
        : null;

    let rawReply: string | null = null;
    try {
      rawReply = isCommand
        ? await this.tryExecuteSlashCommand(group, event, adapter, now, false)
        : await this.dispatchNaturalLanguage(group, event, adapter, now, false);
    } catch (err) {
      const errorCode = sanitizeErrorCode(err);
      await this.recordAnalytics({
        eventType: isCommand ? "command" : "natural_language",
        channel: event.channel,
        chatScope: "group",
        rawUserId: event.senderId,
        rawGroupId: group.id,
        action: actionLabel,
        status: errorCode === "timeout" ? "timeout" : "error",
        latencyMs: Date.now() - startedAt,
        errorCode,
      });
      if (progressMessageId) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const isTimeout =
          (err instanceof Error &&
            (err.name === "TimeoutError" || err.name === "AbortError")) ||
          /timeout|aborted/i.test(errorMsg);
        const userMessage = isTimeout
          ? "⏱️ Il servizio AI ha impiegato troppo tempo a rispondere. Riprova tra qualche secondo!"
          : errorMsg.includes("HTTP 429")
            ? "⚠️ Limite temporaneo del servizio AI raggiunto. Riprova tra un minuto."
            : "⚠️ Si è verificato un errore temporaneo nell'elaborazione della richiesta. Riprova tra poco.";
        await this.deliverReply({
          adapter,
          chatId: group.externalChatId,
          senderId: event.senderId,
          isDm: false,
          replyToEventId: event.eventId,
          text: userMessage,
          progressMessageId,
        });
        return;
      }
      throw err;
    }

    await this.recordAnalytics({
      eventType: isCommand ? "command" : "natural_language",
      channel: event.channel,
      chatScope: "group",
      rawUserId: event.senderId,
      rawGroupId: group.id,
      action: actionLabel,
      status: "ok",
      latencyMs: Date.now() - startedAt,
    });

    const reply = await this.appendPendingConfirmationReminderIfNeeded({
      groupId: group.id,
      event,
      reply: rawReply,
      beforePendingActionJson,
      beforePendingScheduleJson,
      beforeOnboardingState,
      beforePendingSwapId: beforePendingSwap?.id ?? null,
    });

    if (reply) {
      await this.deliverReply({
        adapter,
        chatId: group.externalChatId,
        senderId: event.senderId,
        isDm: false,
        replyToEventId: event.eventId,
        text: reply,
        progressMessageId,
      });
    }
  }

  private async appendPendingConfirmationReminderIfNeeded(params: {
    groupId: string;
    event: IncomingMessageEvent;
    reply: string | null;
    beforePendingActionJson: string | null;
    beforePendingScheduleJson: string | null;
    beforeOnboardingState: CondoGroup["onboardingState"];
    beforePendingSwapId: string | null;
  }): Promise<string | null> {
    if (!params.reply) return null;

    const hadPendingAction = Boolean(params.beforePendingActionJson);
    const hadPendingSchedule = Boolean(
      params.beforePendingScheduleJson ||
        params.beforeOnboardingState === "awaiting_schedule_confirm"
    );
    const hadPendingSwap = Boolean(params.beforePendingSwapId);
    if (!hadPendingAction && !hadPendingSchedule && !hadPendingSwap) {
      return params.reply;
    }

    let result = params.reply;
    const refreshedGroup = await this.repo.getGroupById(params.groupId);
    if (!refreshedGroup) return result;

    const stillSamePendingAction =
      hadPendingAction &&
      refreshedGroup.pendingActionJson === params.beforePendingActionJson;
    const stillSamePendingSchedule =
      hadPendingSchedule &&
      refreshedGroup.pendingScheduleJson === params.beforePendingScheduleJson &&
      (Boolean(refreshedGroup.pendingScheduleJson) ||
        refreshedGroup.onboardingState === "awaiting_schedule_confirm");

    if (stillSamePendingAction) {
      const action = parsePendingAction(refreshedGroup.pendingActionJson);
      const isRequester = action
        ? action.requestedByUserId
          ? action.requestedByUserId === params.event.senderId
          : action.requestedBy === params.event.senderName
        : true;
      if (isRequester && !/\/confermo\b/i.test(result)) {
        const summary = describePendingAction(refreshedGroup) ?? "modifica in attesa";
        result +=
          `\n\n───────────────\n` +
          `⏳ *Conferma ancora in attesa:* ${summary}.\n` +
          `Vuoi confermare? Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`;
      }
    } else if (stillSamePendingSchedule && !/\/confermo\b/i.test(result)) {
      const summary =
        describePendingAction(refreshedGroup) ??
        "riconfigurazione/attivazione calendario comunale";
      result +=
        `\n\n───────────────\n` +
        `⏳ *Conferma ancora in attesa:* ${summary}.\n` +
        `Vuoi confermare? Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`;
    }

    if (hadPendingSwap) {
      const freshMember = await this.repo.getMemberByExternalUser(
        params.groupId,
        params.event.senderId
      );
      if (freshMember?.householdId) {
        const afterSwap = await this.repo.findPendingSwapForTarget(
          params.groupId,
          freshMember.householdId
        );
        if (
          afterSwap &&
          afterSwap.id === params.beforePendingSwapId &&
          !/\baccetto\b[\s\S]*\brifiuto\b/i.test(result)
        ) {
          const households = await this.repo.listHouseholds(params.groupId);
          const reqLabel =
            households.find((h) => h.id === afterSwap.requesterHouseholdId)?.label ??
            "Altro nucleo";
          const targetLabel =
            households.find((h) => h.id === afterSwap.targetHouseholdId)?.label ??
            "Il tuo nucleo";
          result +=
            `\n\n───────────────\n` +
            `⏳ *Scambio ancora in attesa:* *${reqLabel}* (sett. *${formatItalianDate(afterSwap.requesterWeekStart)}*) ⇄ *${targetLabel}* (sett. *${formatItalianDate(afterSwap.targetWeekStart)}*).\n` +
            `Vuoi accettare? Rispondi citandomi con *"accetto"* oppure *"rifiuto"*.`;
        }
      }
    }

    return result;
  }

  /**
   * Strictly deterministic dispatcher for explicit `/` slash commands only.
   * Never invokes `parseUserIntent`.
   */
  private async tryExecuteSlashCommand(
    group: CondoGroup,
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date,
    isDm: boolean,
    dmWasteCtx?: DmWasteContext
  ): Promise<string | null> {
    const trimmed = event.text.trim();
    const firstWs = trimmed.search(/\s/);
    const cmdToken = firstWs === -1 ? trimmed : trimmed.slice(0, firstWs);
    const cmd = cmdToken.toLowerCase().split("@")[0] ?? "";
    const restText = firstWs === -1 ? "" : trimmed.slice(firstWs).trim();
    const botName = await this.resolveBotName(event.channel, adapter);

    if (isDm) {
      if (cmd === "/start" || cmd === "/aiuto" || cmd === "/help" || cmd === "/info") {
        const isAdmin = Boolean(
          this.adminAuth?.isConfigured() &&
            this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle)
              .authorized
        );
        return this.formatPrivateChatHelpText(isAdmin, botName);
      }
      if (cmd === "/riepilogo" || cmd === "/wrapped") {
        return this.handlePersonalYearRecap({
          channel: event.channel,
          externalUserId: event.senderId,
          requestedYear: extractYearFromText(restText),
          now,
          timezone: this.cfg.defaultTimezone,
          adapter,
        });
      }
      if (cmd === "/dove") {
        if (!this.llm.isConfigured) {
          return "⚠️ Assistente AI temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
        }
        const queryText = combineWithReplyContext(restText, event.replyToText);
        const municipality = dmWasteCtx ? dmWasteCtx.municipality : group.municipality;
        const streetMatchesText = await this.resolveStreetMatchesText(
          municipality,
          queryText
        );
        return this.llm.classifyWasteItem({
          queryText,
          municipality,
          wasteRulesText: dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText,
          streetMatchesText,
          media: event.media,
          isPrivateChat: true,
          botName,
        });
      }
      if (cmd === "/regolamento") {
        if (event.media) {
          return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
        }
        const modeToken = restText
          .replace(/@[a-z0-9_]+/gi, "")
          .replace(/\s+/g, " ")
          .trim();
        const isSummaryReq =
          !modeToken ||
          (restText.length < 80 &&
            /^(?:sintesi|breve|riassunto|schema|sintetic[oa])(?:\s+.*)?$/i.test(modeToken));
        const isFullReq =
          restText.length < 80 &&
          /^(?:tutto|complet[oa]|integrale|estes[oa]|full|leggi|mostra)(?:\s+.*)?$/i.test(
            modeToken
          );
        if (isSummaryReq || isFullReq) {
          if (dmWasteCtx?.multiMunicipality) {
            return MULTI_MUNICIPALITY_DM_REG_REPLY;
          }
          const regGroup = dmWasteCtx
            ? {
                ...group,
                municipality: dmWasteCtx.municipality,
                wasteRulesText: dmWasteCtx.wasteRulesText,
                wasteRulesSummary: dmWasteCtx.wasteRulesSummary,
              }
            : group;
          return isSummaryReq
            ? this.handleSummarizeWasteRegulation(regGroup, { includeGroupLinks: false })
            : this.formatFullWasteRegulation(regGroup, { includeGroupLinks: false });
        }
        return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
      }
      if (cmd === "/comune") {
        return this.handlePersonalDmMunicipality(event, restText);
      }
      const groupOnlyCommands = new Set([
        "/inizia",
        "/censimento",
        "/nuclei",
        "/aggiungi_nucleo",
        "/aggiungi",
        "/rimuovi_nucleo",
        "/importa",
        "/importa_calendario",
        "/confermo",
        "/annulla",
        "/oggi",
        "/prossimi",
        "/calendario",
        "/scambio",
        "/fatto",
      ]);
      if (groupOnlyCommands.has(cmd)) {
        return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
      }
      return "❓ Comando non riconosciuto. In chat privata posso aiutarti con la raccolta differenziata: scrivi */aiuto* per vedere i comandi disponibili.";
    }

    if (cmd === "/inizia" || cmd === "/start") {
      return this.handleRequestStartCensus(
        group,
        event.senderName,
        adapter,
        now,
        event.senderId
      );
    }

    if (cmd === "/censimento" || cmd === "/nuclei") {
      const addMatch = restText.match(/^(?:aggiungi|add)\s+([\s\S]+)$/i);
      if (addMatch) {
        return this.handleManageExternalHousehold(
          group,
          "add",
          addMatch[1]!,
          event.senderName,
          now,
          event.senderId
        );
      }
      if (/^(?:aggiungi|add)$/i.test(restText)) {
        return this.handleManageExternalHousehold(
          group,
          "add",
          "",
          event.senderName,
          now,
          event.senderId
        );
      }
      const removeMatch = restText.match(/^(?:rimuovi|togli|elimina|remove)\s+([\s\S]+)$/i);
      if (removeMatch) {
        return this.handleManageExternalHousehold(
          group,
          "remove",
          removeMatch[1]!,
          event.senderName,
          now,
          event.senderId
        );
      }
      if (/^(?:rimuovi|togli|elimina|remove)$/i.test(restText)) {
        return this.handleManageExternalHousehold(
          group,
          "remove",
          "",
          event.senderName,
          now,
          event.senderId
        );
      }
      return this.formatCensusStatus(group);
    }

    if (cmd === "/aggiungi_nucleo" || cmd === "/aggiungi") {
      return this.handleManageExternalHousehold(
        group,
        "add",
        restText,
        event.senderName,
        now,
        event.senderId
      );
    }

    if (cmd === "/rimuovi_nucleo") {
      return this.handleManageExternalHousehold(
        group,
        "remove",
        restText,
        event.senderName,
        now,
        event.senderId
      );
    }

    if (cmd === "/importa" || cmd === "/importa_calendario") {
      return this.handleImportExistingCalendar(
        group,
        combineWithReplyContext(restText, event.replyToText),
        event.senderName,
        now,
        event.media,
        event.senderId
      );
    }

    if (cmd === "/confermo") {
      return this.handleConfirmPending(group, adapter, now, isDm, event.senderId);
    }

    if (cmd === "/annulla") {
      return this.handleCancelPending(group, now, event.senderId);
    }

    if (cmd === "/oggi") {
      return this.formatTodayShifts(group, now);
    }

    if (cmd === "/prossimi") {
      return this.formatUpcomingShifts(group, now);
    }

    if (cmd === "/calendario") {
      if (/^(?:rigenera|revoca|rinnova|reset)\b/i.test(restText)) {
        const newToken = await this.repo.rotateGroupPublicToken(group.id);
        const updatedGroup = { ...group, publicToken: newToken };
        const { webUrl, icsUrl } = await this.getCalendarUrls(updatedGroup, now);
        await this.recordAnalytics({
          eventType: "calendar_access",
          channel: event.channel,
          chatScope: "group",
          rawUserId: event.senderId,
          rawGroupId: group.id,
          action: "token_rotated",
          status: "ok",
        });
        return (
          `🔐 *Link calendario rigenerato per ${group.name}*\n\n` +
          `I link precedenti sono stati *revocati immediatamente*.\n\n` +
          `🌐 *Nuova Vista Web & Stampa PDF (valida 7 giorni):*\n${webUrl}\n\n` +
          `📲 *Nuovo Abbonamento Google / Apple Calendar (.ics):*\n${icsUrl}`
        );
      }
      return this.formatCalendarLinks(group, now);
    }

    if (
      cmd === "/admin" ||
      cmd === "/analytics" ||
      cmd === "/wa" ||
      cmd === "/whatsapp" ||
      cmd === "/wa_code" ||
      cmd === "/silenzioso" ||
      cmd === "/staging" ||
      cmd === "/setup_silenzioso"
    ) {
      return "🔒 L'accesso amministrativo è disponibile solo in chat privata con il bot.";
    }

    if (cmd === "/muta" || cmd === "/silenzia") {
      const isAdmin = Boolean(
        this.adminAuth?.isConfigured() &&
          this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle).authorized
      );
      if (!isAdmin) {
        return "⛔ Solo l'amministratore del bot può mettere in pausa/attivare la modalità silenziosa.";
      }
      await this.repo.updateGroupOnboarding(group.id, { remindersMuted: true });
      await this.recordAnalytics({
        eventType: "command",
        channel: event.channel,
        chatScope: "group",
        rawUserId: event.senderId,
        rawGroupId: group.id,
        action: "group_muted",
        status: "ok",
      });
      return "🔇 Modalità silenziosa attivata: il bot non risponderà e non invierà promemoria finché non scriverai */attiva* (in gruppo o in chat privata).";
    }

    if (cmd === "/attiva" || cmd === "/unmute") {
      const isAdmin = Boolean(
        this.adminAuth?.isConfigured() &&
          this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle).authorized
      );
      if (!isAdmin) {
        return "⛔ Solo l'amministratore del bot può mettere in pausa/attivare la modalità silenziosa.";
      }
      await this.repo.updateGroupOnboarding(group.id, { remindersMuted: false });
      return `✅ *${botName} è già attivo per questo gruppo!* (promemoria alle *${group.reminderTime}*)`;
    }

    if (cmd === "/promemoria") {
      const m = restText.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
      if (!m) {
        return (
          `⏰ *Orario promemoria attuale:* *${group.reminderTime}* (${group.timezone})\n\n` +
          `Per cambiarlo scrivi */promemoria HH:MM* (es. */promemoria 19:30* per la sera prima o */promemoria 07:30*).`
        );
      }
      const nextTime = `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
      await this.repo.updateGroupReminderTime(group.id, nextTime);
      return `✅ *Orario promemoria aggiornato:* da ora invierò i promemoria a partire dalle *${nextTime}* (${group.timezone}).`;
    }

    if (cmd === "/riepilogo" || cmd === "/wrapped") {
      return this.handlePersonalYearRecap({
        channel: event.channel,
        externalUserId: event.senderId,
        requestedYear: extractYearFromText(restText),
        now,
        timezone: group.timezone,
        groupId: group.id,
        adapter,
      });
    }

    if (cmd === "/dove") {
      if (!this.llm.isConfigured) {
        return "⚠️ Assistente AI temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
      }
      const queryText = combineWithReplyContext(restText, event.replyToText);
      const wasteCtx = await this.resolveGroupWasteContext(group);
      const streetMatchesText = await this.resolveStreetMatchesText(
        wasteCtx.municipality,
        queryText
      );
      return this.llm.classifyWasteItem({
        queryText,
        municipality: wasteCtx.municipality,
        wasteRulesText: wasteCtx.wasteRulesText,
        streetMatchesText,
        media: event.media,
        channel: event.channel === "whatsapp" ? "whatsapp" : "telegram",
        botName,
      });
    }

    if (cmd === "/scambio") {
      const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);
      if (!member) return null;
      return this.handleSwapOrTakeoverRequest({
        group,
        member,
        rawText: restText,
        targetHouseholdHint: restText || null,
        now,
      });
    }

    if (cmd === "/fatto") {
      return this.handleMarkDone(group, event.senderId, now);
    }

    if (cmd === "/comune") {
      return this.handleUpdateMunicipality(
        group,
        restText,
        event.senderName,
        now,
        event.senderId
      );
    }

    if (cmd === "/regolamento") {
      return this.handleUpdateWasteRegulation(
        group,
        restText,
        event.senderName,
        now,
        event.media,
        event.senderId
      );
    }

    if (cmd === "/aiuto" || cmd === "/help" || cmd === "/info") {
      return this.formatHelpText(group, botName);
    }

    return "❓ Comando non riconosciuto. Scrivimi pure in linguaggio naturale oppure usa */aiuto* per i comandi rapidi.";
  }

  /**
   * Unified natural-language dispatcher for all non-slash messages (group or DM).
   * Routes every action through the LLM intent classifier grounded in real D1 context,
   * keeping direct multimodal fast-paths for PDFs and waste photos.
   */
  private async dispatchNaturalLanguage(
    group: CondoGroup,
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date,
    isDm: boolean,
    dmWasteCtx?: DmWasteContext
  ): Promise<string | null> {
    const trimmed = event.text.trim();
    const combinedText = combineWithReplyContext(trimmed, event.replyToText);
    const botName = await this.resolveBotName(event.channel, adapter);

    // Bare mention with no text, no quoted text, and no attachment
    if (!trimmed && !event.replyToText && !event.media) {
      if (isDm) {
        return "👋 Dimmi pure! In chat privata posso aiutarti con dubbi sulla raccolta differenziata (es. _dove buttare un rifiuto_ o una foto dell'oggetto). Per turni e informazioni sul condominio, scrivimi nel gruppo condominiale!";
      }
      return "👋 Dimmi pure! Chiedimi a parole tue a chi tocca il prossimo turno, come scambiare un turno, dove buttare un rifiuto o il regolamento del Comune. Se preferisci i comandi rapidi scrivi */aiuto*.";
    }

    // Direct multimodal fast-paths (avoid wasting a separate text intent classification call)
    if (event.media?.kind === "document") {
      if (isDm) {
        return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
      }
      if (REGULATION_KEYWORD_RE.test(combinedText)) {
        return this.handleUpdateWasteRegulation(
          group,
          combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      }
      if (IMPORT_CALENDAR_RE.test(combinedText)) {
        return this.handleImportExistingCalendar(
          group,
          combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      }
      return this.onboarding.extractAndStageMunicipalSchedule({
        group,
        text: combinedText,
        media: event.media,
        now,
      });
    }

    if (event.media?.kind === "image") {
      if (isDm) {
        if (IMPORT_CALENDAR_RE.test(trimmed) || REGULATION_KEYWORD_RE.test(trimmed)) {
          return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
        }
        if (!this.llm.isConfigured) {
          return "⚠️ Assistente AI per le foto temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
        }
        return this.llm.classifyWasteItem({
          queryText: combinedText,
          municipality: dmWasteCtx ? dmWasteCtx.municipality : group.municipality,
          wasteRulesText: dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText,
          media: event.media,
          isPrivateChat: true,
          channel: event.channel === "whatsapp" ? "whatsapp" : "telegram",
          botName,
        });
      }
      if (
        WASTE_QUESTION_RE.test(trimmed) ||
        (!trimmed && group.onboardingState !== "awaiting_schedule")
      ) {
        if (!this.llm.isConfigured) {
          return "⚠️ Assistente AI per le foto temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
        }
        const wasteCtx = await this.resolveGroupWasteContext(group);
        return this.llm.classifyWasteItem({
          queryText: combinedText,
          municipality: wasteCtx.municipality,
          wasteRulesText: wasteCtx.wasteRulesText,
          media: event.media,
          botName,
        });
      }
      if (IMPORT_CALENDAR_RE.test(trimmed)) {
        return this.handleImportExistingCalendar(
          group,
          combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      }
      if (
        group.onboardingState === "awaiting_schedule" &&
        !REGULATION_KEYWORD_RE.test(trimmed)
      ) {
        return this.onboarding.extractAndStageMunicipalSchedule({
          group,
          text: combinedText,
          media: event.media,
          now,
        });
      }
      if (REGULATION_KEYWORD_RE.test(trimmed)) {
        return this.handleUpdateWasteRegulation(
          group,
          combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      }
    }

    // Deterministic fast-paths for exact confirmation/swap keywords avoid redundant LLM calls
    if (!isDm) {
      const hasPendingConfirmation = Boolean(
        group.pendingActionJson ||
          group.pendingScheduleJson ||
          group.onboardingState === "awaiting_schedule_confirm"
      );
      if (hasPendingConfirmation && UNMENTIONED_CONFIRM_CANCEL_RE.test(trimmed)) {
        if (FALLBACK_CONFIRM_RE.test(trimmed)) {
          return this.handleConfirmPending(group, adapter, now, isDm, event.senderId);
        }
        if (FALLBACK_CANCEL_RE.test(trimmed)) {
          return this.handleCancelPending(group, now, event.senderId);
        }
      }
      if (/^(accetto|ok accetto|rifiuto|rifiuto scambio)$/i.test(trimmed)) {
        const fastMember = await this.repo.getMemberByExternalUser(group.id, event.senderId);
        if (fastMember?.householdId) {
          const pendingSwap = await this.repo.findPendingSwapForTarget(
            group.id,
            fastMember.householdId
          );
          if (pendingSwap) {
            return this.swaps.resolveSwap({
              group,
              responder: fastMember,
              accept: /^(accetto|ok accetto)$/i.test(trimmed),
            });
          }
        }
      }
    }

    if (!this.llm.isConfigured) {
      if (isDm) {
        const isAdmin = Boolean(
          this.adminAuth?.isConfigured() &&
            this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle)
              .authorized
        );
        return this.formatPrivateChatHelpText(isAdmin, botName);
      }
      const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);
      if (member?.householdId) {
        const pendingSwap = await this.repo.findPendingSwapForTarget(
          group.id,
          member.householdId
        );
        if (pendingSwap) {
          if (/^(accetto|ok accetto|va bene|si|sì|confermo scambio)$/i.test(trimmed)) {
            return this.swaps.resolveSwap({ group, responder: member, accept: true });
          }
          if (/^(rifiuto|no|non posso|rifiuto scambio)$/i.test(trimmed)) {
            return this.swaps.resolveSwap({ group, responder: member, accept: false });
          }
        }
      }
      const hasPendingConfirmation = Boolean(
        group.pendingActionJson ||
          group.pendingScheduleJson ||
          group.onboardingState === "awaiting_schedule_confirm"
      );
      if (hasPendingConfirmation) {
        if (isFuzzyConfirmReply(trimmed)) {
          return this.handleConfirmPending(group, adapter, now, isDm, event.senderId);
        }
        if (isFuzzyCancelReply(trimmed)) {
          return this.handleCancelPending(group, now, event.senderId);
        }
      }
      if (group.onboardingState === "census_in_progress" && member) {
        const { replyText } = await this.census.handleCensusReply({
          group,
          member,
          text: trimmed,
          mentionedUserIds: event.mentionedUserIds,
          media: event.media,
        });
        return replyText;
      }
      return this.formatHelpText(group, botName);
    }

    if (isDm) {
      if (DM_BOT_MESSAGE_META_RE.test(trimmed) && !event.media) {
        const isAdmin = Boolean(
          this.adminAuth?.isConfigured() &&
            this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle).authorized
        );
        return this.formatAutomaticMessagesInfo(isAdmin, botName);
      }
      const dmRawCombined = combineWithReplyContext(trimmed, event.replyToText);
      const dmMunicipality = dmWasteCtx ? dmWasteCtx.municipality : group.municipality;
      const isDmMunicipalityChange =
        /\b(?:imposta|cambia|aggiorna|modifica|scegli|usa|passa\s+a|metti)\b[\s\S]{0,25}\b(?:comune|citt[àa])\b/i.test(
          trimmed
        ) ||
        (/\bcomune\s+(?:di\s+)?[a-zà-ÿ]/i.test(trimmed) &&
          !/\b(?:quando|passa|ritir|raccolta|porta\s+a\s+porta|calendario|dove|butt|bidon|via|viale|piazza|zona|circoscriz)\b/i.test(
            trimmed
          ));
      const isDmYearRecap =
        /\b(?:riepilogo|wrapped|statistiche\s+anno|com['’]?[eè]\s+andato)\b/i.test(
          trimmed
        );
      const dmChannel = event.channel === "whatsapp" ? "whatsapp" : "telegram";
      const dmEligibleForFastPath =
        !DM_GROUP_QUERY_RE.test(trimmed) &&
        !DM_CONDO_SHIFT_BLOCK_RE.test(trimmed) &&
        !REGULATION_KEYWORD_RE.test(trimmed) &&
        !isDmMunicipalityChange &&
        !isDmYearRecap;

      if (dmEligibleForFastPath) {
        const isEllipticalWasteFollowUp =
          DM_ELLIPTICAL_WASTE_RE.test(trimmed) &&
          !DM_ELLIPTICAL_EXCLUDE_RE.test(trimmed) &&
          !DM_META_OR_ACK_RE.test(trimmed);
        const hasDirectWasteHint =
          WASTE_QUESTION_RE.test(trimmed) ||
          isEllipticalWasteFollowUp ||
          extractStreetSearchTerms(dmRawCombined).length > 0 ||
          DM_PUBLIC_COLLECTION_RE.test(dmRawCombined);
        const fastStreetMatchesText = await this.resolveStreetMatchesText(
          dmMunicipality,
          dmRawCombined
        );
        if (hasDirectWasteHint || fastStreetMatchesText) {
          return this.llm.classifyWasteItem({
            queryText: dmRawCombined,
            municipality: dmMunicipality,
            wasteRulesText: dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText,
            streetMatchesText: fastStreetMatchesText,
            media: event.media,
            isPrivateChat: true,
            channel: dmChannel,
            botName,
          });
        }
      }

      const { isoDate: todayIso } = getLocalDateTime(now, this.cfg.defaultTimezone);
      const dmContext: UserIntentContext = {
        todayLabel: formatItalianDateWithWeekday(todayIso),
        todayIso,
        isPrivateChat: true,
        groupName: "",
        municipality: null,
        reminderTime: "",
        timezone: this.cfg.defaultTimezone,
        onboardingState: "private_chat",
        senderName: event.senderName,
        senderHouseholdLabel: null,
        activeHouseholds: [],
        upcomingShiftsSummary: [],
        hasWasteRules: Boolean(dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText),
        pendingActionSummary: null,
        calendarCoverageSummary: null,
        collectionRulesSummary: [],
      };

      const dmIntent = await this.llm.parseUserIntent({
        messageText: trimmed,
        replyToText: event.replyToText,
        hasMedia: Boolean(event.media),
        mediaKind: event.media?.kind,
        hasPendingSwapForUser: false,
        context: dmContext,
        botName,
      });

      const dmMisroutedToGroup =
        dmIntent.intent === "next_shift" ||
        dmIntent.intent === "upcoming_shifts" ||
        dmIntent.intent === "today_shift" ||
        dmIntent.intent === "show_calendar_link" ||
        dmIntent.intent === "municipal_schedule";
      const effectiveDmIntent =
        dmMisroutedToGroup &&
        !DM_GROUP_QUERY_RE.test(trimmed) &&
        !DM_CONDO_SHIFT_BLOCK_RE.test(trimmed) &&
        (extractStreetSearchTerms(dmRawCombined).length > 0 ||
          DM_PUBLIC_COLLECTION_RE.test(dmRawCombined))
          ? "waste_question"
          : dmIntent.intent;

      switch (effectiveDmIntent) {
        case "waste_question": {
          const queryText = combineWithReplyContext(
            trimmed || dmIntent.wasteItemQuery || "",
            event.replyToText
          );
          const streetQuery = [
            trimmed,
            dmIntent.wasteItemQuery ?? "",
            event.replyToText ?? "",
          ]
            .filter(Boolean)
            .join("\n");
          const streetMatchesText = await this.resolveStreetMatchesText(
            dmMunicipality,
            streetQuery
          );
          return this.llm.classifyWasteItem({
            queryText,
            municipality: dmMunicipality,
            wasteRulesText: dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText,
            streetMatchesText,
            media: event.media,
            isPrivateChat: true,
            channel: dmChannel,
            botName,
          });
        }
        case "regulation_summary":
        case "regulation_full": {
          if (dmWasteCtx?.multiMunicipality) {
            return MULTI_MUNICIPALITY_DM_REG_REPLY;
          }
          const regGroup = dmWasteCtx
            ? {
                ...group,
                municipality: dmWasteCtx.municipality,
                wasteRulesText: dmWasteCtx.wasteRulesText,
                wasteRulesSummary: dmWasteCtx.wasteRulesSummary,
              }
            : group;
          return dmIntent.intent === "regulation_summary"
            ? this.handleSummarizeWasteRegulation(regGroup, { includeGroupLinks: false })
            : this.formatFullWasteRegulation(regGroup, { includeGroupLinks: false });
        }
        case "help": {
          const isAdmin = Boolean(
            this.adminAuth?.isConfigured() &&
              this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle)
                .authorized
          );
          return this.formatPrivateChatHelpText(isAdmin, botName);
        }
        case "update_municipality":
          return this.handlePersonalDmMunicipality(event, dmIntent.municipalityName ?? "");
        case "year_recap":
          return this.handlePersonalYearRecap({
            channel: event.channel,
            externalUserId: event.senderId,
            requestedYear: dmIntent.recapYear ?? extractYearFromText(trimmed),
            now,
            timezone: this.cfg.defaultTimezone,
            adapter,
          });
        case "chat":
          if (DM_GROUP_QUERY_RE.test(trimmed)) {
            return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
          }
          return (
            dmIntent.conversationalReply?.trim() ||
            "👋 Dimmi pure! Qui in chat privata posso aiutarti con dubbi sulla raccolta differenziata. Per informazioni su condomini o turni scrivimi nel gruppo condominiale."
          );
        case "unknown": {
          if (DM_GROUP_QUERY_RE.test(trimmed) || DM_CONDO_SHIFT_BLOCK_RE.test(trimmed)) {
            return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
          }
          const canFallbackToWaste =
            !dmIntent.conversationalReply?.trim() &&
            !DM_GREETING_ONLY_RE.test(trimmed) &&
            !DM_META_OR_ACK_RE.test(trimmed) &&
            trimmed.length >= 3 &&
            trimmed.length <= 120 &&
            /[a-zà-ÿ]{2,}/i.test(trimmed);
          if (canFallbackToWaste) {
            const streetMatchesText = await this.resolveStreetMatchesText(
              dmMunicipality,
              dmRawCombined
            );
            return this.llm.classifyWasteItem({
              queryText: dmRawCombined,
              municipality: dmMunicipality,
              wasteRulesText: dmWasteCtx ? dmWasteCtx.wasteRulesText : group.wasteRulesText,
              streetMatchesText,
              media: event.media,
              isPrivateChat: true,
              channel: dmChannel,
              botName,
            });
          }
          return (
            dmIntent.conversationalReply?.trim() ||
            "👋 Dimmi pure! Qui in chat privata posso aiutarti con dubbi sulla raccolta differenziata. Per informazioni su condomini o turni scrivimi nel gruppo condominiale."
          );
        }
        default:
          return PRIVATE_CHAT_GROUP_INFO_BLOCKED_REPLY;
      }
    }

    const member = await this.repo.getMemberByExternalUser(group.id, event.senderId);

    // Build compact real D1 context for accurate intent classification and grounded chat replies
    const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);
    const [households, upcomingShifts, shiftCoverage, collectionRules, hasPendingSwap] =
      await Promise.all([
        this.repo.listHouseholds(group.id),
        this.repo.listUpcomingShifts(group.id, todayIso, 8),
        this.repo.getUpcomingShiftCoverage(group.id, todayIso),
        this.repo.listCollectionRules(group.id),
        member?.householdId
          ? this.repo
              .findPendingSwapForTarget(group.id, member.householdId)
              .then(Boolean)
          : Promise.resolve(false),
      ]);

    const activeHouseholds = households.filter((h) => h.participates);
    const senderHousehold = member?.householdId
      ? (households.find((h) => h.id === member.householdId) ?? null)
      : null;

    let calendarCoverageSummary = "nessun turno futuro programmato";
    if (shiftCoverage.count > 0 && shiftCoverage.firstDate && shiftCoverage.lastDate) {
      const daysRemaining = Math.max(
        0,
        Math.floor(
          (Date.parse(shiftCoverage.lastDate) - Date.parse(todayIso)) / 86400000
        )
      );
      const weeksRemaining = Math.max(1, Math.round(daysRemaining / 7));
      calendarCoverageSummary = `dal ${formatItalianDate(shiftCoverage.firstDate)} al ${formatItalianDate(shiftCoverage.lastDate)} (${shiftCoverage.count} turni futuri, circa ${weeksRemaining} settimane / ${daysRemaining} giorni rimanenti)`;
    }

    const context: UserIntentContext = {
      todayLabel: formatItalianDateWithWeekday(todayIso),
      todayIso,
      groupName: group.name,
      municipality: group.municipality,
      reminderTime: group.reminderTime,
      timezone: group.timezone,
      onboardingState: group.onboardingState,
      senderName: event.senderName,
      senderHouseholdLabel: senderHousehold?.label ?? null,
      activeHouseholds: activeHouseholds.map((h) => h.label),
      upcomingShiftsSummary: upcomingShifts.map(
        (s) => `${formatItalianDateWithWeekday(s.shiftDate)}: ${s.binName} (${s.householdLabel})`
      ),
      hasWasteRules: Boolean(group.wasteRulesText),
      pendingActionSummary: describePendingAction(group),
      calendarCoverageSummary,
      collectionRulesSummary: collectionRules.map(formatCollectionRuleCompact),
    };

    const intent = await this.llm.parseUserIntent({
      messageText: trimmed,
      replyToText: event.replyToText,
      hasMedia: Boolean(event.media),
      mediaKind: event.media?.kind,
      hasPendingSwapForUser: hasPendingSwap,
      context,
      botName,
    });

    switch (intent.intent) {
      case "today_shift":
        return this.formatTodayShifts(group, now);
      case "next_shift":
        return this.formatNextShift(group, now, intent.binFilter, intent.targetDateIso);
      case "my_next_shift":
        return this.formatPersonalNextShift(group, event.senderId, now);
      case "upcoming_shifts":
        return this.formatUpcomingShifts(group, now, intent.binFilter);
      case "show_calendar_link":
        return this.formatCalendarLinks(group, now);
      case "mark_done":
        return this.handleMarkDone(group, event.senderId, now);
      case "request_swap":
        if (!member) return "⚠️ Non sei ancora registrato nel censimento.";
        return this.handleSwapOrTakeoverRequest({
          group,
          member,
          rawText: trimmed,
          targetHouseholdHint: intent.targetHouseholdHint,
          senderHouseholdHint: intent.senderHouseholdHint,
          swapMode: intent.swapMode,
          now,
        });
      case "accept_swap":
        if (!member) return "ℹ️ Nessuno scambio in attesa.";
        return this.swaps.resolveSwap({ group, responder: member, accept: true });
      case "reject_swap":
        if (!member) return "ℹ️ Nessuno scambio in attesa.";
        return this.swaps.resolveSwap({ group, responder: member, accept: false });
      case "waste_question": {
        const queryText = combineWithReplyContext(
          trimmed || intent.wasteItemQuery || "",
          event.replyToText
        );
        const streetQuery = [
          trimmed,
          intent.wasteItemQuery ?? "",
          event.replyToText ?? "",
        ]
          .filter(Boolean)
          .join("\n");
        const wasteCtx = await this.resolveGroupWasteContext(group);
        const streetMatchesText = await this.resolveStreetMatchesText(
          wasteCtx.municipality,
          streetQuery
        );
        return this.llm.classifyWasteItem({
          queryText,
          municipality: wasteCtx.municipality,
          wasteRulesText: wasteCtx.wasteRulesText,
          streetMatchesText,
          media: event.media,
          botName,
        });
      }
      case "regulation_summary":
        return this.handleSummarizeWasteRegulation(group);
      case "regulation_full":
        return this.formatFullWasteRegulation(group);
      case "year_recap":
        return this.handlePersonalYearRecap({
          channel: event.channel,
          externalUserId: event.senderId,
          requestedYear: intent.recapYear ?? extractYearFromText(trimmed),
          now,
          timezone: group.timezone,
          groupId: group.id,
          adapter,
        });
      case "update_regulation":
        return this.handleUpdateWasteRegulation(
          group,
          intent.regulationText ?? combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      case "update_municipality":
        return this.handleUpdateMunicipality(
          group,
          intent.municipalityName ?? "",
          event.senderName,
          now,
          event.senderId
        );
      case "census_status":
        return this.formatCensusStatus(group);
      case "start_census":
        return this.handleRequestStartCensus(
          group,
          event.senderName,
          adapter,
          now,
          event.senderId
        );
      case "census_update":
        if (!member) return "⚠️ Non trovato nel censimento.";
        return this.handleCensusUpdateRequest(
          group,
          member,
          event,
          adapter,
          now,
          isDm,
          intent.senderHouseholdHint
        );
      case "add_external_household":
        return this.handleManageExternalHousehold(
          group,
          "add",
          intent.targetHouseholdHint ?? "",
          event.senderName,
          now,
          event.senderId
        );
      case "remove_household":
        return this.handleManageExternalHousehold(
          group,
          "remove",
          intent.targetHouseholdHint ?? "",
          event.senderName,
          now,
          event.senderId
        );
      case "municipal_schedule":
        return this.onboarding.extractAndStageMunicipalSchedule({
          group,
          text: combinedText,
          media: event.media,
          now,
        });
      case "import_calendar":
        return this.handleImportExistingCalendar(
          group,
          combinedText,
          event.senderName,
          now,
          event.media,
          event.senderId
        );
      case "confirm_action":
      case "confirm_schedule":
        return this.handleConfirmPending(group, adapter, now, isDm, event.senderId);
      case "cancel_action":
        return this.handleCancelPending(group, now, event.senderId);
      case "help":
        return this.formatHelpText(group, botName);
      case "chat":
      case "unknown":
      default:
        return (
          intent.conversationalReply?.trim() ||
          "👋 Dimmi pure! Chiedimi a parole tue a chi tocca il prossimo turno, uno scambio o dove buttare un rifiuto."
        );
    }
  }

  // --- DETERMINISTIC FORMATTING HELPERS ---

  private async formatTodayShifts(group: CondoGroup, now: Date): Promise<string> {
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const shifts = await this.repo.getShiftsOnDate(group.id, isoDate);
    if (shifts.length === 0) {
      const upcoming = await this.repo.listUpcomingShifts(group.id, isoDate, 10);
      const next = upcoming.find((s) => s.shiftDate > isoDate && s.status !== "skipped");
      if (!next) {
        return `ℹ️ Nessuna esposizione prevista per oggi (${formatItalianDateWithWeekday(isoDate)}).`;
      }
      return (
        `ℹ️ Nessuna esposizione prevista per oggi (${formatItalianDateWithWeekday(isoDate)}).\n\n` +
        `📅 *Prossimo turno:* ${formatItalianDateWithWeekday(next.shiftDate)} — *${next.binName}* (🏠 ${next.householdLabel})` +
        (next.note ? ` _(${next.note})_` : "")
      );
    }

    const lines = [`📅 *Turni di oggi (${formatItalianDateWithWeekday(isoDate)}):*`];
    for (const s of shifts) {
      const badge =
        s.status === "completed" ? "✅ " : s.status === "skipped" ? "🚫 " : "🗑️ ";
      const note = s.note ? ` _(${s.note})_` : "";
      lines.push(`• ${badge}*${s.binName}* — 🏠 ${s.householdLabel}${note}`);
    }
    return lines.join("\n");
  }

  private async formatNextShift(
    group: CondoGroup,
    now: Date,
    binFilter?: string | null,
    targetDateIso?: string | null
  ): Promise<string> {
    const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);

    if (targetDateIso) {
      const onDate = await this.repo.getShiftsOnDate(group.id, targetDateIso);
      const filtered = binFilter
        ? onDate.filter((s) => matchesBinFilter(s.binName, binFilter))
        : onDate;
      if (filtered.length === 0) {
        return binFilter
          ? `ℹ️ Nessuna raccolta di *${binFilter}* prevista per ${formatItalianDateWithWeekday(targetDateIso)}.`
          : `ℹ️ Nessuna esposizione prevista per ${formatItalianDateWithWeekday(targetDateIso)}.`;
      }
      const lines = [`📅 *Turni di ${formatItalianDateWithWeekday(targetDateIso)}:*`];
      for (const s of filtered) {
        const badge =
          s.status === "completed" ? "✅ " : s.status === "skipped" ? "🚫 " : "🗑️ ";
        const note = s.note ? ` _(${s.note})_` : "";
        lines.push(`• ${badge}*${s.binName}* — 🏠 ${s.householdLabel}${note}`);
      }
      return lines.join("\n");
    }

    const upcoming = await this.repo.listUpcomingShifts(group.id, todayIso, 60);
    if (upcoming.length === 0) {
      return "ℹ️ Calendario non ancora generato. Invia la foto/PDF del calendario comunale citandomi!";
    }

    const candidates = upcoming.filter((s) => s.status !== "skipped");
    const matching = binFilter
      ? candidates.filter((s) => matchesBinFilter(s.binName, binFilter))
      : candidates;

    const next = matching.find((s) => s.status === "scheduled") ?? matching[0];
    if (!next) {
      return binFilter
        ? `ℹ️ Non ho trovato prossimi turni per *${binFilter}* nel calendario attuale.`
        : "ℹ️ Non ci sono prossimi turni programmati.";
    }

    return (
      `📅 *Prossimo turno${binFilter ? ` (${next.binName})` : ""}:*\n` +
      `• Data: *${formatItalianDateWithWeekday(next.shiftDate)}*\n` +
      `• Bidone: *${next.binName}*\n` +
      `• Nucleo: 🏠 *${next.householdLabel}*` +
      (next.note ? `\n• Nota: _${next.note}_` : "")
    );
  }

  private async formatPersonalNextShift(
    group: CondoGroup,
    externalUserId: string,
    now: Date
  ): Promise<string> {
    const member = await this.repo.getMemberByExternalUser(group.id, externalUserId);
    if (!member?.householdId) {
      return "ℹ️ Non risulti in un nucleo familiare attivo. Rispondi al censimento citandomi con *\"partecipo\"*!";
    }
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const next = await this.repo.getNextShiftForHousehold(
      group.id,
      member.householdId,
      isoDate
    );
    if (!next) {
      return "ℹ️ Non risultano ancora turni futuri assegnati al tuo nucleo.";
    }
    return (
      `📅 *Prossimo turno per ${next.householdLabel}:*\n` +
      `• Data: *${formatItalianDateWithWeekday(next.shiftDate)}*\n` +
      `• Bidone: *${next.binName}*` +
      (next.note ? `\n• Nota: _${next.note}_` : "")
    );
  }

  private async formatUpcomingShifts(
    group: CondoGroup,
    now: Date,
    binFilter?: string | null
  ): Promise<string> {
    const { isoDate } = getLocalDateTime(now, group.timezone);
    const allUpcoming = await this.repo.listUpcomingShifts(
      group.id,
      isoDate,
      binFilter ? 40 : 10
    );
    const shifts = binFilter
      ? allUpcoming.filter((s) => matchesBinFilter(s.binName, binFilter)).slice(0, 10)
      : allUpcoming;

    if (allUpcoming.length === 0) {
      return "ℹ️ Calendario non ancora generato. Invia la foto/PDF del calendario comunale citandomi!";
    }
    if (shifts.length === 0) {
      return `ℹ️ Non ho trovato prossimi turni per *${binFilter}*.`;
    }

    const lines = [
      binFilter ? `📆 *Prossimi turni (${binFilter}):*` : "📆 *Prossimi turni:*",
    ];
    for (const s of shifts) {
      const icon = s.status === "completed" ? "✅" : s.status === "skipped" ? "🚫" : "•";
      const wdShort = (ITALIAN_WEEKDAYS[getIsoWeekday(parseIsoDate(s.shiftDate))] ?? "").slice(0, 3);
      lines.push(
        `${icon} ${wdShort} ${formatItalianDate(s.shiftDate).slice(0, 5)} — *${s.binName}*: ${s.householdLabel}`
      );
    }
    return lines.join("\n");
  }

  private async formatCensusStatus(group: CondoGroup): Promise<string> {
    const [summary, members] = await Promise.all([
      this.census.getCensusSummary(group.id),
      this.repo.listMembers(group.id),
    ]);
    const linkedHouseholdIds = new Set(
      members
        .filter(
          (m) =>
            Boolean(m.householdId) &&
            m.participates !== false &&
            m.censusStatus !== "exempt"
        )
        .map((m) => m.householdId!)
    );
    const householdList =
      summary.activeHouseholds.length > 0
        ? summary.activeHouseholds
            .map((h, i) => {
              const tag = linkedHouseholdIds.has(h.id) ? "" : " _(esterno al gruppo)_";
              return `${i + 1}. 🏠 *${h.label}*${tag}`;
            })
            .join("\n")
        : "_Nessun nucleo confermato ancora._";

    return (
      `📋 *Stato Censimento — ${group.name}*\n` +
      `• Confermati: *${summary.confirmed}* | Esentati: *${summary.exempt}* | In attesa: *${summary.pending}*\n\n` +
      `*Nuclei in rotazione (${summary.activeHouseholds.length}):*\n${householdList}\n\n` +
      `_Per aggiungere o rimuovere condomini non nel gruppo:_ \`/nuclei aggiungi <nome>\` · \`/nuclei rimuovi <nome>\``
    );
  }

  private async formatCalendarLinks(
    group: CondoGroup,
    now: Date = new Date()
  ): Promise<string> {
    const { webUrl, icsUrl } = await this.getCalendarUrls(group, now);
    return (
      `📅 *Calendario Completo — ${group.name}*\n\n` +
      `🌐 Vista Web & Stampa PDF (link firmato, valido 7 giorni):\n${webUrl}\n\n` +
      `📲 Abbonamento Google / Apple Calendar (.ics):\n${icsUrl}\n\n` +
      `_Per revocare i link precedenti e generarne di nuovi usa_ \`/calendario rigenera\` _nel gruppo._`
    );
  }

  private async handleMarkDone(
    group: CondoGroup,
    externalUserId: string,
    now: Date
  ): Promise<string> {
    const member = await this.repo.getMemberByExternalUser(group.id, externalUserId);
    if (!member?.householdId) {
      return "ℹ️ Non risulti associato a un nucleo attivo.";
    }
    const { isoDate, hhmm } = getLocalDateTime(now, group.timezone);
    const updatedToday = await this.repo.markHouseholdShiftsCompleted(
      group.id,
      member.householdId,
      isoDate
    );
    if (updatedToday > 0) {
      return "✅ Ottimo lavoro! Ho segnato il turno di oggi come *completato*. Grazie!";
    }
    // Support Italian evening-before exposure (e.g. 19:00–21:00 for next morning pickup)
    const hour = Number(hhmm.slice(0, 2));
    if (hour >= 16) {
      const tomorrowIso = formatIsoDate(addDays(parseIsoDate(isoDate), 1));
      const updatedTomorrow = await this.repo.markHouseholdShiftsCompleted(
        group.id,
        member.householdId,
        tomorrowIso
      );
      if (updatedTomorrow > 0) {
        return `✅ Ottimo lavoro! Ho segnato il turno di domani (*${formatItalianDate(tomorrowIso)}*) come *completato*. Grazie!`;
      }
    }
    return "ℹ️ Non ci sono turni in sospeso oggi per il tuo nucleo.";
  }

  private async handleRequestStartCensus(
    group: CondoGroup,
    senderName: string,
    adapter: ChannelAdapter,
    now: Date,
    senderId?: string
  ): Promise<string | null> {
    const households = await this.repo.listHouseholds(group.id);
    const hasActiveConfig =
      group.onboardingState !== "census_in_progress" ||
      households.some((h) => h.participates);

    if (!hasActiveConfig) {
      await this.census.startGroupCensus({
        group,
        adapter,
        botName: await this.resolveBotName(group.channel, adapter),
      });
      return null;
    }

    const pending: PendingAction = {
      type: "restart_census",
      previousState: group.onboardingState,
      requestedBy: senderName,
      requestedByUserId: senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    const activeCount = households.filter((h) => h.participates).length;
    return (
      `⚠️ *Conferma riavvio censimento*\n\n` +
      `Il gruppo è già configurato (stato: *${group.onboardingState}*, nuclei attivi: *${activeCount}*). ` +
      `Riavviando il censimento i promemoria automatici resteranno in pausa finché non verrà completato.\n\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per riavviare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async regenerateActiveCalendarShifts(
    group: CondoGroup,
    now: Date
  ): Promise<{
    activeHouseholdsCount: number;
    shiftsGenerated: number;
    fromDateIso: string;
  }> {
    const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);
    const todayShifts = await this.repo.getShiftsOnDate(group.id, todayIso);
    const hasCompletedToday = todayShifts.some((s) => s.status === "completed");
    const fromDateIso = hasCompletedToday
      ? formatIsoDate(addDays(parseIsoDate(todayIso), 1))
      : todayIso;

    const [allHouseholds, rules, holidays] = await Promise.all([
      this.repo.listHouseholds(group.id),
      this.repo.listCollectionRules(group.id),
      this.repo.listHolidayOverrides(group.id),
    ]);
    const activeHouseholds = allHouseholds.filter((h) => h.participates);

    if (activeHouseholds.length === 0 || rules.length === 0) {
      await this.repo.replaceFutureShifts(group.id, fromDateIso, []);
      return {
        activeHouseholdsCount: activeHouseholds.length,
        shiftsGenerated: 0,
        fromDateIso,
      };
    }

    const currentWeekMonday = getMondayOfWeek(fromDateIso);
    const weeksCount = Math.max(16, activeHouseholds.length * 2);
    const generated = generateDeterministicShifts({
      groupId: group.id,
      households: activeHouseholds,
      rules,
      holidays,
      startMondayIso: currentWeekMonday,
      weeksCount,
    });
    const futureShifts = generated.filter((s) => s.shiftDate >= fromDateIso);
    await this.repo.replaceFutureShifts(group.id, fromDateIso, futureShifts);

    return {
      activeHouseholdsCount: activeHouseholds.length,
      shiftsGenerated: futureShifts.length,
      fromDateIso,
    };
  }

  private async handleCensusUpdateRequest(
    group: CondoGroup,
    member: GroupMember,
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date,
    isDm: boolean,
    senderHouseholdHint?: string | null
  ): Promise<string> {
    const trimmed = event.text.trim();
    const { parsed, errorReply } = await this.census.parseCensusReplyInput({
      group,
      member,
      text: trimmed,
      media: event.media,
    });
    if (!parsed || parsed.participates === null) {
      return (
        errorReply ??
        "❓ Scusami, non sono sicuro di aver capito: vuoi partecipare o essere rimosso dal calendario?"
      );
    }

    const participates: boolean = parsed.participates;
    let resolvedLabel =
      participates && !parsed.householdLabel && senderHouseholdHint
        ? senderHouseholdHint
        : parsed.householdLabel;
    if (participates && resolvedLabel) {
      const existingHouseholds = await this.repo.listHouseholds(group.id);
      const matched = this.findHouseholdByHint(
        existingHouseholds.filter((h) => h.participates),
        resolvedLabel
      );
      if (matched) {
        resolvedLabel = matched.label;
      }
    }
    const resolvedParsed =
      resolvedLabel !== parsed.householdLabel
        ? { ...parsed, householdLabel: resolvedLabel }
        : parsed;

    if (group.onboardingState === "census_in_progress") {
      const { replyText, censusCompleted } = await this.census.applyParsedCensusReply({
        group,
        member,
        parsed: resolvedParsed,
        mentionedUserIds: event.mentionedUserIds,
      });
      if (isDm && censusCompleted) {
        const summary = await this.census.getCensusSummary(group.id);
        await adapter.sendMessage({
          chatId: group.externalChatId,
          text:
            `🎉 *Censimento completato per ${group.name}!*\n` +
            `🏠 Nuclei attivi (${summary.activeHouseholds.length}): ${summary.activeHouseholds.map((h) => h.label).join(", ")}\n\n` +
            `📅 Ora invia qui la *foto o il PDF del calendario comunale* (o scrivi giorni e bidoni) citandomi!`,
        });
      }
      return replyText;
    }

    if (!participates && member.censusStatus === "exempt" && !member.householdId) {
      return `ℹ️ *${member.displayName}*, risulti già escluso dai turni del calendario.`;
    }

    const pending: PendingAction = {
      type: "census_update",
      memberId: member.id,
      externalUserId: member.externalUserId,
      displayName: member.displayName,
      parsed: {
        participates,
        householdLabel: resolvedParsed.householdLabel,
        sharedWithNames: resolvedParsed.sharedWithNames,
        isPrimaryContact: resolvedParsed.isPrimaryContact,
        notifyAllMembers: resolvedParsed.notifyAllMembers,
      },
      mentionedUserIds: event.mentionedUserIds ?? [],
      requestedBy: event.senderName,
      requestedByUserId: event.senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    if (!resolvedParsed.participates) {
      let householdWarning = "";
      if (member.householdId) {
        const [households, contacts] = await Promise.all([
          this.repo.listHouseholds(group.id),
          this.repo.getHouseholdContacts(member.householdId, group.id),
        ]);
        const label =
          households.find((h) => h.id === member.householdId)?.label ?? "il tuo nucleo";
        const othersActive = contacts.filter(
          (m) =>
            m.id !== member.id &&
            m.participates !== false &&
            m.censusStatus !== "exempt"
        );
        householdWarning =
          othersActive.length === 0
            ? `• Il nucleo *${label}* verrà rimosso dalla rotazione e i turni futuri saranno ricalcolati.\n`
            : `• Il nucleo *${label}* resterà attivo con: *${othersActive.map((m) => m.displayName).join(", ")}*.\n`;
      }
      return (
        `⚠️ *Conferma rimozione dal calendario*\n\n` +
        `• Membro: *${member.displayName}*\n` +
        householdWarning +
        `\n✅ Rispondi *"confermo"* (o */confermo*) per procedere, oppure *"annulla"* (o */annulla*) per annullare.`
      );
    }

    const detailLines: string[] = [`• Membro: *${member.displayName}*`];
    if (resolvedParsed.householdLabel) {
      detailLines.push(`• Nucleo: *${resolvedParsed.householdLabel}*`);
    }
    if (resolvedParsed.sharedWithNames.length > 0) {
      detailLines.push(`• Condiviso con: *${resolvedParsed.sharedWithNames.join(", ")}*`);
    }
    const regenNote =
      group.onboardingState === "active"
        ? "\n_Se ti colleghi a un nucleo già attivo il calendario resta invariato; altrimenti i turni futuri saranno ricalcolati._\n"
        : "\n";
    return (
      `⚠️ *Conferma aggiornamento partecipazione*\n\n` +
      detailLines.join("\n") +
      regenNote +
      `\n✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async handleConfirmPending(
    group: CondoGroup,
    adapter: ChannelAdapter,
    now: Date,
    isDm: boolean,
    senderId?: string,
    options?: { suppressGroupEcho?: boolean }
  ): Promise<string | null> {
    const shouldEchoToGroup =
      isDm && !(options?.suppressGroupEcho ?? Boolean(group.remindersMuted));
    const pendingAction = parsePendingAction(group.pendingActionJson);
    if (pendingAction) {
      if (isPendingActionExpired(pendingAction, now)) {
        await this.repo.updateGroupOnboarding(group.id, { pendingActionJson: null });
        return "⏳ La modifica in attesa è scaduta (limite 30 minuti) ed è stata annullata per sicurezza. Ripeti la richiesta se necessario.";
      }
      if (!isAuthorizedToResolvePendingAction(pendingAction, senderId)) {
        return `🔒 Solo *${pendingAction.requestedBy}* può confermare questa modifica personale.`;
      }
      if (pendingAction.type === "update_regulation") {
        const nextMunicipality = pendingAction.municipality ?? group.municipality;
        await this.repo.updateGroupOnboarding(group.id, {
          ...(pendingAction.municipality
            ? { municipality: pendingAction.municipality }
            : {}),
          wasteRulesText: pendingAction.wasteRulesText,
          pendingActionJson: null,
        });
        const reply =
          `✅ *Regolamento rifiuti aggiornato!*\n` +
          `🏛️ Comune: *${nextMunicipality ?? "Non specificato"}*\n` +
          `📄 Lunghezza salvata: *${pendingAction.wasteRulesText.length}* caratteri\n\n` +
          `Ora userò queste regole per rispondere alle domande su */dove* e in chat (il calendario turni non è stato modificato).`;
        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }

      if (pendingAction.type === "update_municipality") {
        await this.repo.updateGroupOnboarding(group.id, {
          municipality: pendingAction.municipality,
          pendingActionJson: null,
        });
        const reply = `✅ Comune aggiornato a *${pendingAction.municipality}*!`;
        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }

      if (pendingAction.type === "admin_staging_commands") {
        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
        });
        const [liveMembers, initialHouseholds] = await Promise.all([
          this.listOrderedAdminMembers(group.id),
          this.repo.listHouseholds(group.id),
        ]);
        const liveHouseholds: Household[] = [...initialHouseholds];
        const results: string[] = [];
        let sentGroupMessage = false;

        for (const op of pendingAction.operations) {
          if (op.kind === "create_household") {
            const normLabel = normalizeHouseholdName(op.label);
            const existing = liveHouseholds.find(
              (h) => normalizeHouseholdName(h.label) === normLabel
            );
            if (!existing) {
              const created = await this.repo.createHousehold({
                groupId: group.id,
                label: op.label,
                participates: op.participates,
              });
              liveHouseholds.push(created);
              results.push(
                `🏠 Nuovo nucleo *${created.label}* creato (${op.participates ? "attivo; i turni già importati restano invariati" : "non partecipante"}).`
              );
            } else {
              results.push(`ℹ️ Nucleo *${existing.label}* già presente.`);
            }
          } else if (op.kind === "link_member") {
            const targetHouseholdId =
              op.householdId ??
              liveHouseholds.find(
                (h) =>
                  normalizeHouseholdName(h.label) ===
                  normalizeHouseholdName(op.householdLabel)
              )?.id ??
              null;
            if (!targetHouseholdId) {
              results.push(
                `⚠️ Impossibile associare *${op.memberDisplay}*: nucleo *${op.householdLabel}* non trovato.`
              );
              continue;
            }
            const hasOtherPrimary = liveMembers.some(
              (m) =>
                m.id !== op.memberId &&
                m.householdId === targetHouseholdId &&
                m.isPrimaryContact
            );
            const isPrimaryContact = !hasOtherPrimary;
            await this.repo.assignMemberToHousehold({
              memberId: op.memberId,
              groupId: group.id,
              householdId: targetHouseholdId,
              participates: true,
              isPrimaryContact,
              censusStatus: "confirmed",
              ...(op.upgradeDisplayName ? { displayName: op.upgradeDisplayName } : {}),
            });
            const localIdx = liveMembers.findIndex((m) => m.id === op.memberId);
            if (localIdx >= 0) {
              liveMembers[localIdx] = {
                ...liveMembers[localIdx]!,
                householdId: targetHouseholdId,
                participates: true,
                isPrimaryContact,
                censusStatus: "confirmed",
                ...(op.upgradeDisplayName ? { displayName: op.upgradeDisplayName } : {}),
              };
            }
            results.push(
              `✅ *${op.memberDisplay}* associato al nucleo *${op.householdLabel}*${isPrimaryContact ? "" : " (secondo contatto)"}.`
            );
          } else if (op.kind === "exempt_member") {
            await this.repo.assignMemberToHousehold({
              memberId: op.memberId,
              groupId: group.id,
              householdId: null,
              participates: false,
              isPrimaryContact: false,
              censusStatus: "exempt",
            });
            const localIdx = liveMembers.findIndex((m) => m.id === op.memberId);
            if (localIdx >= 0) {
              liveMembers[localIdx] = {
                ...liveMembers[localIdx]!,
                householdId: null,
                participates: false,
                isPrimaryContact: false,
                censusStatus: "exempt",
              };
            }
            results.push(`🚫 *${op.memberDisplay}* segnato come esentato.`);
          } else if (op.kind === "unlink_member") {
            await this.repo.unlinkMember(op.memberId, group.id);
            const localIdx = liveMembers.findIndex((m) => m.id === op.memberId);
            if (localIdx >= 0) {
              liveMembers[localIdx] = {
                ...liveMembers[localIdx]!,
                householdId: null,
                participates: null,
                isPrimaryContact: false,
                censusStatus: "pending",
              };
            }
            results.push(
              `↩️ *${op.memberDisplay}* scollegato dal nucleo (stato *pending*).`
            );
          } else if (op.kind === "remove_member") {
            await this.repo.deleteMember(op.memberId, group.id);
            const localIdx = liveMembers.findIndex((m) => m.id === op.memberId);
            if (localIdx >= 0) {
              liveMembers.splice(localIdx, 1);
            }
            results.push(
              `🗑️ *${op.memberDisplay}* rimosso dall'elenco membri del gruppo.`
            );
          } else if (op.kind === "set_municipality") {
            await this.repo.updateGroupOnboarding(group.id, {
              municipality: op.municipality,
            });
            results.push(`🏛️ Comune aggiornato a *${op.municipality}*.`);
          } else if (op.kind === "mute_group") {
            await this.repo.updateGroupOnboarding(group.id, {
              remindersMuted: true,
            });
            results.push(`🔇 Gruppo *${group.name}* messo in modalità silenziosa.`);
          } else if (op.kind === "unmute_group") {
            await this.repo.updateGroupOnboarding(group.id, {
              remindersMuted: false,
            });
            results.push(
              `✅ Gruppo *${group.name}* attivato (risposte su citazione e promemoria attivi).`
            );
          } else if (op.kind === "send_group_welcome") {
            const sent = await adapter.sendMessage({
              chatId: group.externalChatId,
              text: op.messageText,
            });
            if (sent) {
              sentGroupMessage = true;
              results.push(`📣 Messaggio di benvenuto inviato in *${group.name}*.`);
            } else {
              results.push(
                `⚠️ Non sono riuscito a inviare il messaggio di benvenuto in *${group.name}*.`
              );
            }
          }
        }

        await this.recordAnalytics({
          eventType: "admin_auth",
          channel: group.channel,
          chatScope: "dm",
          rawUserId: senderId,
          rawGroupId: group.id,
          action: "silent_llm_commands_confirmed",
          status: "ok",
        });

        // Only append the silent disclaimer when no message was actually dispatched to the group.
        return sentGroupMessage
          ? results.join("\n")
          : `${results.join("\n")}\n_(Nessun messaggio inviato al gruppo.)_`;
      }

      if (pendingAction.type === "restart_census") {
        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
        });
        await this.census.startGroupCensus({
          group,
          adapter,
          botName: await this.resolveBotName(group.channel, adapter),
        });
        return isDm ? "✅ Censimento riavviato nel gruppo!" : null;
      }

      if (pendingAction.type === "census_update") {
        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
        });
        const targetMember = await this.repo.getMemberByExternalUser(
          group.id,
          pendingAction.externalUserId
        );
        if (!targetMember) {
          return "⚠️ Membro non trovato nel gruppo.";
        }
        const activeBefore = (await this.repo.listHouseholds(group.id))
          .filter((h) => h.participates)
          .map((h) => h.id)
          .sort()
          .join(",");
        const applied = await this.census.applyParsedCensusReply({
          group,
          member: targetMember,
          parsed: {
            understood: true,
            participates: pendingAction.parsed.participates,
            householdLabel: pendingAction.parsed.householdLabel,
            sharedWithNames: pendingAction.parsed.sharedWithNames,
            isPrimaryContact: pendingAction.parsed.isPrimaryContact,
            notifyAllMembers: pendingAction.parsed.notifyAllMembers,
            clarificationQuestion: null,
          },
          mentionedUserIds: pendingAction.mentionedUserIds,
        });
        const activeAfter = (await this.repo.listHouseholds(group.id))
          .filter((h) => h.participates)
          .map((h) => h.id)
          .sort()
          .join(",");

        let calendarNote = "";
        if (group.onboardingState === "active") {
          if (activeBefore === activeAfter) {
            calendarNote =
              "\n\n📅 Il calendario esistente resta invariato (nessun turno duplicato o ricalcolato).";
          } else {
            const regen = await this.regenerateActiveCalendarShifts(group, now);
            if (regen.activeHouseholdsCount === 0) {
              calendarNote =
                `\n\n⚠️ Al momento non ci sono più nuclei attivi in rotazione: i turni futuri sono stati rimossi finché qualcuno non parteciperà di nuovo (es. scrivendo *"partecipo"*).`;
            } else if (regen.shiftsGenerated > 0) {
              const { webUrl } = await this.getCalendarUrls(group, now);
              calendarNote =
                `\n\n📅 Calendario ricalcolato dal *${formatItalianDate(regen.fromDateIso)}* su *${regen.activeHouseholdsCount}* nuclei attivi (*${regen.shiftsGenerated}* turni futuri).\n` +
                `🌐 ${webUrl}`;
            }
          }
        }

        const reply = applied.replyText + calendarNote;
        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }

      if (pendingAction.type === "modify_shift") {
        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
        });

        let linkNote = "";
        if (pendingAction.linkMember) {
          await this.repo.assignMemberToHousehold({
            memberId: pendingAction.linkMember.memberId,
            householdId: pendingAction.linkMember.householdId,
            participates: true,
            isPrimaryContact: true,
            censusStatus: "confirmed",
          });
          linkNote = `\n🔗 Account *${pendingAction.linkMember.displayName}* collegato al nucleo *${pendingAction.linkMember.householdLabel}* (nessun turno duplicato).`;
        }

        const { webUrl } = await this.getCalendarUrls(group, now);
        let reply: string;
        if (pendingAction.mode === "swap" && pendingAction.requesterWeekStart) {
          await this.repo.applyDirectSwap({
            groupId: group.id,
            householdAId: pendingAction.requesterHouseholdId,
            weekAStart: pendingAction.requesterWeekStart,
            householdBId: pendingAction.targetHouseholdId,
            weekBStart: pendingAction.targetWeekStart,
            note: `Scambio ${pendingAction.requesterHouseholdLabel} ⇄ ${pendingAction.targetHouseholdLabel}`,
          });
          reply =
            `✅ *Scambio turno confermato!*\n` +
            `• *${pendingAction.requesterHouseholdLabel}* (sett. *${formatItalianDate(pendingAction.requesterWeekStart)}*) ⇄ *${pendingAction.targetHouseholdLabel}* (sett. *${formatItalianDate(pendingAction.targetWeekStart)}*)\n` +
            `📅 ${pendingAction.shiftSummary}${linkNote}\n\n` +
            `🌐 ${webUrl}`;
        } else {
          const updated = await this.repo.reassignWeekShifts({
            groupId: group.id,
            fromHouseholdId: pendingAction.targetHouseholdId,
            toHouseholdId: pendingAction.requesterHouseholdId,
            weekStart: pendingAction.targetWeekStart,
            note: `Al posto di ${pendingAction.targetHouseholdLabel}`,
          });
          reply =
            `✅ *Turno aggiornato!*\n` +
            `• *${pendingAction.targetHouseholdLabel}* → *${pendingAction.requesterHouseholdLabel}* (${updated} turni aggiornati)\n` +
            `📅 ${pendingAction.shiftSummary}${linkNote}\n\n` +
            `🌐 ${webUrl}`;
        }

        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }

      if (pendingAction.type === "manage_household") {
        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
        });

        let headerReply: string;
        if (pendingAction.action === "add") {
          if (pendingAction.householdId) {
            await this.repo.setHouseholdParticipates(pendingAction.householdId, true, group.id);
            headerReply =
              `✅ Nucleo *${pendingAction.label}* riattivato nella rotazione!\n` +
              `_(Se è esterno al gruppo non riceverà tag nei promemoria, ma comparirà in calendario web/PDF e .ics.)_`;
          } else {
            await this.repo.createHousehold({
              groupId: group.id,
              label: pendingAction.label,
              participates: true,
            });
            headerReply =
              `✅ Nucleo esterno *${pendingAction.label}* aggiunto alla rotazione!\n` +
              `_(Non collegato a un account nel gruppo: niente tag nei promemoria, visibile su calendario web/PDF e .ics.)_`;
          }
        } else {
          if (!pendingAction.householdId) {
            return "⚠️ Nucleo non trovato.";
          }
          const linkedContacts = await this.repo.getHouseholdContacts(
            pendingAction.householdId,
            group.id
          );
          for (const contact of linkedContacts) {
            await this.repo.assignMemberToHousehold({
              memberId: contact.id,
              householdId: null,
              participates: false,
              isPrimaryContact: false,
              censusStatus: "exempt",
            });
          }
          await this.repo.setHouseholdParticipates(pendingAction.householdId, false, group.id);
          headerReply = `✅ Nucleo *${pendingAction.label}* rimosso dalla rotazione (lo storico turni resta invariato).`;
        }

        let calendarNote = "";
        if (group.onboardingState === "active") {
          const regen = await this.regenerateActiveCalendarShifts(group, now);
          if (regen.activeHouseholdsCount === 0) {
            calendarNote =
              `\n\n⚠️ Al momento non ci sono più nuclei attivi in rotazione: i turni futuri sono stati rimossi finché qualcuno non parteciperà di nuovo.`;
          } else if (regen.shiftsGenerated > 0) {
            const { webUrl } = await this.getCalendarUrls(group, now);
            calendarNote =
              `\n\n📅 Calendario ricalcolato dal *${formatItalianDate(regen.fromDateIso)}* su *${regen.activeHouseholdsCount}* nuclei attivi (*${regen.shiftsGenerated}* turni futuri).\n` +
              `🌐 ${webUrl}`;
          }
        }

        const reply = headerReply + calendarNote;
        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }

      if (pendingAction.type === "import_calendar") {
        const calendar = pendingAction.calendar;
        const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);

        await this.repo.updateGroupOnboarding(group.id, {
          pendingActionJson: null,
          pendingScheduleJson: null,
        });

        const existingHouseholds = await this.repo.listHouseholds(group.id);
        const existingByNorm = new Map(
          existingHouseholds.map((h) => [normalizeHouseholdName(h.label), h])
        );

        const resolvedByNorm = new Map<string, Household>();
        const importedHouseholds: Household[] = [];
        for (let idx = 0; idx < calendar.households.length; idx++) {
          const label = calendar.households[idx]!;
          const norm = normalizeHouseholdName(label);
          const existing = existingByNorm.get(norm);
          if (existing) {
            if (!existing.participates) {
              await this.repo.setHouseholdParticipates(existing.id, true, group.id);
            }
            if (existing.rotationOrder !== idx) {
              await this.repo.updateHouseholdRotationOrder(existing.id, idx, group.id);
            }
            const updated: Household = {
              ...existing,
              participates: true,
              rotationOrder: idx,
            };
            resolvedByNorm.set(norm, updated);
            importedHouseholds.push(updated);
          } else {
            const created = await this.repo.createHousehold({
              groupId: group.id,
              label,
              participates: true,
              rotationOrder: idx,
            });
            resolvedByNorm.set(norm, created);
            importedHouseholds.push(created);
          }
        }

        // Deactivate (never delete) previously active households absent from the imported calendar
        for (const h of existingHouseholds) {
          if (h.participates && !resolvedByNorm.has(normalizeHouseholdName(h.label))) {
            await this.repo.setHouseholdParticipates(h.id, false, group.id);
          }
        }

        // Auto-link matched group members to their imported households (preserves history & zero duplicate shifts)
        for (const link of pendingAction.memberLinks ?? []) {
          const hh = resolvedByNorm.get(normalizeHouseholdName(link.householdLabel));
          if (!hh) continue;
          await this.repo.assignMemberToHousehold({
            memberId: link.memberId,
            householdId: hh.id,
            participates: true,
            isPrimaryContact: link.isPrimaryContact,
            censusStatus: "confirmed",
          });
        }

        if (calendar.rules.length > 0) {
          await this.repo.replaceMunicipalSchedule(
            group.id,
            calendar.rules,
            calendar.holidays
          );
        }
        const [activeRules, activeHolidays] = await Promise.all([
          this.repo.listCollectionRules(group.id),
          this.repo.listHolidayOverrides(group.id),
        ]);

        const mappedWeekly = calendar.weeklyAssignments
          .map((w) => {
            const hh = resolvedByNorm.get(normalizeHouseholdName(w.householdLabel));
            if (!hh) return null;
            return {
              weekStartDate: w.weekStartDate,
              householdId: hh.id,
              note: w.note ?? null,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        const weeklyShifts = expandWeeklyAssignmentsToShifts({
          groupId: group.id,
          weeklyAssignments: mappedWeekly,
          rules: activeRules,
          holidays: activeHolidays,
        });

        const merged = new Map<string, Omit<Shift, "id">>();
        for (const s of weeklyShifts) {
          merged.set(`${s.shiftDate}::${normalizeBinToken(s.binName)}`, s);
        }
        for (const es of calendar.explicitShifts) {
          const hh = resolvedByNorm.get(normalizeHouseholdName(es.householdLabel));
          if (!hh) continue;
          const shift: Omit<Shift, "id"> = {
            groupId: group.id,
            shiftDate: es.shiftDate,
            binName: es.binName,
            householdId: hh.id,
            status: "scheduled",
            note: es.note ?? null,
          };
          merged.set(`${shift.shiftDate}::${normalizeBinToken(shift.binName)}`, shift);
        }

        let finalShifts = Array.from(merged.values()).sort(
          (a, b) =>
            a.shiftDate.localeCompare(b.shiftDate) || a.binName.localeCompare(b.binName)
        );

        if (
          finalShifts.length === 0 &&
          activeRules.length > 0 &&
          importedHouseholds.length > 0
        ) {
          const startMondayIso = getNextMonday(todayIso, true);
          const weeksCount = Math.max(16, importedHouseholds.length * 2);
          finalShifts = generateDeterministicShifts({
            groupId: group.id,
            households: importedHouseholds,
            rules: activeRules,
            holidays: activeHolidays,
            startMondayIso,
            weeksCount,
          });
        }

        const replaceFromDate =
          finalShifts.length > 0 && finalShifts[0]!.shiftDate < todayIso
            ? finalShifts[0]!.shiftDate
            : todayIso;
        await this.repo.replaceFutureShifts(group.id, replaceFromDate, finalShifts);

        const isGenericMunicipality = (val: string | null | undefined): boolean =>
          !val || /^(non specificato|comune|sconosciuto)$/i.test(val.trim());
        const nextMunicipality = !isGenericMunicipality(calendar.municipality)
          ? calendar.municipality
          : group.municipality;

        await this.repo.updateGroupOnboarding(group.id, {
          onboardingState: "active",
          pendingActionJson: null,
          pendingScheduleJson: null,
          ...(nextMunicipality !== group.municipality
            ? { municipality: nextMunicipality }
            : {}),
        });

        const contactsByHh = await this.repo.getHouseholdContactsForGroup(group.id);
        let linkedHouseholdsCount = 0;
        for (const hh of importedHouseholds) {
          if ((contactsByHh.get(hh.id)?.length ?? 0) > 0) {
            linkedHouseholdsCount++;
          }
        }
        const externalHouseholdsCount = importedHouseholds.length - linkedHouseholdsCount;

        const { webUrl, icsUrl } = await this.getCalendarUrls(group, now);
        const rangeInfo =
          finalShifts.length > 0
            ? `dal *${formatItalianDate(finalShifts[0]!.shiftDate)}* al *${formatItalianDate(finalShifts[finalShifts.length - 1]!.shiftDate)}*`
            : "nessun turno";

        const reply =
          `🎉 *Calendario esistente importato per ${group.name}!*\n\n` +
          (nextMunicipality ? `🏛️ Comune: *${nextMunicipality}*\n` : "") +
          `🏠 Nuclei attivi in ordine (*${importedHouseholds.length}*): ${importedHouseholds.map((h) => h.label).join(", ")}\n` +
          `🔗 Nuclei collegati nel gruppo: *${linkedHouseholdsCount}* · Esterni: *${externalHouseholdsCount}*\n` +
          `📅 Turni salvati: *${finalShifts.length}* (${rangeInfo})\n\n` +
          `🌐 *Calendario Web / Stampa PDF:* ${webUrl}\n` +
          `📲 *Abbonamento Google/Apple Calendar (.ics):* ${icsUrl}\n\n` +
          `_Se un condomino esterno entra nel gruppo in futuro, gli basterà scrivere "partecipo come <Nome>" per collegarsi al suo nucleo senza duplicare turni._` +
          (group.remindersMuted
            ? `\n\n🔇 _Il gruppo è ancora in modalità silenziosa (zero messaggi inviati, promemoria in pausa). Controlla pure il link web qui sopra e scrivi */attiva* quando vuoi attivare il bot nel gruppo._`
            : "");

        if (shouldEchoToGroup) {
          await adapter.sendMessage({ chatId: group.externalChatId, text: reply });
        }
        return reply;
      }
    }

    if (group.pendingScheduleJson) {
      const confirmReply = await this.onboarding.confirmAndGenerateCalendar({
        group,
        publicBaseUrl: this.cfg.publicBaseUrl,
        calendarSigningSecret: this.cfg.calendarSigningSecret,
        now,
      });
      if (shouldEchoToGroup) {
        await adapter.sendMessage({
          chatId: group.externalChatId,
          text: confirmReply,
        });
      }
      return confirmReply;
    }

    return "ℹ️ Non c'è nessuna modifica in attesa di conferma.";
  }

  private findHouseholdByHint(
    households: Household[],
    hint: string | null | undefined,
    excludeId?: string | null
  ): Household | null {
    const norm = normalizeHouseholdName(hint ?? "");
    if (!norm) return null;
    const pool = excludeId ? households.filter((h) => h.id !== excludeId) : households;
    const exact = pool.find((h) => normalizeHouseholdName(h.label) === norm);
    if (exact) return exact;
    const subMatches = pool.filter((h) => {
      const hNorm = normalizeHouseholdName(h.label);
      return hNorm.includes(norm) || (hNorm.length >= 3 && norm.includes(hNorm));
    });
    return subMatches.length === 1 ? subMatches[0]! : null;
  }

  private detectSenderHouseholdFromText(
    rawText: string,
    activeHouseholds: Household[],
    excludeId?: string | null
  ): Household | null {
    const normText = normalizeHouseholdName(rawText);
    if (!normText) return null;
    const pool = excludeId
      ? activeHouseholds.filter((h) => h.id !== excludeId)
      : activeHouseholds;
    const matched = pool.filter((h) => {
      const label = normalizeHouseholdName(h.label);
      if (label.length < 3) return false;
      const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `(?:\\b${esc}\\s+sono\\s+io\\b|\\bio\\s+sono\\s+${esc}\\b|\\bsono\\s+${esc}\\b|\\bpartecipo\\s+come\\s+${esc}\\b|\\(\\s*${esc}\\s*\\))`,
        "i"
      );
      return re.test(normText);
    });
    return matched.length === 1 ? matched[0]! : null;
  }

  private formatWeekShiftSummary(
    shifts: Array<{ shiftDate: string; binName: string }>
  ): string {
    return shifts
      .map((s) => {
        const wd = (ITALIAN_WEEKDAYS[getIsoWeekday(parseIsoDate(s.shiftDate))] ?? "").slice(0, 3);
        return `${wd} ${formatItalianDate(s.shiftDate).slice(0, 5)} ${s.binName}`;
      })
      .join(", ");
  }

  private async handleSwapOrTakeoverRequest(params: {
    group: CondoGroup;
    member: GroupMember;
    rawText: string;
    targetHouseholdHint?: string | null;
    senderHouseholdHint?: string | null;
    swapMode?: "swap" | "takeover" | null;
    now: Date;
  }): Promise<string> {
    const { isoDate: todayIso } = getLocalDateTime(params.now, params.group.timezone);
    const [households, allMembers, upcoming] = await Promise.all([
      this.repo.listHouseholds(params.group.id),
      this.repo.listMembers(params.group.id),
      this.repo.listUpcomingShifts(params.group.id, todayIso, 100),
    ]);
    const activeHouseholds = households.filter((h) => h.participates);
    const targetHousehold = params.targetHouseholdHint
      ? this.findHouseholdByHint(activeHouseholds, params.targetHouseholdHint)
      : null;

    let requesterHousehold: Household | null = null;
    let linkMember: {
      memberId: string;
      displayName: string;
      householdId: string;
      householdLabel: string;
    } | null = null;

    const hintedSender =
      this.findHouseholdByHint(
        activeHouseholds,
        params.senderHouseholdHint,
        targetHousehold?.id
      ) ??
      this.detectSenderHouseholdFromText(
        params.rawText,
        activeHouseholds,
        targetHousehold?.id
      );

    if (hintedSender) {
      requesterHousehold = hintedSender;
      if (params.member.householdId !== hintedSender.id) {
        linkMember = {
          memberId: params.member.id,
          displayName: params.member.displayName,
          householdId: hintedSender.id,
          householdLabel: hintedSender.label,
        };
      }
    } else if (params.member.householdId) {
      requesterHousehold =
        activeHouseholds.find((h) => h.id === params.member.householdId) ?? null;
    }

    if (!requesterHousehold) {
      return (
        `⚠️ Non risulti collegato a nessun nucleo attivo del calendario.\n` +
        `Scrivi ad esempio *"partecipo come <Tuo Nome>"* oppure *"<Tuo Nome> sono io"* per collegarti al tuo nucleo.`
      );
    }

    const inGroupHouseholdIds = new Set(
      allMembers
        .filter(
          (m) =>
            Boolean(m.householdId) &&
            m.participates !== false &&
            m.censusStatus !== "exempt"
        )
        .map((m) => m.householdId!)
    );

    const reqNext = upcoming.find(
      (s) => s.householdId === requesterHousehold!.id && s.status === "scheduled"
    );

    const isTakeover =
      params.swapMode === "takeover" ||
      /\b(al\s+posto\s+di|sostituisc\w*|faccio\s+io\s+il\s+turno\s+di|copro\s+il\s+turno\s+di)\b/i.test(
        params.rawText
      );

    let targetShift = targetHousehold
      ? upcoming.find(
          (s) => s.householdId === targetHousehold.id && s.status === "scheduled"
        )
      : undefined;

    if (targetHousehold && !targetShift) {
      return `ℹ️ *${targetHousehold.label}* non ha turni futuri programmati in calendario da scambiare o sostituire.`;
    }
    if (!targetHousehold && params.targetHouseholdHint) {
      return `ℹ️ Non ho trovato nessun nucleo attivo corrispondente a *${params.targetHouseholdHint}*.`;
    }
    if (!targetShift) {
      if (reqNext && !linkMember && !isTakeover) {
        return this.swaps.proposeSwap({
          group: params.group,
          requester: params.member,
          targetHouseholdHint: null,
          now: params.now,
        });
      }
      return `ℹ️ Indica con quale condomino vuoi scambiare o quale turno vuoi sostituire (es. *"al posto di Luca Bianchi"*).`;
    }

    if (targetShift.householdId === requesterHousehold.id) {
      return `ℹ️ Quel turno è già assegnato al nucleo *${requesterHousehold.label}*.`;
    }

    // Case 1: Standard in-group peer swap (both have upcoming shifts, no takeover, no pending account link)
    if (
      reqNext &&
      !isTakeover &&
      inGroupHouseholdIds.has(targetShift.householdId) &&
      !linkMember
    ) {
      return this.swaps.proposeSwap({
        group: params.group,
        requester: params.member,
        targetHouseholdHint: targetShift.householdLabel,
        now: params.now,
      });
    }

    const targetWeekStart = getMondayOfWeek(targetShift.shiftDate);
    const targetWeekEnd = formatIsoDate(addDays(parseIsoDate(targetWeekStart), 6));
    const targetWeekShifts = upcoming.filter(
      (s) =>
        s.householdId === targetShift!.householdId &&
        s.status === "scheduled" &&
        s.shiftDate >= targetWeekStart &&
        s.shiftDate <= targetWeekEnd
    );
    const targetSummary = this.formatWeekShiftSummary(
      targetWeekShifts.length > 0 ? targetWeekShifts : [targetShift]
    );
    const linkWarning = linkMember
      ? `\n🔗 Collegherò anche il tuo account (*${linkMember.displayName}*) al nucleo *${linkMember.householdLabel}* (senza duplicare turni).`
      : "";

    // Case 2: Confirmed two-way swap (external target household or simultaneous account link)
    if (reqNext && !isTakeover) {
      const reqWeekStart = getMondayOfWeek(reqNext.shiftDate);
      const reqWeekEnd = formatIsoDate(addDays(parseIsoDate(reqWeekStart), 6));
      const reqWeekShifts = upcoming.filter(
        (s) =>
          s.householdId === requesterHousehold!.id &&
          s.status === "scheduled" &&
          s.shiftDate >= reqWeekStart &&
          s.shiftDate <= reqWeekEnd
      );
      const reqSummary = this.formatWeekShiftSummary(
        reqWeekShifts.length > 0 ? reqWeekShifts : [reqNext]
      );
      const shiftSummary = `${requesterHousehold.label}: ${reqSummary} ⇄ ${targetShift.householdLabel}: ${targetSummary}`;

      const pending: PendingAction = {
        type: "modify_shift",
        mode: "swap",
        requesterHouseholdId: requesterHousehold.id,
        requesterHouseholdLabel: requesterHousehold.label,
        requesterWeekStart: reqWeekStart,
        targetHouseholdId: targetShift.householdId,
        targetHouseholdLabel: targetShift.householdLabel,
        targetWeekStart,
        shiftSummary,
        linkMember,
        requestedBy: params.member.displayName,
        requestedByUserId: params.member.externalUserId,
        createdAtIso: params.now.toISOString(),
      };
      await this.repo.updateGroupOnboarding(params.group.id, {
        pendingActionJson: JSON.stringify(pending),
      });

      const externalNote = !inGroupHouseholdIds.has(targetShift.householdId)
        ? `\n_(*${targetShift.householdLabel}* è un nucleo esterno al gruppo: confermi tu lo scambio diretto.)_`
        : "";
      return (
        `⚠️ *Conferma scambio turno*\n\n` +
        `• *${requesterHousehold.label}* (sett. *${formatItalianDate(reqWeekStart)}*): ${reqSummary}\n` +
        `⇄\n` +
        `• *${targetShift.householdLabel}* (sett. *${formatItalianDate(targetWeekStart)}*): ${targetSummary}${externalNote}${linkWarning}\n\n` +
        `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
      );
    }

    // Case 3: Confirmed one-way takeover / substitution (explicit takeover or requester has no upcoming shift)
    const pending: PendingAction = {
      type: "modify_shift",
      mode: "reassign_week",
      requesterHouseholdId: requesterHousehold.id,
      requesterHouseholdLabel: requesterHousehold.label,
      requesterWeekStart: null,
      targetHouseholdId: targetShift.householdId,
      targetHouseholdLabel: targetShift.householdLabel,
      targetWeekStart,
      shiftSummary: targetSummary,
      linkMember,
      requestedBy: params.member.displayName,
      requestedByUserId: params.member.externalUserId,
      createdAtIso: params.now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(params.group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    const pastCycleNote =
      !reqNext && !isTakeover
        ? `\n_Nota: *${requesterHousehold.label}* non ha altri turni futuri nel calendario attuale, quindi riassegnerò a *${requesterHousehold.label}* la settimana di *${targetShift.householdLabel}*._`
        : "";
    return (
      `⚠️ *Conferma modifica turno*\n\n` +
      `• Settimana del *${formatItalianDate(targetWeekStart)}*: ${targetSummary}\n` +
      `• 🏠 *${targetShift.householdLabel}* → *${requesterHousehold.label}*${pastCycleNote}${linkWarning}\n\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async handleManageExternalHousehold(
    group: CondoGroup,
    action: "add" | "remove",
    rawLabel: string,
    senderName: string,
    now: Date,
    senderId?: string
  ): Promise<string> {
    const cleaned = rawLabel
      .replace(/^["'“”«»]+|["'“”«»]+$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);

    if (!cleaned) {
      return action === "add"
        ? "ℹ️ Indica il nome del nucleo o condomino da aggiungere.\nEsempio: */nuclei aggiungi Famiglia Rossi (Int. 3)*"
        : "ℹ️ Indica il nome del nucleo da rimuovere.\nEsempio: */nuclei rimuovi Famiglia Rossi*";
    }

    const households = await this.repo.listHouseholds(group.id);
    const norm = normalizeHouseholdName(cleaned);

    if (action === "add") {
      const existing = households.find(
        (h) => normalizeHouseholdName(h.label) === norm
      );
      if (existing && existing.participates) {
        return `ℹ️ Il nucleo *${existing.label}* è già attivo nella rotazione.`;
      }

      const pending: PendingAction = {
        type: "manage_household",
        action: "add",
        label: existing ? existing.label : cleaned,
        householdId: existing ? existing.id : null,
        requestedBy: senderName,
        requestedByUserId: senderId,
        createdAtIso: now.toISOString(),
      };
      await this.repo.updateGroupOnboarding(group.id, {
        pendingActionJson: JSON.stringify(pending),
      });

      const reactivateNote = existing
        ? "\n_Verrà riattivato il nucleo già presente nello storico (senza duplicati)._"
        : "\n_Nucleo esterno non collegato a un account nel gruppo: non riceverà tag nei promemoria, ma sarà visibile nel calendario web/PDF e nel feed .ics._";
      const regenNote =
        group.onboardingState === "active"
          ? "\n_Confermando i turni futuri verranno ricalcolati automaticamente._"
          : "";
      return (
        `⚠️ *Conferma aggiunta nucleo esterno*\n\n` +
        `• Nucleo: *${pending.label}*${reactivateNote}${regenNote}\n\n` +
        `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
      );
    }

    // Remove flow
    const active = households.filter((h) => h.participates);
    const exactMatch = active.find(
      (h) => normalizeHouseholdName(h.label) === norm
    );
    const matches = exactMatch
      ? [exactMatch]
      : active.filter((h) => normalizeHouseholdName(h.label).includes(norm));

    if (matches.length === 0) {
      const activeList =
        active.length > 0
          ? `\n\nNuclei attivi: ${active.map((h) => `*${h.label}*`).join(", ")}`
          : "";
      return `ℹ️ Non ho trovato nessun nucleo attivo corrispondente a *${cleaned}*.${activeList}`;
    }

    if (matches.length > 1) {
      return (
        `❓ Ho trovato più nuclei compatibili con *${cleaned}*: ` +
        `${matches.map((h) => `*${h.label}*`).join(", ")}.\n` +
        `Riprova indicando il nome esatto (es. */nuclei rimuovi ${matches[0]!.label}*).`
      );
    }

    const target = matches[0]!;
    const contacts = await this.repo.getHouseholdContacts(target.id, group.id);
    const activeContacts = contacts.filter(
      (m) => m.participates !== false && m.censusStatus !== "exempt"
    );

    const pending: PendingAction = {
      type: "manage_household",
      action: "remove",
      label: target.label,
      householdId: target.id,
      requestedBy: senderName,
      requestedByUserId: senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    const memberNote =
      activeContacts.length > 0
        ? `\n• Membri del gruppo collegati che saranno esentati: *${activeContacts.map((m) => m.displayName).join(", ")}*`
        : "\n• Tipo: nucleo esterno al gruppo";
    const regenNote =
      group.onboardingState === "active"
        ? "\n_Confermando i turni futuri verranno ricalcolati automaticamente (lo storico resta invariato)._"
        : "";
    return (
      `⚠️ *Conferma rimozione nucleo dal calendario*\n\n` +
      `• Nucleo: *${target.label}*${memberNote}${regenNote}\n\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per procedere, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async handleImportExistingCalendar(
    group: CondoGroup,
    text: string,
    senderName: string,
    now: Date,
    media?: MediaAttachment,
    senderId?: string,
    stagingMeta?: StagingPendingMeta
  ): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed && !media) {
      return (
        `📥 *Importa il tuo calendario attuale*\n\n` +
        `Inviami una *foto*, un *PDF* oppure incolla il testo del calendario già esistente dopo \`/importa\` (o in linguaggio naturale). Creerò automaticamente come nuclei esterni anche i condomini non presenti nel gruppo e copierò le assegnazioni *così come sono*, sempre previa conferma.\n\n` +
        `*Esempio per date:*\n` +
        `\`/importa\n05/01 Umido - Famiglia Rossi\n08/01 Plastica - Sig. Bianchi\`\n\n` +
        `*Esempio settimanale:*\n` +
        `\`/importa\nDal 05/01 al 11/01: Famiglia Rossi\nDal 12/01 al 18/01: Sig. Bianchi\``
      );
    }

    if (!this.llm.isConfigured) {
      return "⚠️ Assistente AI per l'importazione automatica temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
    }

    const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);
    const existingRules = await this.repo.listCollectionRules(group.id);
    const existingRulesSummary = existingRules.map(formatCollectionRuleCompact);

    let extracted: ExtractedExistingCalendar;
    try {
      extracted = await this.llm.extractExistingCalendar({
        messageText: trimmed,
        currentYear: Number(todayIso.slice(0, 4)),
        todayIso,
        existingRulesSummary,
        media,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: "import_existing_calendar_failed",
          error_code: sanitizeErrorCode(err),
        })
      );
      const isTimeout =
        (err instanceof Error &&
          (err.name === "TimeoutError" || err.name === "AbortError")) ||
        /timeout|aborted/i.test(msg);
      if (isTimeout) {
        return "⏱️ Il modello AI gratuito ha impiegato troppo tempo a leggere il calendario. Riprova tra qualche secondo (oppure incolla il testo dopo `/importa`)!";
      }
      if (msg.includes("HTTP 429")) {
        return "⚠️ Limite temporaneo del modello AI raggiunto (429). Riprova tra un minuto.";
      }
      return (
        "⚠️ Non sono riuscito a leggere in modo affidabile il calendario inviato.\n" +
        "Assicurati che contenga almeno i *nomi dei nuclei/condomini* e le *date o settimane* (foto nitida, PDF leggibile o elenco testuale) e riprova!"
      );
    }

    const [existingHouseholds, groupMembers] = await Promise.all([
      this.repo.listHouseholds(group.id),
      this.repo.listMembers(group.id),
    ]);
    const { links: memberLinks, unmatchedPhones } = extractHouseholdMemberLinksFromText({
      text: trimmed,
      households: extracted.households,
      members: groupMembers,
    });
    const linksCountByNorm = new Map<string, number>();
    for (const link of memberLinks) {
      const n = normalizeHouseholdName(link.householdLabel);
      linksCountByNorm.set(n, (linksCountByNorm.get(n) ?? 0) + 1);
    }
    const existingLinkedByHouseholdId = new Map<string, number>();
    for (const m of groupMembers) {
      if (m.householdId && m.participates !== false && m.censusStatus !== "exempt") {
        existingLinkedByHouseholdId.set(
          m.householdId,
          (existingLinkedByHouseholdId.get(m.householdId) ?? 0) + 1
        );
      }
    }

    const existingByNorm = new Map(
      existingHouseholds.map((h) => [normalizeHouseholdName(h.label), h])
    );
    const importedNorms = new Set(extracted.households.map(normalizeHouseholdName));

    const householdLines = extracted.households.map((label, idx) => {
      const norm = normalizeHouseholdName(label);
      const match = existingByNorm.get(norm);
      const matchedCount = linksCountByNorm.get(norm) ?? 0;
      const existingLinked = match ? (existingLinkedByHouseholdId.get(match.id) ?? 0) : 0;
      let badge: string;
      if (matchedCount > 1) {
        badge = ` _(collegati ${matchedCount} membri del gruppo ✅)_`;
      } else if (matchedCount === 1) {
        badge = " _(collegato al gruppo ✅)_";
      } else if (match && existingLinked > 0) {
        badge = match.participates
          ? " _(già collegato al gruppo ✅)_"
          : " _(riattivato, collegato al gruppo ✅)_";
      } else if (match) {
        badge = match.participates
          ? " _(esterno al gruppo)_"
          : " _(riattivato, esterno al gruppo)_";
      } else {
        badge = " _(nuovo, esterno al gruppo)_";
      }
      return `${idx + 1}. *${label}*${badge}`;
    });

    const removedActive = existingHouseholds.filter(
      (h) => h.participates && !importedNorms.has(normalizeHouseholdName(h.label))
    );
    const removedNote =
      removedActive.length > 0
        ? `\n\nℹ️ Verranno disattivati dalla rotazione (storico intatto): ${removedActive.map((h) => `*${h.label}*`).join(", ")}`
        : "";
    const unmatchedNote =
      unmatchedPhones > 0
        ? `\n\n⚠️ *${unmatchedPhones}* numero/i indicato/i non corrisponde ai membri attuali del gruppo: i relativi nuclei resteranno esterni.`
        : "";

    const previewItems: string[] = [];
    for (const s of extracted.explicitShifts) {
      if (previewItems.length >= 6) break;
      previewItems.push(
        `• ${formatItalianDate(s.shiftDate)} — *${s.binName}*: ${s.householdLabel}`
      );
    }
    for (const w of extracted.weeklyAssignments) {
      if (previewItems.length >= 6) break;
      previewItems.push(
        `• Settimana del ${formatItalianDate(getMondayOfWeek(w.weekStartDate))}: *${w.householdLabel}*`
      );
    }

    const allDates = [
      ...extracted.explicitShifts.map((s) => s.shiftDate),
      ...extracted.weeklyAssignments.map((w) => getMondayOfWeek(w.weekStartDate)),
    ].sort();
    const rangeLine =
      allDates.length > 0
        ? `dal *${formatItalianDate(allDates[0]!)}* al *${formatItalianDate(allDates[allDates.length - 1]!)}*`
        : "da definire";

    const rulesNote =
      extracted.rules.length > 0
        ? `Regole comunali trovate: *${extracted.rules.length}* (verranno aggiornate)`
        : existingRules.length > 0
          ? `Regole comunali esistenti riutilizzate: *${existingRules.length}*`
          : `Nessuna regola comunale salvata: le assegnazioni settimanali saranno salvate come *"Turno settimanale"*`;

    const pending: PendingAction = {
      type: "import_calendar",
      calendar: extracted,
      ...(memberLinks.length > 0 ? { memberLinks } : {}),
      ...(stagingMeta ? { stagingMeta } : {}),
      requestedBy: senderName,
      requestedByUserId: senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    const shiftSummaryParts: string[] = [];
    if (extracted.explicitShifts.length > 0) {
      shiftSummaryParts.push(`*${extracted.explicitShifts.length}* turni esatti`);
    }
    if (extracted.weeklyAssignments.length > 0) {
      shiftSummaryParts.push(`*${extracted.weeklyAssignments.length}* settimane`);
    }
    const shiftSummaryText =
      shiftSummaryParts.length > 0 ? shiftSummaryParts.join(" + ") : "0 assegnazioni esplicite (userò le regole in ordine)";

    const previewBlock =
      previewItems.length > 0
        ? `\n\n📋 *Anteprima prime assegnazioni:*\n${previewItems.join("\n")}`
        : "";

    return (
      `⚠️ *Conferma importazione calendario esistente*` +
      (extracted.municipality ? ` (${extracted.municipality})` : "") +
      `\n\n` +
      `🏠 *Nuclei nell'ordine di rotazione (${extracted.households.length}):*\n` +
      householdLines.join("\n") +
      removedNote +
      unmatchedNote +
      `\n\n📅 *Assegnazioni:* ${shiftSummaryText} (${rangeLine})\n` +
      `🗂️ ${rulesNote}` +
      previewBlock +
      `\n\n_Confermando il calendario attuale verrà sostituito con questa copia esatta (senza eliminare lo storico)._\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async handleCancelPending(
    group: CondoGroup,
    now: Date = new Date(),
    senderId?: string
  ): Promise<string> {
    const pendingAction = parsePendingAction(group.pendingActionJson);
    if (pendingAction) {
      if (isPendingActionExpired(pendingAction, now)) {
        await this.repo.updateGroupOnboarding(group.id, { pendingActionJson: null });
        return "ℹ️ La modifica in attesa era già scaduta ed è stata rimossa.";
      }
      if (!isAuthorizedToResolvePendingAction(pendingAction, senderId)) {
        return `🔒 Solo *${pendingAction.requestedBy}* può annullare questa modifica personale.`;
      }
      await this.repo.updateGroupOnboarding(group.id, {
        pendingActionJson: null,
      });
      if (pendingAction.type === "update_regulation") {
        return "❌ Aggiornamento del regolamento annullato. Il regolamento attuale non è stato modificato.";
      }
      if (pendingAction.type === "update_municipality") {
        return `❌ Cambio comune annullato. Il comune rimane *${group.municipality ?? "Non specificato"}*.`;
      }
      if (pendingAction.type === "census_update") {
        return "❌ Modifica alla partecipazione annullata. Il calendario e i nuclei non sono stati modificati.";
      }
      if (pendingAction.type === "manage_household") {
        return `❌ Modifica al nucleo *${pendingAction.label}* annullata. Il calendario non è stato modificato.`;
      }
      if (pendingAction.type === "import_calendar") {
        return "❌ Importazione del calendario esistente annullata. Il calendario e i nuclei attuali non sono stati modificati.";
      }
      if (pendingAction.type === "modify_shift") {
        return pendingAction.mode === "swap"
          ? `❌ Scambio turno tra *${pendingAction.requesterHouseholdLabel}* e *${pendingAction.targetHouseholdLabel}* annullato. Il calendario non è stato modificato.`
          : `❌ Sostituzione turno (*${pendingAction.requesterHouseholdLabel}* al posto di *${pendingAction.targetHouseholdLabel}*) annullata. Il calendario non è stato modificato.`;
      }
      if (pendingAction.type === "admin_staging_commands") {
        const desc = describePendingAction(group) ?? "operazione in staging";
        return `❌ Operazione annullata: *${desc}*. Nessuna modifica applicata al gruppo.`;
      }
      return "❌ Riavvio del censimento annullato. Configurazione e turni non sono stati modificati.";
    }

    if (
      group.pendingScheduleJson ||
      group.onboardingState === "awaiting_schedule_confirm"
    ) {
      await this.repo.updateGroupOnboarding(group.id, {
        pendingScheduleJson: null,
        ...(group.onboardingState === "awaiting_schedule_confirm"
          ? { onboardingState: "awaiting_schedule" }
          : {}),
      });
      return "❌ Riconfigurazione del calendario annullata. Il calendario attuale non è stato modificato.";
    }

    return "ℹ️ Non c'è nessuna modifica in attesa da annullare.";
  }

  private async handleUpdateMunicipality(
    group: CondoGroup,
    rawName: string,
    senderName: string,
    now: Date,
    senderId?: string
  ): Promise<string> {
    const cleaned = rawName.trim();
    if (!cleaned) {
      return (
        `🏛️ Comune attuale: *${group.municipality ?? "Non specificato"}*\n` +
        `Per aggiornarlo scrivi: */comune Verona (AMIA)*`
      );
    }
    const municipality = cleaned.slice(0, 120);
    if (municipality.toLowerCase() === (group.municipality ?? "").trim().toLowerCase()) {
      return `ℹ️ Il comune è già impostato su *${group.municipality}*.`;
    }

    const pending: PendingAction = {
      type: "update_municipality",
      municipality,
      previousMunicipality: group.municipality,
      requestedBy: senderName,
      requestedByUserId: senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    return (
      `⚠️ *Conferma cambio comune*\n\n` +
      `• Attuale: *${group.municipality ?? "Non specificato"}*\n` +
      `• Nuovo: *${municipality}*\n\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per applicare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async formatFullWasteRegulation(
    group: CondoGroup,
    options?: { includeGroupLinks?: boolean }
  ): Promise<string> {
    const includeGroupLinks = options?.includeGroupLinks ?? true;
    const wasteCtx = includeGroupLinks
      ? await this.resolveGroupWasteContext(group)
      : {
          municipality: group.municipality,
          wasteRulesText: group.wasteRulesText,
          wasteRulesSummary: group.wasteRulesSummary,
        };
    if (!wasteCtx.wasteRulesText) {
      return includeGroupLinks
        ? "ℹ️ Nessun regolamento rifiuti caricato.\n" +
            "Invia */regolamento <testo>* oppure allega o rispondi a un PDF/foto della guida comunale scrivendo */regolamento*."
        : "ℹ️ Nessun regolamento rifiuti disponibile. Imposta il tuo comune con */comune <Nome>* oppure carica il regolamento nel gruppo del tuo condominio.";
    }
    if (!includeGroupLinks) {
      return (
        `📘 *Regolamento rifiuti completo (${wasteCtx.municipality ?? "Non specificato"})*\n\n` +
        `${wasteCtx.wasteRulesText}\n\n` +
        `📋 Per la scheda sintetica scrivi */regolamento*.`
      );
    }
    const { webUrl } = await this.getCalendarUrls(group);
    return (
      `📘 *Regolamento rifiuti completo (${wasteCtx.municipality ?? "Non specificato"})*\n\n` +
      `${wasteCtx.wasteRulesText}\n\n` +
      `📋 Per la scheda sintetica scrivi */regolamento*.\n` +
      `📄 Versione web/stampabile: ${webUrl}\n` +
      `Per aggiornarlo invia */regolamento aggiorna <testo>* oppure allega/cita un PDF o una foto con */regolamento*.`
    );
  }

  private async handleSummarizeWasteRegulation(
    group: CondoGroup,
    options?: { includeGroupLinks?: boolean }
  ): Promise<string> {
    const includeGroupLinks = options?.includeGroupLinks ?? true;
    const wasteCtx = includeGroupLinks
      ? await this.resolveGroupWasteContext(group)
      : {
          municipality: group.municipality,
          wasteRulesText: group.wasteRulesText,
          wasteRulesSummary: group.wasteRulesSummary,
        };
    if (!wasteCtx.wasteRulesText) {
      return includeGroupLinks
        ? "ℹ️ Nessun regolamento rifiuti caricato.\n" +
            "Invia */regolamento <testo>* oppure allega o rispondi a un PDF/foto della guida comunale scrivendo */regolamento*."
        : "ℹ️ Nessun regolamento rifiuti disponibile. Imposta il tuo comune con */comune <Nome>* oppure carica il regolamento nel gruppo del tuo condominio.";
    }

    let summary = wasteCtx.wasteRulesSummary?.trim() ?? "";
    if (!summary && this.llm.isConfigured) {
      try {
        summary = (
          await this.llm.summarizeWasteRegulation({
            municipality: wasteCtx.municipality,
            wasteRulesText: wasteCtx.wasteRulesText,
            botName: await this.resolveBotName(group.channel),
          })
        ).trim();
        if (summary) {
          if (group.id && includeGroupLinks && group.wasteRulesText) {
            await this.repo.updateGroupOnboarding(group.id, {
              wasteRulesSummary: summary,
            });
          }
          if (wasteCtx.municipality) {
            await this.repo.updateMunicipalRegulationSummary(
              wasteCtx.municipality,
              summary
            );
          }
        }
      } catch (err) {
        console.warn(
          JSON.stringify({
            message: "regulation_summary_llm_failed",
            error_code: sanitizeErrorCode(err),
          })
        );
      }
    }

    if (!summary) {
      const compactLines: string[] = [];
      let total = 0;
      for (const rawLine of wasteCtx.wasteRulesText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const snippet = line.length > 160 ? `${line.slice(0, 157)}...` : line;
        const nextLen = total + snippet.length + (compactLines.length > 0 ? 1 : 0);
        if (nextLen > 1400) break;
        compactLines.push(snippet);
        total = nextLen;
      }
      summary = compactLines.join("\n");
    }

    if (!includeGroupLinks) {
      return (
        `📋 *Regolamento rifiuti — Sintesi (${wasteCtx.municipality ?? "Non specificato"})*\n\n` +
        `${summary}\n\n` +
        `📘 Per il testo completo scrivi */regolamento completo*`
      );
    }

    const { webUrl } = await this.getCalendarUrls(group);
    return (
      `📋 *Regolamento rifiuti — Sintesi (${wasteCtx.municipality ?? "Non specificato"})*\n\n` +
      `${summary}\n\n` +
      `📘 Per il testo completo scrivi */regolamento completo*\n` +
      `📄 Versione web/stampabile: ${webUrl}`
    );
  }

  private async handleUpdateWasteRegulation(
    group: CondoGroup,
    text: string,
    senderName: string,
    now: Date,
    media?: MediaAttachment,
    senderId?: string
  ): Promise<string> {
    const cleaned = text.trim();
    if (!media) {
      const modeToken = cleaned
        .replace(/@[a-z0-9_]+/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        !modeToken ||
        (cleaned.length < 80 &&
          /^(?:sintesi|breve|riassunto|schema|sintetic[oa])(?:\s+.*)?$/i.test(modeToken))
      ) {
        return this.handleSummarizeWasteRegulation(group);
      }
      if (
        cleaned.length < 80 &&
        /^(?:tutto|complet[oa]|integrale|estes[oa]|full|leggi|mostra)(?:\s+.*)?$/i.test(
          modeToken
        )
      ) {
        return this.formatFullWasteRegulation(group);
      }
    }

    if (media) {
      if (!this.llm.isConfigured) {
        return "⚠️ Assistente AI temporaneamente non disponibile. Contatta l'amministratore del bot o riprova più tardi.";
      }
      const parsed = await this.llm.extractWasteRegulation({
        messageText: cleaned,
        media,
      });
      const nextMunicipality = parsed.municipality ?? group.municipality;
      const pending: PendingAction = {
        type: "update_regulation",
        municipality: nextMunicipality,
        wasteRulesText: parsed.wasteRulesSummary,
        requestedBy: senderName,
        requestedByUserId: senderId,
        createdAtIso: now.toISOString(),
      };
      await this.repo.updateGroupOnboarding(group.id, {
        pendingActionJson: JSON.stringify(pending),
      });

      const replaceNote = group.wasteRulesText
        ? `\n_Sostituirà il regolamento attuale (${group.wasteRulesText.length} caratteri)._`
        : "";
      return (
        `⚠️ *Conferma aggiornamento regolamento rifiuti*\n\n` +
        `🏛️ Comune: *${nextMunicipality ?? "Non specificato"}*\n` +
        `📄 Nuova lunghezza: *${parsed.wasteRulesSummary.length}* caratteri${replaceNote}\n` +
        `📝 Anteprima: _"${truncatePreview(parsed.wasteRulesSummary)}"_\n\n` +
        `✅ Rispondi *"confermo"* (o */confermo*) per salvare, oppure *"annulla"* (o */annulla*) per annullare.`
      );
    }

    const explicitUpdate = cleaned.match(/^(?:aggiorna|imposta|carica|salva)\s+([\s\S]+)$/i);
    if (!explicitUpdate && group.wasteRulesText && cleaned.length < 80) {
      return (
        `ℹ️ Per evitare di sovrascrivere accidentalmente il regolamento salvato, non ho modificato nulla.\n\n` +
        `• */regolamento* — Mostra la sintesi\n` +
        `• */regolamento completo* — Mostra il testo completo\n` +
        `• */regolamento aggiorna <testo>* (oppure allega/cita un PDF) — Aggiorna il regolamento`
      );
    }

    const summary = (explicitUpdate ? explicitUpdate[1]!.trim() : cleaned).slice(0, 6000);
    if (!summary) {
      return (
        "ℹ️ Nessun testo regolamento rilevato.\n" +
        "Invia */regolamento aggiorna <testo>* oppure allega o rispondi a un PDF/foto della guida comunale."
      );
    }

    const pending: PendingAction = {
      type: "update_regulation",
      municipality: null,
      wasteRulesText: summary,
      requestedBy: senderName,
      requestedByUserId: senderId,
      createdAtIso: now.toISOString(),
    };
    await this.repo.updateGroupOnboarding(group.id, {
      pendingActionJson: JSON.stringify(pending),
    });

    const replaceNote = group.wasteRulesText
      ? `\n_Sostituirà il regolamento attuale (${group.wasteRulesText.length} caratteri)._`
      : "";
    return (
      `⚠️ *Conferma aggiornamento regolamento rifiuti*\n\n` +
      `📄 Nuova lunghezza: *${summary.length}* caratteri${replaceNote}\n` +
      `📝 Anteprima: _"${truncatePreview(summary)}"_\n\n` +
      `✅ Rispondi *"confermo"* (o */confermo*) per salvare, oppure *"annulla"* (o */annulla*) per annullare.`
    );
  }

  private async formatAutomaticMessagesInfo(
    isAdmin: boolean,
    botName: string = DEFAULT_BOT_NAME
  ): Promise<string> {
    let adminSection = "";
    if (isAdmin) {
      const stats = await this.repo.getLatestYearEndRecapDeliveryStats().catch(() => null);
      adminSection = stats
        ? `\n\n🔒 *Dettaglio admin — riepilogo ${stats.year}:*\n` +
          `• Inviati in privato: *${stats.sent}*\n` +
          `• Saltati (nessuna attività): *${stats.skipped}*\n` +
          `• Non recapitati: *${stats.unreachable}*`
        : `\n\n🔒 *Dettaglio admin:* nessun riepilogo annuale inviato finora.`;
    }
    return (
      `ℹ️ *Messaggi automatici di ${botName}*\n\n` +
      `• 🎉 *Riepilogo annuale:* il *31 dicembre dalle 18:00* ogni residente di un gruppo *attivo* con turni o interazioni nell'anno riceve in chat privata il *proprio* riepilogo (contenuto personale, mai pubblicato nei gruppi).\n` +
      `• 🔔 *Promemoria turni:* solo nel gruppo condominiale, all'orario configurato.\n` +
      `• 🔕 I gruppi *silenziati* o in *staging* non ricevono messaggi automatici, né nel gruppo né in privato.` +
      adminSection
    );
  }

  private formatPrivateChatHelpText(
    isAdmin = false,
    botName: string = DEFAULT_BOT_NAME
  ): string {
    const titleBrand = botName === DEFAULT_BOT_NAME ? "EcoTurni AI" : botName;
    const adminSection = isAdmin
      ? `\n\n🔒 *Comandi Admin (visibili solo a te):*\n` +
        `• */silenzioso* — aggiungi/configura un gruppo in silenzio (link WhatsApp o finestra Telegram)\n` +
        `• */attiva* / */muta* — attiva o metti in pausa un gruppo\n` +
        `• */admin* / */wa* — dashboard analytics e pairing WhatsApp`
      : "";
    return (
      `♻️ *${titleBrand} — Chat privata*\n\n` +
      `Qui in chat privata posso aiutarti con la *raccolta differenziata* e il tuo riepilogo personale:\n` +
      `• _"Dove butto le batterie?"_ o una *foto* del rifiuto\n` +
      `• _"Abito in via ..., quando passano per il ritiro porta a porta?"_\n` +
      `• _"Quali sono gli orari dell'isola ecologica?"_\n` +
      `• */comune <Nome>* — Imposta o cambia il tuo comune di riferimento (solo per te; */comune reset* per rimuoverlo)\n` +
      `• */dove <oggetto>* — Chiedi dove conferire un rifiuto\n` +
      `• */regolamento* — Sintesi del regolamento rifiuti (*/regolamento completo* per il testo integrale)\n` +
      `• */riepilogo* — Il tuo bilancio personale dell'anno (es. _"Com'è andato il mio 2026?"_)\n\n` +
      `🔒 Per privacy, in chat privata non fornisco né modifico dati di condomini o gruppi configurati: per turni, calendario e gestione condominiale scrivimi direttamente nel *gruppo del tuo condominio* citandomi.` +
      adminSection
    );
  }

  private formatHelpText(
    group: CondoGroup,
    botName: string = DEFAULT_BOT_NAME
  ): string {
    const titleBrand = botName === DEFAULT_BOT_NAME ? "EcoTurni AI" : botName;
    return (
      `♻️ *${titleBrand} — Assistente Condominiale*\n` +
      (group.municipality ? `🏛️ Comune configurato: *${group.municipality}*\n\n` : "\n") +
      `Scrivimi o rispondimi in *linguaggio naturale* citandomi (anche con foto o PDF), ad esempio:\n` +
      `• _"A chi tocca il prossimo turno?"_\n` +
      `• _"Quando passa la carta?"_ o _"Quando tocca a me?"_\n` +
      `• _"Vorrei scambiare il mio turno con Mario"_\n` +
      `• _"Ho già portato fuori il bidone"_\n` +
      `• _"Dove butto il cartone della pizza sporco?"_\n` +
      `• _"Com'è andato il mio 2026?"_\n` +
      `• _"Fammi vedere il regolamento"_ / _"mostrami il regolamento completo"_\n` +
      `• _"Imposta il comune a Verona (AMIA)"_\n` +
      `• _"Toglimi dal calendario"_ / _"Voglio partecipare ai turni"_\n` +
      `• _"Aggiungi Famiglia Rossi (Int. 3) al calendario"_ / _"Rimuovi Famiglia Rossi dal calendario"_\n` +
      `• _"Importa questo calendario: ..."_ (anche da foto/PDF, copia turni e nuclei così come sono)\n` +
      `• _"Quanti nuclei siamo in rotazione?"_\n\n` +
      `*Comandi rapidi deterministici:*\n` +
      `/oggi · /prossimi · /calendario (rigenera) · /promemoria HH:MM · /riepilogo [anno] · /dove · /regolamento (completo|aggiorna) · /comune · /scambio · /fatto · /nuclei (aggiungi|rimuovi) · /importa · /inizia · /confermo · /annulla`
    );
  }

  // --- CLOUDFLARE CRON SCHEDULER TICK (runs every 15 minutes) ---

  private async processStagingExpiryReminders(
    groups: CondoGroup[],
    adapterResolver: (channel: string) => ChannelAdapter | null,
    now: Date
  ): Promise<number> {
    let sent = 0;
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const groupById = new Map(groups.map((g) => [g.id, g]));

    // A. Pending staging operations awaiting confirmation (30-min TTL)
    for (const group of groups) {
      const action = parsePendingAction(group.pendingActionJson);
      if (!action) continue;

      let meta: StagingPendingMeta | null = null;
      if (
        (action.type === "import_calendar" || action.type === "admin_staging_commands") &&
        action.stagingMeta
      ) {
        meta = action.stagingMeta;
      } else if (action.type === "admin_staging_commands" && action.requestedByUserId) {
        meta = { channel: group.channel, adminUserId: action.requestedByUserId };
      }
      if (!meta) continue;

      const remainingMs = getPendingActionRemainingMs(action, now);
      if (remainingMs === null) continue;

      const dmChannel = resolveAdminDmChannel(meta.channel, meta.adminUserId);
      const adapter = adapterResolver(dmChannel);
      const desc = describePendingAction(group) ?? "operazione in staging";

      try {
        if (remainingMs <= 0) {
          await this.repo.updateGroupOnboarding(group.id, { pendingActionJson: null });
          if (adapter && -remainingMs <= STAGING_EXPIRY_NOTIFY_GRACE_MS) {
            const ok = await adapter.sendDirectMessage(
              meta.adminUserId,
              `⌛ *Operazione in staging scaduta — "${group.name}"*\n\n` +
                `• Modifica annullata: *${desc}*\n` +
                `• Limite di 30 minuti superato: nessuna modifica è stata applicata al gruppo.\n\n` +
                `Ripeti pure la richiesta qui in chat privata se vuoi procedere.`
            );
            if (ok) {
              sent++;
              await this.recordAnalytics({
                eventType: "admin_auth",
                channel: dmChannel,
                chatScope: "dm",
                rawUserId: meta.adminUserId,
                rawGroupId: group.id,
                action: "staging_pending_expired_notified",
                status: "ok",
              });
            }
          }
        } else if (
          remainingMs <= STAGING_PENDING_WARNING_WINDOW_MS &&
          !meta.warningSentAt &&
          adapter
        ) {
          const minsLeft = Math.max(1, Math.ceil(remainingMs / 60_000));
          const ok = await adapter.sendDirectMessage(
            meta.adminUserId,
            `⏳ *Promemoria staging — "${group.name}"*\n\n` +
              `Hai una modifica in attesa di conferma (*${desc}*) che scadrà tra circa *${minsLeft} min*.\n` +
              `• Rispondi *"confermo"* per applicare in silenzio\n` +
              `• Rispondi *"annulla"* per scartarla`
          );
          if (ok) {
            const updatedAction: PendingAction = {
              ...(action as Extract<
                PendingAction,
                { type: "import_calendar" | "admin_staging_commands" }
              >),
              stagingMeta: {
                ...meta,
                warningSentAt: nowIso,
              },
            };
            await this.repo.updateGroupOnboarding(group.id, {
              pendingActionJson: JSON.stringify(updatedAction),
            });
            sent++;
            await this.recordAnalytics({
              eventType: "admin_auth",
              channel: dmChannel,
              chatScope: "dm",
              rawUserId: meta.adminUserId,
              rawGroupId: group.id,
              action: "staging_pending_warning_sent",
              status: "ok",
            });
          }
        }
      } catch (err) {
        await this.recordAnalytics({
          eventType: "cron_error",
          channel: dmChannel,
          chatScope: "dm",
          rawUserId: meta.adminUserId,
          rawGroupId: group.id,
          action: "staging_pending_expiry_reminder",
          status: "error",
          errorCode: sanitizeErrorCode(err),
        });
      }
    }

    // B. Armed silent joins (60-min TTL) & active staging sessions (24h TTL)
    const stagings = await this.repo.listAdminSilentStagingsPendingExpiryCheck();
    for (const row of stagings) {
      const expiresMs = Date.parse(row.expiresAt);
      if (!Number.isFinite(expiresMs)) continue;
      const remainingMs = expiresMs - nowMs;
      const dmChannel = resolveAdminDmChannel(row.channel, row.adminUserId);
      const adapter = adapterResolver(dmChannel);

      try {
        if (row.armedSilentJoin) {
          const channelLabel = row.channel === "telegram" ? "Telegram" : "WhatsApp";
          if (remainingMs <= 0) {
            await this.repo.markAdminSilentStagingExpiredNotified(
              row.channel,
              row.adminUserId,
              nowIso,
              true
            );
            if (adapter && -remainingMs <= STAGING_EXPIRY_NOTIFY_GRACE_MS) {
              const ok = await adapter.sendDirectMessage(
                row.adminUserId,
                `⌛ *Ingresso silenzioso scaduto (${channelLabel})*\n\n` +
                  `La finestra di ingresso silenzioso di 60 minuti è terminata senza che il bot sia stato aggiunto a un gruppo.\n` +
                  `• Usa */silenzioso ${row.channel === "telegram" ? "telegram" : "whatsapp"}* per riarmarla.`
              );
              if (ok) {
                sent++;
                await this.recordAnalytics({
                  eventType: "admin_auth",
                  channel: dmChannel,
                  chatScope: "dm",
                  rawUserId: row.adminUserId,
                  action: "staging_armed_expired_notified",
                  status: "ok",
                });
              }
            }
          } else if (
            remainingMs <= STAGING_ARMED_WARNING_WINDOW_MS &&
            !row.expiryWarningSentAt &&
            adapter
          ) {
            const minsLeft = Math.max(1, Math.ceil(remainingMs / 60_000));
            const ok = await adapter.sendDirectMessage(
              row.adminUserId,
              `⏳ *Promemoria ingresso silenzioso (${channelLabel})*\n\n` +
                `La finestra di ingresso silenzioso scadrà tra circa *${minsLeft} min*.\n` +
                `• Aggiungi il bot al gruppo ora oppure rinnova con */silenzioso ${row.channel === "telegram" ? "telegram" : "whatsapp"}*.`
            );
            if (ok) {
              await this.repo.markAdminSilentStagingWarningSent(
                row.channel,
                row.adminUserId,
                nowIso
              );
              sent++;
              await this.recordAnalytics({
                eventType: "admin_auth",
                channel: dmChannel,
                chatScope: "dm",
                rawUserId: row.adminUserId,
                action: "staging_armed_warning_sent",
                status: "ok",
              });
            }
          }
          continue;
        }

        if (!row.targetGroupId) continue;
        const group = groupById.get(row.targetGroupId);
        if (!group) {
          if (remainingMs <= 0) {
            await this.repo.markAdminSilentStagingExpiredNotified(
              row.channel,
              row.adminUserId,
              nowIso,
              false
            );
          }
          continue;
        }

        if (remainingMs <= 0) {
          // Preserve target_group_id so safe auto-resume continues working for follow-up staging intents.
          await this.repo.markAdminSilentStagingExpiredNotified(
            row.channel,
            row.adminUserId,
            nowIso,
            false
          );
          if (adapter && -remainingMs <= STAGING_EXPIRY_NOTIFY_GRACE_MS) {
            const ok = await adapter.sendDirectMessage(
              row.adminUserId,
              `⌛ *Sessione staging scaduta — "${group.name}"*\n\n` +
                `La sessione in chat privata è scaduta dopo 24 ore (lo stato del gruppo resta invariato).\n` +
                `• Inviami un nuovo comando di staging oppure usa */silenzioso gruppi* per ripartire.`
            );
            if (ok) {
              sent++;
              await this.recordAnalytics({
                eventType: "admin_auth",
                channel: dmChannel,
                chatScope: "dm",
                rawUserId: row.adminUserId,
                rawGroupId: group.id,
                action: "staging_session_expired_notified",
                status: "ok",
              });
            }
          }
        } else if (
          remainingMs <= STAGING_SESSION_WARNING_WINDOW_MS &&
          !row.expiryWarningSentAt &&
          adapter
        ) {
          const minsLeft = Math.max(1, Math.ceil(remainingMs / 60_000));
          const ok = await adapter.sendDirectMessage(
            row.adminUserId,
            `⏳ *Promemoria sessione staging — "${group.name}"*\n\n` +
              `La sessione in chat privata scadrà tra circa *${minsLeft} min*.\n` +
              `• Invia un messaggio di staging per mantenerla aperta oppure */silenzioso fine* per chiuderla.`
          );
          if (ok) {
            await this.repo.markAdminSilentStagingWarningSent(
              row.channel,
              row.adminUserId,
              nowIso
            );
            sent++;
            await this.recordAnalytics({
              eventType: "admin_auth",
              channel: dmChannel,
              chatScope: "dm",
              rawUserId: row.adminUserId,
              rawGroupId: group.id,
              action: "staging_session_warning_sent",
              status: "ok",
            });
          }
        }
      } catch (err) {
        await this.recordAnalytics({
          eventType: "cron_error",
          channel: dmChannel,
          chatScope: "dm",
          rawUserId: row.adminUserId,
          rawGroupId: row.targetGroupId ?? undefined,
          action: "staging_session_expiry_reminder",
          status: "error",
          errorCode: sanitizeErrorCode(err),
        });
      }
    }

    return sent;
  }

  async runScheduledTick(
    adapterResolver: (channel: string) => ChannelAdapter | null,
    now: Date = new Date()
  ): Promise<{
    remindersSent: number;
    censusDmsSent: number;
    extendedGroups: number;
    yearEndRecapsSent: number;
    stagingRemindersSent: number;
  }> {
    const startedAt = Date.now();
    const groups = await this.repo.listAllGroups();
    let remindersSent = 0;
    let censusDmsSent = 0;
    let extendedGroups = 0;

    for (const group of groups) {
      const adapter = adapterResolver(group.channel);
      if (!adapter) continue;

      try {
        // 1. Paced anti-spam census DM dispatch (never dispatch for muted groups)
        if (group.onboardingState === "census_in_progress" && !group.remindersMuted) {
          const botName = await this.resolveBotName(group.channel, adapter);
          censusDmsSent += await this.census.dispatchStaggeredDms(
            group,
            adapter,
            this.cfg.censusDmsPerTick,
            botName
          );
        }

        if (group.onboardingState !== "active") continue;

        const { isoDate: todayIso, hhmm } = getLocalDateTime(now, group.timezone);

        // 2. Daily reminder dispatch with persistent deduplication and batched in-group member mentions
        if (!group.remindersMuted && hhmm >= group.reminderTime && group.lastReminderDate !== todayIso) {
          const shiftsToday = (await this.repo.getShiftsOnDate(group.id, todayIso)).filter(
            (s) => s.status === "scheduled"
          );

          if (shiftsToday.length === 0) {
            await this.repo.updateGroupOnboarding(group.id, {
              lastReminderDate: todayIso,
            });
          } else {
            const contactsByHousehold = await this.repo.getHouseholdContactsForGroup(group.id);
            const mentionIds = new Set<string>();
            const lines = [`🔔 *Promemoria Esposizione — ${formatItalianDate(todayIso)}*`];

            for (const s of shiftsToday) {
              const contacts = contactsByHousehold.get(s.householdId) ?? [];
              const activeContacts = contacts.filter(
                (c) => c.participates !== false && c.censusStatus !== "exempt"
              );
              const notifyTargets = activeContacts.filter((c) => c.isPrimaryContact);
              const chosenTargets =
                notifyTargets.length > 0 ? notifyTargets : activeContacts.slice(0, 1);
              for (const c of chosenTargets) {
                mentionIds.add(c.externalUserId);
              }
              const mentionSuffix =
                chosenTargets.length > 0
                  ? ` (${chosenTargets.map((c) => formatInGroupMention(group.channel, c)).join(", ")})`
                  : "";
              const externalTag = contacts.length === 0 ? " _(esterno al gruppo)_" : "";
              const note = s.note ? ` _(${s.note})_` : "";
              lines.push(
                `• 🗑️ *${s.binName}* — 🏠 *${s.householdLabel}*${mentionSuffix}${externalTag}${note}`
              );
            }

            lines.push(`\n_Rispondi con_ \`/fatto\` _(o citami dicendo "fatto") quando hai esposto!_`);

            const ok = await adapter.sendMessage({
              chatId: group.externalChatId,
              text: lines.join("\n"),
              mentionUserIds: Array.from(mentionIds),
            });
            // Persist lastReminderDate ONLY on successful delivery so transient outages retry next tick
            if (ok) {
              remindersSent++;
              await this.repo.updateGroupOnboarding(group.id, {
                lastReminderDate: todayIso,
              });
            }
          }
        }

        // 3. Auto-extend calendar deterministically when < 21 days of upcoming shifts remain
        const coverage = await this.repo.getUpcomingShiftCoverage(group.id, todayIso);
        const daysRemaining = coverage.lastDate
          ? Math.floor(
              (Date.parse(coverage.lastDate) - Date.parse(todayIso)) / 86400000
            )
          : -1;

        if (daysRemaining < 21) {
          const households = (await this.repo.listHouseholds(group.id)).filter(
            (h) => h.participates
          );
          const rules = await this.repo.listCollectionRules(group.id);
          const holidays = await this.repo.listHolidayOverrides(group.id);

          if (households.length > 0 && rules.length > 0) {
            const nextStartMonday = coverage.lastDate
              ? getNextMonday(coverage.lastDate, false)
              : getNextMonday(todayIso, true);
            const lastIdx = coverage.lastHouseholdId
              ? households.findIndex((h) => h.id === coverage.lastHouseholdId)
              : -1;
            const nextIdx = lastIdx >= 0 ? (lastIdx + 1) % households.length : 0;

            const newShifts = generateDeterministicShifts({
              groupId: group.id,
              households,
              rules,
              holidays,
              startMondayIso: nextStartMonday,
              weeksCount: Math.max(12, households.length * 2),
              startHouseholdIndex: nextIdx,
            });

            await this.repo.replaceFutureShifts(group.id, nextStartMonday, newShifts);
            extendedGroups++;

            if (newShifts.length > 0 && !group.remindersMuted) {
              const firstNewDate = newShifts[0]!.shiftDate;
              const lastNewDate = newShifts[newShifts.length - 1]!.shiftDate;
              const { webUrl, icsUrl } = await this.getCalendarUrls(group, now);
              await adapter.sendMessage({
                chatId: group.externalChatId,
                text:
                  `📅 *Nuova turnazione generata automaticamente!*\n\n` +
                  `• Periodo aggiunto: dal *${formatItalianDate(firstNewDate)}* al *${formatItalianDate(lastNewDate)}*\n` +
                  `• Esposizioni programmate: *${newShifts.length}* su *${households.length}* nuclei attivi\n\n` +
                  `🌐 *Calendario Web / Stampa PDF:* ${webUrl}\n` +
                  `📲 *Abbonamento Google / Apple Calendar (.ics):* ${icsUrl}`,
              });
            }
          }
        }
      } catch (err) {
        await this.recordAnalytics({
          eventType: "cron_error",
          channel: group.channel,
          chatScope: "group",
          rawGroupId: group.id,
          action: "group_tick",
          status: "error",
          errorCode: sanitizeErrorCode(err),
        });
      }
    }

    const stagingRemindersSent = await this.processStagingExpiryReminders(
      groups,
      adapterResolver,
      now
    );

    let yearEndRecapsSent = 0;
    const defaultLocal = getLocalDateTime(now, this.cfg.defaultTimezone);
    const recapTime = this.cfg.yearEndRecapTime ?? "18:00";
    if (defaultLocal.isoDate.endsWith("-12-31") && defaultLocal.hhmm >= recapTime) {
      yearEndRecapsSent = await this.yearRecap.dispatchYearEndRecaps({
        adapterResolver,
        botNameResolver: (ch) => this.resolveBotName(ch, adapterResolver(ch)),
        year: Number(defaultLocal.isoDate.slice(0, 4)),
        cutoffDateIso: defaultLocal.isoDate,
        maxPerTick: this.cfg.yearEndRecapsPerTick ?? 10,
      });
    }

    // Run retention cleanup once daily (03:00–03:14 UTC) instead of every 15-minute tick
    if (now.getUTCHours() === 3 && now.getUTCMinutes() < 15) {
      await this.analytics?.pruneOldEvents(400);
      await this.adminAuth?.pruneExpiredMagicLinks();
      await this.adminAuth?.pruneExpiredSessions();
      await this.repo.pruneProcessedEvents(7);
    }

    await this.recordAnalytics({
      eventType: "cron_tick",
      channel: "cron",
      chatScope: "system",
      action: "scheduled",
      status: "ok",
      latencyMs: Date.now() - startedAt,
    });

    return {
      remindersSent,
      censusDmsSent,
      extendedGroups,
      yearEndRecapsSent,
      stagingRemindersSent,
    };
  }

  // --- ADMIN-ONLY SILENT GROUP ONBOARDING & STAGING ---

  private async resolveAdminTargetGroup(
    rawArg: string,
    stagingTargetGroupId: string | null,
    preferSingleMuted: boolean
  ): Promise<{ group: CondoGroup | null; allGroups: CondoGroup[] }> {
    const allGroups = await this.repo.listAllGroups();
    const cleaned = rawArg.trim().replace(/^#/, "");
    if (cleaned) {
      const idx = Number.parseInt(cleaned, 10);
      if (/^\d+$/.test(cleaned) && idx >= 1 && idx <= allGroups.length) {
        return { group: allGroups[idx - 1] ?? null, allGroups };
      }
      const lower = cleaned.toLowerCase();
      const byExact = allGroups.find((g) => g.name.toLowerCase() === lower);
      if (byExact) return { group: byExact, allGroups };
      const byPartial = allGroups.find((g) => g.name.toLowerCase().includes(lower));
      return { group: byPartial ?? null, allGroups };
    }
    if (stagingTargetGroupId) {
      const byId = allGroups.find((g) => g.id === stagingTargetGroupId) ?? null;
      if (byId) return { group: byId, allGroups };
    }
    if (preferSingleMuted) {
      const muted = allGroups.filter((g) => Boolean(g.remindersMuted));
      if (muted.length === 1) {
        return { group: muted[0]!, allGroups };
      }
    }
    return { group: null, allGroups };
  }

  private async handleAdminMuteToggle(params: {
    event: IncomingMessageEvent;
    adapter: ChannelAdapter;
    now: Date;
    rawArg: string;
    mute: boolean;
    stagingTargetGroupId: string | null;
  }): Promise<void> {
    const { group, allGroups } = await this.resolveAdminTargetGroup(
      params.rawArg,
      params.stagingTargetGroupId,
      !params.mute
    );
    if (!group) {
      if (allGroups.length === 0) {
        await params.adapter.sendDirectMessage(
          params.event.senderId,
          "ℹ️ Nessun gruppo registrato al momento."
        );
        return;
      }
      const list = allGroups
        .map(
          (g, i) =>
            `${i + 1}. *${g.name}* [${g.channel}] — ${g.remindersMuted ? "🔇 Muto" : "✅ Attivo"}`
        )
        .join("\n");
      await params.adapter.sendDirectMessage(
        params.event.senderId,
        `ℹ️ Specifica quale gruppo ${params.mute ? "mettere in pausa" : "attivare"}:\n\n${list}\n\nEsempio: */${params.mute ? "muta" : "attiva"} 1*`
      );
      return;
    }

    await this.repo.updateGroupOnboarding(group.id, {
      remindersMuted: params.mute,
    });
    await this.recordAnalytics({
      eventType: "admin_auth",
      channel: params.event.channel,
      chatScope: "dm",
      rawUserId: params.event.senderId,
      rawGroupId: group.id,
      action: params.mute ? "group_muted_dm" : "group_unmuted_dm",
      status: "ok",
    });

    if (params.mute) {
      await params.adapter.sendDirectMessage(
        params.event.senderId,
        `🔇 *Modalità silenziosa attivata per "${group.name}" [${group.channel}]*\n\n` +
          `Il bot non risponderà nel gruppo e non invierà promemoria finché non scriverai */attiva* (qui o nel gruppo).`
      );
    } else {
      await params.adapter.sendDirectMessage(
        params.event.senderId,
        `✅ *Gruppo "${group.name}" [${group.channel}] attivato!*\n\n` +
          `• Risposte su citazione e promemoria giornalieri (*${group.reminderTime}*) ora attivi.\n` +
          `• Nessun messaggio automatico inviato adesso nel gruppo.`
      );
    }
  }

  private formatAdminSilentGuide(statusLine: string): string {
    return (
      `🔇 *Configurazione silenziosa gruppi (solo Admin)*\n\n` +
      `Stato: ${statusLine}\n\n` +
      `• Incolla un link \`https://chat.whatsapp.com/...\` per entrare silenziosamente su WhatsApp\n` +
      `• */silenzioso telegram* — arma l'ingresso silenzioso su Telegram (60 min)\n` +
      `• */silenzioso gruppi* — elenca e seleziona un gruppo\n` +
      `• */silenzioso turni* / */silenzioso stato* — consulta turni o stato del gruppo in staging\n` +
      `• */silenzioso membri* — mostra nuclei scoperti e membri non associati\n` +
      `• */silenzioso associa <M#> <N#>* — collega un membro a un nucleo\n` +
      `• */silenzioso esenta <M#>* / */silenzioso scollega <M#>* — esenta o scollega un membro\n` +
      `• */silenzioso rimuovi <M#>* — rimuove un membro dall'elenco (es. numero del bot)\n` +
      `• */silenzioso comune <Nome>* — imposta il comune in silenzio\n` +
      `• */silenzioso link* — ottieni link web e .ics\n` +
      `• */attiva* / */muta* — attiva o metti in pausa il gruppo\n` +
      `• */silenzioso fine* — esci dallo staging\n\n` +
      `_(In staging attivo funzionano anche in linguaggio naturale: "mostrami i membri", "associa +39... a Nome", "esenta M4")_`
    );
  }

  private normalizeAdminLookup(value: string): string {
    return value
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  private formatAdminMemberDisplay(member: GroupMember): string {
    const rawPhone = member.phoneOrHandle?.trim() ?? "";
    const formattedPhone = rawPhone
      ? /^\d{8,}$/.test(rawPhone)
        ? `+${rawPhone}`
        : rawPhone
      : "";
    const rawName = member.displayName.trim();
    const isFallbackName =
      !rawName ||
      rawName === member.externalUserId ||
      (rawPhone !== "" && rawName === rawPhone) ||
      /^\d{8,}$/.test(rawName);

    if (isFallbackName) {
      return formattedPhone || rawName || member.externalUserId;
    }
    if (formattedPhone) {
      const nameDigits = rawName.replace(/\D/g, "");
      const phoneDigits = formattedPhone.replace(/\D/g, "");
      const alreadyIncluded =
        rawName.toLowerCase().includes(formattedPhone.toLowerCase()) ||
        (phoneDigits.length >= 6 && nameDigits.includes(phoneDigits));
      if (!alreadyIncluded) {
        return `${rawName} (${formattedPhone})`;
      }
    }
    return rawName;
  }

  private async listOrderedAdminMembers(groupId: string): Promise<GroupMember[]> {
    const members = await this.repo.listMembers(groupId);
    return [...members].sort((a, b) => {
      const cmp = this.formatAdminMemberDisplay(a)
        .toLowerCase()
        .localeCompare(this.formatAdminMemberDisplay(b).toLowerCase());
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
  }

  private resolveAdminMemberSelector(
    query: string,
    members: GroupMember[]
  ): { member?: GroupMember; error?: string } {
    const trimmed = query.trim();
    if (!trimmed) {
      return {
        error: "⚠️ Specifica il membro (es. *M1* o ultime cifre del numero). Usa */silenzioso membri* per l'elenco.",
      };
    }

    const indexMatch = trimmed.match(/^m(\d+)$/i) ?? trimmed.match(/^(\d{1,3})$/);
    if (indexMatch) {
      const idx = Number.parseInt(indexMatch[1]!, 10);
      if (idx >= 1 && idx <= members.length) {
        return { member: members[idx - 1]! };
      }
      return {
        error: `⚠️ Indice membro *${trimmed}* fuori intervallo (disponibili: *M1*–*M${members.length}*). Usa */silenzioso membri* per l'elenco.`,
      };
    }

    const hasAsciiLetters = /[a-z]/i.test(trimmed);
    const queryDigits = trimmed.replace(/\D/g, "");
    if (!hasAsciiLetters && queryDigits.length >= 4) {
      const matches = members.filter((m) => {
        const phoneDigits = (m.phoneOrHandle ?? "").replace(/\D/g, "");
        const extDigits = m.externalUserId.replace(/\D/g, "");
        return (
          phoneDigits === queryDigits ||
          extDigits === queryDigits ||
          (phoneDigits.length >= queryDigits.length && phoneDigits.endsWith(queryDigits)) ||
          (extDigits.length >= queryDigits.length && extDigits.endsWith(queryDigits))
        );
      });
      if (matches.length === 1) return { member: matches[0]! };
      if (matches.length > 1) {
        return {
          error: `⚠️ Più membri corrispondono a *${trimmed}* (${matches.length}). Usa l'indice *M#* da */silenzioso membri*.`,
        };
      }
      return {
        error: `⚠️ Nessun membro trovato per *${trimmed}*. Usa */silenzioso membri* per verificare indici e numeri.`,
      };
    }

    const normQuery = this.normalizeAdminLookup(trimmed);
    const exactMatches = members.filter((m) => {
      const candidates = [
        m.displayName,
        this.formatAdminMemberDisplay(m),
        m.phoneOrHandle ?? "",
      ];
      return candidates.some((c) => c && this.normalizeAdminLookup(c) === normQuery);
    });
    if (exactMatches.length === 1) return { member: exactMatches[0]! };
    if (exactMatches.length > 1) {
      return {
        error: `⚠️ Più membri corrispondono a *${trimmed}*. Usa l'indice *M#* da */silenzioso membri*.`,
      };
    }

    const partialMatches = members.filter((m) => {
      const candidates = [
        m.displayName,
        this.formatAdminMemberDisplay(m),
        m.phoneOrHandle ?? "",
      ];
      return candidates.some((c) => c && this.normalizeAdminLookup(c).includes(normQuery));
    });
    if (partialMatches.length === 1) return { member: partialMatches[0]! };
    if (partialMatches.length > 1) {
      return {
        error: `⚠️ Troppi risultati per *${trimmed}* (${partialMatches.length}). Usa l'indice *M#* da */silenzioso membri*.`,
      };
    }

    return {
      error: `⚠️ Nessun membro trovato per *${trimmed}*. Usa */silenzioso membri* per l'elenco.`,
    };
  }

  private resolveAdminHouseholdSelector(
    query: string,
    households: Household[]
  ): { household?: Household; error?: string } {
    const trimmed = query.trim();
    if (!trimmed) {
      return {
        error: "⚠️ Specifica il nucleo (es. *N1* o nome). Usa */silenzioso membri* per l'elenco.",
      };
    }

    const indexMatch = trimmed.match(/^n(\d+)$/i) ?? trimmed.match(/^(\d{1,3})$/);
    if (indexMatch) {
      const idx = Number.parseInt(indexMatch[1]!, 10);
      if (idx >= 1 && idx <= households.length) {
        return { household: households[idx - 1]! };
      }
      return {
        error: `⚠️ Indice nucleo *${trimmed}* fuori intervallo (disponibili: *N1*–*N${households.length}*). Usa */silenzioso membri* per l'elenco.`,
      };
    }

    const normQuery = this.normalizeAdminLookup(trimmed);
    const exactMatches = households.filter(
      (h) => this.normalizeAdminLookup(h.label) === normQuery
    );
    if (exactMatches.length === 1) return { household: exactMatches[0]! };
    if (exactMatches.length > 1) {
      return {
        error: `⚠️ Più nuclei corrispondono a *${trimmed}*. Usa l'indice *N#* da */silenzioso membri*.`,
      };
    }

    const partialMatches = households.filter((h) =>
      this.normalizeAdminLookup(h.label).includes(normQuery)
    );
    if (partialMatches.length === 1) return { household: partialMatches[0]! };
    if (partialMatches.length > 1) {
      return {
        error: `⚠️ Troppi nuclei corrispondono a *${trimmed}* (${partialMatches.length}). Usa l'indice *N#* da */silenzioso membri*.`,
      };
    }

    return {
      error: `⚠️ Nessun nucleo trovato per *${trimmed}*. Usa */silenzioso membri* per l'elenco.`,
    };
  }

  private cleanAdminMemberQuery(raw: string): string {
    return raw
      .trim()
      .replace(/^["'“”‘’]+|["'“”‘’.,;!?]+$/g, "")
      .replace(
        /^(?:il\s+membro|la\s+persona|il\s+numero|il\s+contatto|membro|numero|contatto)\s+/i,
        ""
      )
      .trim();
  }

  private cleanAdminHouseholdQuery(raw: string): string {
    let cleaned = raw
      .trim()
      .replace(/^["'“”‘’]+|["'“”‘’.,;!?]+$/g, "")
      .trim();

    // Iteratively peel Italian household phrases and connectors (e.g. "nel nucleo con X", "insieme a X")
    for (let i = 0; i < 3; i++) {
      const next = cleaned
        .replace(
          /^(?:(?:al|nel|nello|del|il)\s+(?:stesso\s+)?nucleo|(?:alla|nella|della|la)\s+(?:stessa\s+)?famiglia|in\s+famiglia|stesso\s+nucleo|nucleo|famiglia)\s+/i,
          ""
        )
        .replace(
          /^(?:insieme\s+a(?:l|lla|llo|gli|lle)?|con\s+(?:il|la|lo|l['’]|i|gli|le)|con|di|del|della|dello|dell['’]|a)\s+/i,
          ""
        )
        .trim();
      if (next === cleaned) break;
      cleaned = next;
    }

    return cleaned;
  }

  private isAdminSelfHouseholdRef(raw: string): boolean {
    const cleaned = raw
      .trim()
      .replace(/^["'“”‘’]+|["'“”‘’.,;!?]+$/g, "")
      .trim();
    return /^(?:(?:al|nel|nello|del|il)\s+)?(?:mio\s+(?:nucleo|appartamento|gruppo)|mia\s+famiglia|stesso\s+nucleo\s+(?:mio|con\s+me)|(?:insieme\s+a|con|da)\s+me|mio|me)$/i.test(
      cleaned
    );
  }

  private isExplicitAdminMemberRef(value: string): boolean {
    const trimmed = value.trim();
    return /^m\d+$/i.test(trimmed) || /^\+?\d[\d\s\-]{6,18}\d$/.test(trimmed);
  }

  private extractAdminMemberRef(
    raw: string
  ): { memberQuery: string; displayNameHint?: string } | null {
    const cleaned = this.cleanAdminMemberQuery(raw);
    if (!cleaned) return null;

    if (this.isExplicitAdminMemberRef(cleaned)) {
      return { memberQuery: cleaned };
    }

    const phoneMatch = cleaned.match(/(\+?\d[\d\s\-]{6,18}\d)/);
    if (phoneMatch) {
      const candidate = phoneMatch[1]!.trim();
      const digits = candidate.replace(/\D/g, "");
      if (digits.length >= 8 && digits.length <= 15) {
        const before = cleaned.slice(0, phoneMatch.index ?? 0);
        const after = cleaned.slice((phoneMatch.index ?? 0) + phoneMatch[0].length);
        const remainder = this.cleanAdminMemberQuery(
          `${before} ${after}`
            .replace(/[()[\]{}]/g, " ")
            .replace(/[,;:\-–—]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
        );
        const letterCount = (remainder.match(/[a-zA-ZÀ-ÿ]/g) ?? []).length;
        const displayNameHint =
          letterCount >= 2 && remainder.length >= 2 && remainder.length <= 60
            ? remainder
            : undefined;
        return { memberQuery: candidate, ...(displayNameHint ? { displayNameHint } : {}) };
      }
    }

    return null;
  }

  private isFallbackNumericDisplayName(member: GroupMember): boolean {
    const rawName = member.displayName.trim();
    const rawPhone = member.phoneOrHandle?.trim() ?? "";
    return (
      !rawName ||
      rawName === member.externalUserId ||
      (rawPhone !== "" && rawName === rawPhone) ||
      /^\d{8,}$/.test(rawName)
    );
  }

  private findAdminOwnMember(
    event: IncomingMessageEvent,
    members: GroupMember[]
  ): GroupMember | null {
    const exactId = members.find((m) => m.externalUserId === event.senderId);
    if (exactId) return exactId;

    const digitCandidates = new Set<string>();
    for (const raw of [event.senderHandle, event.senderId]) {
      const digits = (raw ?? "").replace(/\D/g, "");
      if (digits.length >= 8) {
        digitCandidates.add(digits);
      }
    }
    if (digitCandidates.size > 0) {
      const matches = members.filter((m) => {
        const mDigits = [
          (m.phoneOrHandle ?? "").replace(/\D/g, ""),
          m.externalUserId.replace(/\D/g, ""),
        ].filter((d) => d.length >= 8);
        return mDigits.some((md) =>
          [...digitCandidates].some(
            (cd) =>
              md === cd ||
              (md.length >= 9 && cd.length >= 9 && (md.endsWith(cd) || cd.endsWith(md)))
          )
        );
      });
      if (matches.length === 1) return matches[0]!;
    }

    const normSenderName = this.normalizeAdminLookup(event.senderName ?? "");
    if (normSenderName.length >= 3) {
      const nameMatches = members.filter(
        (m) => this.normalizeAdminLookup(m.displayName) === normSenderName
      );
      if (nameMatches.length === 1) return nameMatches[0]!;
    }

    return null;
  }

  private parseAdminLinkArgs(raw: string): {
    memberQuery: string;
    householdQuery: string;
    isSelfHousehold?: boolean;
    displayNameHint?: string;
  } | null {
    const trimmed = raw.trim().replace(/[.,;!?]+$/g, "").trim();
    if (!trimmed) return null;

    const finalizeMemberSide = (mRaw: string) => {
      const extracted = this.extractAdminMemberRef(mRaw);
      if (extracted) return extracted;
      return { memberQuery: this.cleanAdminMemberQuery(mRaw) };
    };

    const finalize = (mRaw: string, hRaw: string) => {
      const memberSide = finalizeMemberSide(mRaw);
      if (!memberSide.memberQuery) return null;
      if (this.isAdminSelfHouseholdRef(hRaw)) {
        return {
          ...memberSide,
          householdQuery: "__SELF__",
          isSelfHousehold: true,
        };
      }
      const householdQuery = this.cleanAdminHouseholdQuery(hRaw);
      return householdQuery ? { ...memberSide, householdQuery } : null;
    };

    // 1. Trailing self-household suffix (e.g. "aggiungi +39 ... al mio nucleo", "Nome +39... con me")
    const selfSuffixMatch = trimmed.match(
      /^(.+?)\s+(?:(?:al|nel|nello|del)\s+(?:mio\s+(?:nucleo|appartamento|gruppo)|stesso\s+nucleo\s+(?:mio|con\s+me))|(?:alla|nella|della)\s+mia\s+famiglia|(?:insieme\s+a|con|da)\s+me)$/i
    );
    if (selfSuffixMatch) {
      const memberSide = finalizeMemberSide(selfSuffixMatch[1]!);
      return memberSide.memberQuery
        ? { ...memberSide, householdQuery: "__SELF__", isSelfHousehold: true }
        : null;
    }

    // 2. Explicit delimiter
    const delimMatch = trimmed.match(/^(.+?)\s*(?:->|=>|=|:)\s*(.+)$/);
    if (delimMatch) {
      return finalize(delimMatch[1]!, delimMatch[2]!);
    }

    // 3. Natural-language preposition (longer phrases first)
    const prepMatch = trimmed.match(
      /^(.+?)\s+(?:nello\s+stesso\s+nucleo\s+(?:di|con)|nel\s+nucleo\s+(?:di|con)|al\s+nucleo\s+(?:di|con)|del\s+nucleo\s+(?:di|con)|nella\s+famiglia\s+(?:di|con)|alla\s+famiglia\s+(?:di|con)|al\s+nucleo|nel\s+nucleo|alla\s+famiglia|nella\s+famiglia|con\s+il\s+nucleo|insieme\s+a|a|con)\s+(.+)$/i
    );
    if (prepMatch) {
      return finalize(prepMatch[1]!, prepMatch[2]!);
    }

    // 4. Leading phone number (compact or spaced)
    const phoneMatch = trimmed.match(
      /^(\+?\d{8,15}|\+\d{1,3}(?:[\s\-]\d{2,4}){2,4})\s+([\s\S]+)$/
    );
    if (phoneMatch) {
      return finalize(phoneMatch[1]!, phoneMatch[2]!);
    }

    // 5. Fallback first whitespace split
    const wsMatch = trimmed.match(/^(\S+)\s+([\s\S]+)$/);
    if (wsMatch) {
      return finalize(wsMatch[1]!, wsMatch[2]!);
    }

    return null;
  }

  private parseAdminStagingMemberActionLine(
    line: string
  ):
    | {
        kind: "link";
        memberQuery: string;
        householdQuery: string;
        isSelfHousehold?: boolean;
        displayNameHint?: string;
        inferredFromIdentity?: boolean;
      }
    | { kind: "exempt"; memberQuery: string }
    | { kind: "unlink"; memberQuery: string }
    | { kind: "remove"; memberQuery: string }
    | null {
    const stripped = line
      .trim()
      .replace(/^[•\-\*]\s*/, "")
      .replace(/^(?:per\s+favore|puoi|potresti)\s+/i, "")
      .replace(/[.!?]+$/g, "")
      .trim();
    if (!stripped) return null;

    const extractTargetQuery = (raw: string): string => {
      const ref = this.extractAdminMemberRef(raw);
      if (ref) return ref.memberQuery;
      return this.cleanAdminMemberQuery(raw);
    };

    // 1. Exempt patterns (checked BEFORE link verbs so "metti X come esentato" wins)
    const exemptVerbMatch = stripped.match(
      /^(?:esenta(?:re)?|esclud(?:i|ere))\s+(.+?)(?:\s+(?:dai\s+turni|dal\s+calendario|dalla\s+rotazione))?$/i
    );
    if (exemptVerbMatch) {
      const memberQuery = extractTargetQuery(exemptVerbMatch[1]!);
      return memberQuery ? { kind: "exempt", memberQuery } : null;
    }

    const exemptMarkMatch = stripped.match(
      /^(?:segna(?:re)?|imposta(?:re)?|metti|mettere)\s+(.+?)\s+(?:come\s+esentat[oa]|come\s+esente|tra\s+gli\s+esentati)$/i
    );
    if (exemptMarkMatch) {
      const memberQuery = extractTargetQuery(exemptMarkMatch[1]!);
      return memberQuery ? { kind: "exempt", memberQuery } : null;
    }

    const exemptIdentityMatch = stripped.match(
      /^(.+?)\s+(?:non\s+partecipa(?:\s+ai\s+turni)?|[èe]\s+esentat[oa]|[èe]\s+esente)$/i
    );
    if (exemptIdentityMatch) {
      const rawLeft = exemptIdentityMatch[1]!.trim();
      const ref = this.extractAdminMemberRef(rawLeft);
      const cleanedLeft = ref?.memberQuery ?? this.cleanAdminMemberQuery(rawLeft);
      if (
        cleanedLeft &&
        (Boolean(ref) || /^(?:il\s+numero|il\s+membro)\s+/i.test(rawLeft))
      ) {
        return { kind: "exempt", memberQuery: cleanedLeft };
      }
    }

    // 2. Unlink patterns (checked BEFORE remove patterns so "rimuovi X dal nucleo" unlinks)
    const unlinkVerbMatch = stripped.match(
      /^(?:scollega(?:re)?|dissocia(?:re)?)\s+(.+?)(?:\s+(?:dal\s+nucleo|dal\s+calendario))?$/i
    );
    if (unlinkVerbMatch) {
      const memberQuery = extractTargetQuery(unlinkVerbMatch[1]!);
      return memberQuery ? { kind: "unlink", memberQuery } : null;
    }

    const unlinkRemoveFromMatch = stripped.match(
      /^(?:rimuovi|togli(?:ere)?)\s+(?:l['’]?associazione\s+(?:di|del|della)\s+)?(.+?)\s+dal\s+nucleo$/i
    );
    if (unlinkRemoveFromMatch) {
      const memberQuery = extractTargetQuery(unlinkRemoveFromMatch[1]!);
      return memberQuery ? { kind: "unlink", memberQuery } : null;
    }

    const unlinkAssocMatch = stripped.match(
      /^rimuovi\s+l['’]?associazione\s+(?:di|del|della)\s+(.+)$/i
    );
    if (unlinkAssocMatch) {
      const memberQuery = extractTargetQuery(unlinkAssocMatch[1]!);
      return memberQuery ? { kind: "unlink", memberQuery } : null;
    }

    // 2b. Remove patterns (bot self-identification or explicit member deletion)
    const botIdentityMatch = stripped.match(
      /^(.+?)\s+(?:(?:è|e['’]|=)\s+(?:il\s+(?:numero\s+del\s+|contatto\s+del\s+|account\s+del\s+)?)?(?:tuo\s+numero|bot)(?:\s+stesso)?|sei\s+tu)$/i
    );
    if (botIdentityMatch) {
      const rawLeft = botIdentityMatch[1]!.trim();
      const ref = this.extractAdminMemberRef(rawLeft);
      if (ref || /^(?:il\s+numero|il\s+membro)\s+/i.test(rawLeft)) {
        const memberQuery = ref?.memberQuery ?? this.cleanAdminMemberQuery(rawLeft);
        return memberQuery ? { kind: "remove", memberQuery } : null;
      }
    }

    const removeVerbMatch = stripped.match(
      /^(?:rimuovi|elimina)(?:re)?\s+(?:il\s+membro\s+|il\s+numero\s+)?(.+?)(?:\s+dall['’]?elenco(?:\s+membri)?|\s+dal\s+gruppo|\s+dalla\s+lista)?$/i
    );
    if (removeVerbMatch) {
      const rawTarget = removeVerbMatch[1]!.trim();
      const ref = this.extractAdminMemberRef(rawTarget);
      if (ref || /^(?:il\s+numero|il\s+membro)\s+/i.test(rawTarget)) {
        const memberQuery = ref?.memberQuery ?? this.cleanAdminMemberQuery(rawTarget);
        return memberQuery ? { kind: "remove", memberQuery } : null;
      }
    }

    // 3. Link verb patterns (including metti/aggiungi/inserisci)
    const linkVerbMatch = stripped.match(
      /^(?:associa(?:re)?|collega(?:re)?|abbina(?:re)?|metti|mettere|aggiung(?:i|ere)|inserisc(?:i|ere))\s+(.+)$/i
    );
    if (linkVerbMatch) {
      const parsed = this.parseAdminLinkArgs(linkVerbMatch[1]!);
      return parsed ? { kind: "link", ...parsed } : null;
    }

    // 4. Identity / belonging sentence ("<A> è nel nucleo con <B>", "<Nome +39...> è nel mio nucleo", etc.)
    const identityMatch = stripped.match(
      /^(.+?)\s+(?:è|e'|e’|=|fa\s+parte|sta|vive|abita|condivide\s+(?:l['’]appartamento|casa))\s+(.+)$/i
    );
    if (identityMatch) {
      const leftRaw = identityMatch[1]!.trim();
      const rightRaw = identityMatch[2]!.trim();
      const leftRef = this.extractAdminMemberRef(leftRaw);
      const rightRef = this.extractAdminMemberRef(rightRaw);
      if (Boolean(leftRef) !== Boolean(rightRef)) {
        const ref = (leftRef ?? rightRef)!;
        const householdRaw = leftRef ? rightRaw : leftRaw;
        if (this.isAdminSelfHouseholdRef(householdRaw)) {
          return {
            kind: "link",
            memberQuery: ref.memberQuery,
            ...(ref.displayNameHint ? { displayNameHint: ref.displayNameHint } : {}),
            householdQuery: "__SELF__",
            isSelfHousehold: true,
            inferredFromIdentity: true,
          };
        }
        const householdQuery = this.cleanAdminHouseholdQuery(householdRaw);
        if (householdQuery) {
          return {
            kind: "link",
            memberQuery: ref.memberQuery,
            ...(ref.displayNameHint ? { displayNameHint: ref.displayNameHint } : {}),
            householdQuery,
            inferredFromIdentity: true,
          };
        }
      }
    }

    return null;
  }

  private async executeAdminLinkMember(params: {
    target: CondoGroup;
    memberQuery: string;
    householdQuery: string;
    isSelfHousehold?: boolean;
    displayNameHint?: string;
    event: IncomingMessageEvent;
    expiresAtIso: string;
  }): Promise<string> {
    const [members, households] = await Promise.all([
      this.listOrderedAdminMembers(params.target.id),
      this.repo.listHouseholds(params.target.id),
    ]);
    const memberRes = this.resolveAdminMemberSelector(params.memberQuery, members);
    if (!memberRes.member) {
      return memberRes.error ?? "⚠️ Membro non trovato.";
    }

    let household: Household | undefined;
    if (params.isSelfHousehold) {
      const adminMember = this.findAdminOwnMember(params.event, members);
      if (!adminMember || !adminMember.householdId) {
        return `⚠️ Non risulti ancora associato a nessun nucleo in *${params.target.name}*. Specifica il nome o l'indice *N#* del nucleo (usa */silenzioso membri*).`;
      }
      household = households.find((h) => h.id === adminMember.householdId);
      if (!household) {
        return `⚠️ Nucleo associato al tuo account non trovato in *${params.target.name}*. Usa */silenzioso membri* per verificare.`;
      }
    } else {
      const householdRes = this.resolveAdminHouseholdSelector(
        params.householdQuery,
        households
      );
      if (!householdRes.household) {
        return householdRes.error ?? "⚠️ Nucleo non trovato.";
      }
      household = householdRes.household;
    }

    const member = memberRes.member;
    const hasOtherPrimary = members.some(
      (m) =>
        m.id !== member.id &&
        m.householdId === household!.id &&
        m.isPrimaryContact
    );
    const isPrimaryContact = !hasOtherPrimary;
    const upgradedDisplayName =
      params.displayNameHint && this.isFallbackNumericDisplayName(member)
        ? params.displayNameHint.trim()
        : undefined;

    await this.repo.assignMemberToHousehold({
      memberId: member.id,
      groupId: params.target.id,
      householdId: household.id,
      participates: true,
      isPrimaryContact,
      censusStatus: "confirmed",
      ...(upgradedDisplayName ? { displayName: upgradedDisplayName } : {}),
    });
    await this.repo.upsertAdminSilentStaging({
      channel: params.event.channel,
      adminUserId: params.event.senderId,
      targetGroupId: params.target.id,
      armedSilentJoin: false,
      expiresAtIso: params.expiresAtIso,
    });
    await this.recordAnalytics({
      eventType: "admin_auth",
      channel: params.event.channel,
      chatScope: "dm",
      rawUserId: params.event.senderId,
      rawGroupId: params.target.id,
      action: "silent_member_linked",
      status: "ok",
    });
    const displayMember = upgradedDisplayName
      ? { ...member, displayName: upgradedDisplayName }
      : member;
    return `✅ *${this.formatAdminMemberDisplay(displayMember)}* associato silenziosamente al nucleo *${household.label}*${isPrimaryContact ? "" : " (secondo contatto)"}.`;
  }

  private async executeAdminExemptMember(params: {
    target: CondoGroup;
    memberQuery: string;
    event: IncomingMessageEvent;
    expiresAtIso: string;
  }): Promise<string> {
    const members = await this.listOrderedAdminMembers(params.target.id);
    const memberRes = this.resolveAdminMemberSelector(params.memberQuery, members);
    if (!memberRes.member) {
      return memberRes.error ?? "⚠️ Membro non trovato.";
    }
    const member = memberRes.member;
    await this.repo.assignMemberToHousehold({
      memberId: member.id,
      groupId: params.target.id,
      householdId: null,
      participates: false,
      isPrimaryContact: false,
      censusStatus: "exempt",
    });
    await this.repo.upsertAdminSilentStaging({
      channel: params.event.channel,
      adminUserId: params.event.senderId,
      targetGroupId: params.target.id,
      armedSilentJoin: false,
      expiresAtIso: params.expiresAtIso,
    });
    await this.recordAnalytics({
      eventType: "admin_auth",
      channel: params.event.channel,
      chatScope: "dm",
      rawUserId: params.event.senderId,
      rawGroupId: params.target.id,
      action: "silent_member_exempted",
      status: "ok",
    });
    return `🚫 *${this.formatAdminMemberDisplay(member)}* segnato come esentato in *${params.target.name}*.`;
  }

  private async executeAdminUnlinkMember(params: {
    target: CondoGroup;
    memberQuery: string;
    event: IncomingMessageEvent;
    expiresAtIso: string;
  }): Promise<string> {
    const members = await this.listOrderedAdminMembers(params.target.id);
    const memberRes = this.resolveAdminMemberSelector(params.memberQuery, members);
    if (!memberRes.member) {
      return memberRes.error ?? "⚠️ Membro non trovato.";
    }
    const member = memberRes.member;
    await this.repo.unlinkMember(member.id, params.target.id);
    await this.repo.upsertAdminSilentStaging({
      channel: params.event.channel,
      adminUserId: params.event.senderId,
      targetGroupId: params.target.id,
      armedSilentJoin: false,
      expiresAtIso: params.expiresAtIso,
    });
    await this.recordAnalytics({
      eventType: "admin_auth",
      channel: params.event.channel,
      chatScope: "dm",
      rawUserId: params.event.senderId,
      rawGroupId: params.target.id,
      action: "silent_member_unlinked",
      status: "ok",
    });
    return `↩️ *${this.formatAdminMemberDisplay(member)}* scollegato dal nucleo in *${params.target.name}* (stato riportato a *pending*).`;
  }

  private buildAdminStagingLlmContext(
    target: CondoGroup,
    members: GroupMember[],
    households: Household[],
    event: IncomingMessageEvent
  ): AdminStagingCommandContext {
    const linkedCountByHousehold = new Map<string, number>();
    const householdLabelById = new Map<string, string>();
    for (const h of households) {
      householdLabelById.set(h.id, h.label);
      linkedCountByHousehold.set(h.id, 0);
    }
    for (const m of members) {
      if (m.householdId) {
        linkedCountByHousehold.set(
          m.householdId,
          (linkedCountByHousehold.get(m.householdId) ?? 0) + 1
        );
      }
    }

    const adminOwnMember = this.findAdminOwnMember(event, members);
    const adminHouseholdLabel = adminOwnMember?.householdId
      ? (householdLabelById.get(adminOwnMember.householdId) ?? null)
      : null;

    return {
      groupName: target.name,
      channel: target.channel,
      isMuted: Boolean(target.remindersMuted),
      municipality: target.municipality,
      adminHouseholdLabel,
      households: households.map((h, i) => ({
        index: `N${i + 1}`,
        label: h.label,
        linkedCount: linkedCountByHousehold.get(h.id) ?? 0,
      })),
      members: members.map((m, i) => {
        const phoneDigits = (m.phoneOrHandle ?? "").replace(/\D/g, "");
        const last4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : null;
        const label = this.isFallbackNumericDisplayName(m)
          ? "utenza"
          : m.displayName.trim();
        const status = m.householdId
          ? `nucleo:${householdLabelById.get(m.householdId) ?? "sconosciuto"}`
          : m.censusStatus === "exempt"
            ? "esentato"
            : "non_associato";
        return {
          index: `M${i + 1}`,
          label,
          last4,
          status,
        };
      }),
    };
  }

  private async resolveAdminStagingLlmMutations(params: {
    target: CondoGroup;
    commands: ParsedAdminStagingCommand[];
    members: GroupMember[];
    households: Household[];
    event: IncomingMessageEvent;
    now: Date;
  }): Promise<{ operations: ResolvedAdminStagingOp[]; errors: string[] }> {
    const operations: ResolvedAdminStagingOp[] = [];
    const errors: string[] = [];
    const simulatedMembers: GroupMember[] = params.members.map((m) => ({ ...m }));
    const simulatedHouseholds: Household[] = params.households.map((h) => ({ ...h }));
    const rawEventText = params.event.text ?? "";
    const normalizedEventText = rawEventText.toLowerCase();
    const hasFirstPersonCue = ADMIN_FIRST_PERSON_SELF_RE.test(rawEventText);

    // Pre-sort so create_household runs first and send_group_welcome runs last (after unmute_group).
    const orderedCommands = [
      ...params.commands.filter((c) => c.command === "create_household"),
      ...params.commands.filter(
        (c) => c.command !== "create_household" && c.command !== "send_group_welcome"
      ),
      ...params.commands.filter((c) => c.command === "send_group_welcome"),
    ];

    // Extract normalized phone tails (last 8 digits) present in the admin message
    const textPhoneTails = new Set<string>();
    const phoneTokenRe = /(?:\+?\d[\d\s().-]{7,}\d)/g;
    for (const m of rawEventText.matchAll(phoneTokenRe)) {
      const digits = m[0].replace(/\D/g, "");
      if (digits.length >= 8) {
        textPhoneTails.add(digits.slice(-8));
      }
    }

    // Extract explicit "<Name> (+39 ...)" / "<Name> <phone>" bindings in message text
    const nameBoundPhoneTails = new Map<string, Set<string>>();
    const namePhonePairRe =
      /([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’.-]*){0,3})\s*\(?\s*(\+?\d[\d\s().-]{7,}\d)\s*\)?/g;
    for (const m of rawEventText.matchAll(namePhonePairRe)) {
      const nameNorm = m[1]!.trim().toLowerCase().replace(/\s+/g, " ");
      const digits = m[2]!.replace(/\D/g, "");
      if (nameNorm.length >= 2 && digits.length >= 8) {
        const tail = digits.slice(-8);
        const set = nameBoundPhoneTails.get(nameNorm) ?? new Set<string>();
        set.add(tail);
        nameBoundPhoneTails.set(nameNorm, set);
      }
    }

    const hintCounts = new Map<string, number>();
    for (const cmd of orderedCommands) {
      if (cmd.command !== "link_member") continue;
      const rawMemberSel = cmd.memberSelector?.trim() ?? "";
      const extractedRef = this.extractAdminMemberRef(rawMemberSel);
      const hint = (
        cmd.displayNameHint?.trim() ||
        extractedRef?.displayNameHint?.trim() ||
        ""
      )
        .toLowerCase()
        .replace(/\s+/g, " ");
      if (hint.length >= 2) {
        hintCounts.set(hint, (hintCounts.get(hint) ?? 0) + 1);
      }
    }

    const getMemberPhoneTail = (member: GroupMember): string | null => {
      const digits = (member.phoneOrHandle ?? "").replace(/\D/g, "");
      return digits.length >= 8 ? digits.slice(-8) : null;
    };

    const sanitizeDisplayNameHint = (
      member: GroupMember,
      hintCandidate: string
    ): string | undefined => {
      const trimmed = hintCandidate.trim();
      if (trimmed.length < 2 || trimmed.length > 60) return undefined;
      if (!this.isFallbackNumericDisplayName(member)) return undefined;

      const normHint = trimmed.toLowerCase().replace(/\s+/g, " ");
      const memberTail = getMemberPhoneTail(member);

      // If text explicitly binds "<Name> <phone>" (or a suffix of normHint matches), bind strictly to matching phone tail
      let boundTails: Set<string> | undefined = nameBoundPhoneTails.get(normHint);
      if (!boundTails) {
        for (const [k, tails] of nameBoundPhoneTails.entries()) {
          if (k.endsWith(normHint) || normHint.endsWith(k)) {
            boundTails = tails;
            break;
          }
        }
      }
      if (boundTails && boundTails.size > 0) {
        return memberTail && boundTails.has(memberTail) ? trimmed : undefined;
      }

      // If the same displayNameHint is repeated across 2+ distinct link_member commands, keep only phone-matched member
      if ((hintCounts.get(normHint) ?? 0) >= 2) {
        return memberTail && textPhoneTails.has(memberTail) ? trimmed : undefined;
      }

      return trimmed;
    };

    const rejectHallucinatedSelfLink = (member: GroupMember) => {
      errors.push(
        `⚠️ Non ho associato *${this.formatAdminMemberDisplay(member)}* al tuo nucleo perché nel messaggio non hai indicato "nel mio nucleo" / "con me". ` +
          `Specifica un nucleo *N#* esistente oppure chiedi di creare un nuovo nucleo (es. _"Crea il nucleo Nome e associa M4 e M7"_).`
      );
    };

    for (const cmd of orderedCommands) {
      if (cmd.command === "create_household") {
        const rawLabel =
          cmd.householdLabel?.trim() || cmd.householdSelector?.trim() || "";
        const cleanedLabel = rawLabel
          .replace(/\(\s*\+?\d[\d\s().-]{5,}\d\s*\)/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80);
        if (!cleanedLabel) {
          errors.push("⚠️ Specifica il nome del nuovo nucleo familiare da creare.");
          continue;
        }
        const normLabel = normalizeHouseholdName(cleanedLabel);
        const existing = simulatedHouseholds.find(
          (h) => normalizeHouseholdName(h.label) === normLabel
        );
        if (existing) {
          continue;
        }
        const participates = cmd.participates ?? true;
        simulatedHouseholds.push({
          id: `__NEW__:${normLabel}`,
          groupId: params.target.id,
          label: cleanedLabel,
          participates,
          rotationOrder: simulatedHouseholds.length,
          notifyAllMembers: false,
        });
        operations.push({
          kind: "create_household",
          label: cleanedLabel,
          participates,
        });
      } else if (cmd.command === "link_member") {
        const rawMemberSel = cmd.memberSelector?.trim() ?? "";
        const extractedRef = this.extractAdminMemberRef(rawMemberSel);
        const memberQuery = extractedRef?.memberQuery ?? rawMemberSel;
        const memberRes = this.resolveAdminMemberSelector(memberQuery, simulatedMembers);
        if (!memberRes.member) {
          errors.push(
            memberRes.error ??
              `⚠️ Membro non trovato per *${rawMemberSel || "(non specificato)"}*.`
          );
          continue;
        }
        const member = memberRes.member;
        const adminMember = this.findAdminOwnMember(params.event, simulatedMembers);

        const rawHouseholdSel = cmd.householdSelector?.trim() ?? "";
        let household: Household | undefined;
        if (
          rawHouseholdSel === "__SELF__" ||
          this.isAdminSelfHouseholdRef(rawHouseholdSel)
        ) {
          if (!hasFirstPersonCue) {
            rejectHallucinatedSelfLink(member);
            continue;
          }
          if (!adminMember || !adminMember.householdId) {
            errors.push(
              `⚠️ Non risulti ancora associato a nessun nucleo in *${params.target.name}*. Specifica il nome o l'indice *N#* del nucleo.`
            );
            continue;
          }
          household = simulatedHouseholds.find((h) => h.id === adminMember.householdId);
          if (!household) {
            errors.push(
              `⚠️ Nucleo associato al tuo account non trovato in *${params.target.name}*.`
            );
            continue;
          }
        } else {
          const householdRes = this.resolveAdminHouseholdSelector(
            this.cleanAdminHouseholdQuery(rawHouseholdSel),
            simulatedHouseholds
          );
          if (!householdRes.household) {
            errors.push(
              householdRes.error ??
                `⚠️ Nucleo non trovato per *${rawHouseholdSel || "(non specificato)"}*.`
            );
            continue;
          }
          household = householdRes.household;

          // Guard against LLM hallucinating the admin's own household for third-person phrasing
          if (adminMember?.householdId && household.id === adminMember.householdId) {
            const hhIdx = simulatedHouseholds.findIndex((h) => h.id === household!.id);
            const mentionsIndex =
              hhIdx >= 0 && new RegExp(`\\bN${hhIdx + 1}\\b`, "i").test(rawEventText);
            const significantWords = normalizeHouseholdName(household.label)
              .split(" ")
              .filter((w) => w.length >= 3);
            const mentionsLabelWord = significantWords.some((w) =>
              normalizedEventText.includes(w)
            );
            if (!hasFirstPersonCue && !mentionsIndex && !mentionsLabelWord) {
              rejectHallucinatedSelfLink(member);
              continue;
            }
          }
        }

        const hasOtherPrimary = simulatedMembers.some(
          (m) =>
            m.id !== member.id &&
            m.householdId === household!.id &&
            m.isPrimaryContact
        );
        const isPrimaryContact = !hasOtherPrimary;
        const hintCandidate =
          cmd.displayNameHint?.trim() || extractedRef?.displayNameHint?.trim() || "";
        const upgradeDisplayName = sanitizeDisplayNameHint(member, hintCandidate);

        const displayMember = upgradeDisplayName
          ? { ...member, displayName: upgradeDisplayName }
          : member;

        const simIdx = simulatedMembers.findIndex((m) => m.id === member.id);
        if (simIdx >= 0) {
          simulatedMembers[simIdx] = {
            ...simulatedMembers[simIdx]!,
            householdId: household.id,
            participates: true,
            isPrimaryContact,
            censusStatus: "confirmed",
          };
        }

        operations.push({
          kind: "link_member",
          memberId: member.id,
          memberDisplay: this.formatAdminMemberDisplay(displayMember),
          householdId: household.id.startsWith("__NEW__:") ? null : household.id,
          householdLabel: household.label,
          isPrimaryContact,
          ...(upgradeDisplayName ? { upgradeDisplayName } : {}),
        });
      } else if (cmd.command === "exempt_member") {
        const rawMemberSel = cmd.memberSelector?.trim() ?? "";
        const extractedRef = this.extractAdminMemberRef(rawMemberSel);
        const memberQuery = extractedRef?.memberQuery ?? rawMemberSel;
        const memberRes = this.resolveAdminMemberSelector(memberQuery, simulatedMembers);
        if (!memberRes.member) {
          errors.push(
            memberRes.error ??
              `⚠️ Membro non trovato per *${rawMemberSel || "(non specificato)"}*.`
          );
          continue;
        }
        const member = memberRes.member;
        const simIdx = simulatedMembers.findIndex((m) => m.id === member.id);
        if (simIdx >= 0) {
          simulatedMembers[simIdx] = {
            ...simulatedMembers[simIdx]!,
            householdId: null,
            participates: false,
            isPrimaryContact: false,
            censusStatus: "exempt",
          };
        }
        operations.push({
          kind: "exempt_member",
          memberId: member.id,
          memberDisplay: this.formatAdminMemberDisplay(member),
        });
      } else if (cmd.command === "unlink_member") {
        const rawMemberSel = cmd.memberSelector?.trim() ?? "";
        const extractedRef = this.extractAdminMemberRef(rawMemberSel);
        const memberQuery = extractedRef?.memberQuery ?? rawMemberSel;
        const memberRes = this.resolveAdminMemberSelector(memberQuery, simulatedMembers);
        if (!memberRes.member) {
          errors.push(
            memberRes.error ??
              `⚠️ Membro non trovato per *${rawMemberSel || "(non specificato)"}*.`
          );
          continue;
        }
        const member = memberRes.member;
        const simIdx = simulatedMembers.findIndex((m) => m.id === member.id);
        if (simIdx >= 0) {
          simulatedMembers[simIdx] = {
            ...simulatedMembers[simIdx]!,
            householdId: null,
            participates: null,
            isPrimaryContact: false,
            censusStatus: "pending",
          };
        }
        operations.push({
          kind: "unlink_member",
          memberId: member.id,
          memberDisplay: this.formatAdminMemberDisplay(member),
        });
      } else if (cmd.command === "remove_member") {
        const rawMemberSel = cmd.memberSelector?.trim() ?? "";
        const extractedRef = this.extractAdminMemberRef(rawMemberSel);
        const memberQuery = extractedRef?.memberQuery ?? rawMemberSel;
        const memberRes = this.resolveAdminMemberSelector(memberQuery, simulatedMembers);
        if (!memberRes.member) {
          errors.push(
            memberRes.error ??
              `⚠️ Membro non trovato per *${rawMemberSel || "(non specificato)"}*.`
          );
          continue;
        }
        const member = memberRes.member;
        const simIdx = simulatedMembers.findIndex((m) => m.id === member.id);
        if (simIdx >= 0) {
          simulatedMembers.splice(simIdx, 1);
        }
        operations.push({
          kind: "remove_member",
          memberId: member.id,
          memberDisplay: this.formatAdminMemberDisplay(member),
        });
      } else if (cmd.command === "set_municipality") {
        const municipality = cmd.municipality?.trim().slice(0, 120) ?? "";
        if (!municipality) {
          errors.push("⚠️ Specifica il nome del comune da impostare.");
          continue;
        }
        operations.push({
          kind: "set_municipality",
          municipality,
          previousMunicipality: params.target.municipality,
        });
      } else if (cmd.command === "mute_group") {
        operations.push({ kind: "mute_group" });
      } else if (cmd.command === "unmute_group") {
        operations.push({ kind: "unmute_group" });
      } else if (cmd.command === "send_group_welcome") {
        // Preserve a pending unmute_group when the admin follows up asking for a welcome message.
        if (
          params.target.remindersMuted &&
          !operations.some((op) => op.kind === "unmute_group")
        ) {
          const existingPending = parsePendingAction(params.target.pendingActionJson);
          const hasPendingUnmute =
            existingPending &&
            !isPendingActionExpired(existingPending, params.now) &&
            existingPending.type === "admin_staging_commands" &&
            existingPending.operations.some((op) => op.kind === "unmute_group");
          if (hasPendingUnmute) {
            operations.push({ kind: "unmute_group" });
          }
        }
        const messageText = await this.formatGroupWelcomeMessage(
          params.target,
          params.now,
          cmd.customNote
        );
        operations.push({ kind: "send_group_welcome", messageText });
      }
    }

    return { operations, errors };
  }

  private async formatGroupWelcomeMessage(
    group: CondoGroup,
    now: Date,
    customNote?: string | null
  ): Promise<string> {
    const [urls, botName] = await Promise.all([
      this.getCalendarUrls(group, now),
      this.resolveBotName(group.channel),
    ]);
    const { webUrl, icsUrl } = urls;
    const muniNote = group.municipality ? ` (${group.municipality})` : "";
    const noteBlock = customNote?.trim()
      ? `\n\n📝 ${customNote.trim().replace(/\*\*/g, "*")}`
      : "";
    return (
      `👋 *Ciao a tutti! Sono ${botName}* ♻️\n\n` +
      `Da oggi vi aiuto a gestire i turni dei bidoni e la raccolta differenziata per *${group.name}*${muniNote}.\n\n` +
      `• 🔔 *Promemoria turni:* avviso automatico nel gruppo alle *${group.reminderTime}* nei giorni di esposizione.\n` +
      `• 📅 *Turni e scambi:* citami nel gruppo o usa \`/turni\`, \`/oggi\`, \`/fatto\`, \`/scambio\`.\n` +
      `• ♻️ *Dubbi differenziata:* chiedimi dove buttare un rifiuto (anche con una foto) qui o in chat privata, oppure usa \`/regolamento\`.\n\n` +
      `🌐 *Calendario Web / Stampa PDF:* ${webUrl}\n` +
      `📲 *Abbonamento Google / Apple Calendar (.ics):* ${icsUrl}` +
      noteBlock
    );
  }

  private formatAdminStagingPendingPreview(
    target: CondoGroup,
    operations: ResolvedAdminStagingOp[]
  ): string {
    const lines = operations.map((op) => {
      if (op.kind === "create_household") {
        return `• Crea nuovo nucleo *${op.label}* (${op.participates ? "attivo; i turni già importati restano invariati" : "non partecipante ai turni"})`;
      }
      if (op.kind === "link_member") {
        const renameNote = op.upgradeDisplayName
          ? ` _(salverò il nome "${op.upgradeDisplayName}")_`
          : "";
        return `• Associa *${op.memberDisplay}* al nucleo *${op.householdLabel}*${op.isPrimaryContact ? "" : " (secondo contatto)"}${renameNote}`;
      }
      if (op.kind === "exempt_member") {
        return `• Esenta *${op.memberDisplay}* dai turni`;
      }
      if (op.kind === "unlink_member") {
        return `• Scollega *${op.memberDisplay}* dal nucleo (torna *pending*)`;
      }
      if (op.kind === "remove_member") {
        return `• Rimuovi *${op.memberDisplay}* dall'elenco membri del gruppo`;
      }
      if (op.kind === "set_municipality") {
        return `• Imposta comune da *${op.previousMunicipality ?? "Non specificato"}* a *${op.municipality}*`;
      }
      if (op.kind === "mute_group") {
        return `• Metti *${target.name}* in modalità silenziosa`;
      }
      if (op.kind === "send_group_welcome") {
        return `• 📣 Invia messaggio di benvenuto in *${target.name}*:\n\n${op.messageText}`;
      }
      return `• Attiva risposte e promemoria in *${target.name}*`;
    });

    const sendsGroupMsg = operations.some((op) => op.kind === "send_group_welcome");
    const footer = sendsGroupMsg
      ? `✅ Rispondi *"confermo"* (o */confermo*) per applicare e inviare il messaggio nel gruppo, oppure *"annulla"* (o */annulla*) per annullare.`
      : `✅ Rispondi *"confermo"* (o */confermo*) per applicare in silenzio, oppure *"annulla"* (o */annulla*) per annullare.`;

    return (
      `⚠️ *Conferma modifiche in staging — "${target.name}"*\n\n` +
      `${lines.join("\n")}\n\n` +
      footer
    );
  }

  private appendStagingPendingReminder(
    text: string,
    targetGroup: CondoGroup,
    now: Date
  ): string {
    const pendingAction = parsePendingAction(targetGroup.pendingActionJson);
    if (pendingAction && isPendingActionExpired(pendingAction, now)) {
      return text;
    }
    const desc = describePendingAction(targetGroup);
    if (!desc) return text;
    return `${text}\n\n⏳ _Modifica in attesa di conferma: ${desc}. Rispondi *"confermo"* o *"annulla"*._`;
  }

  private async formatAdminStagingMembersReport(group: CondoGroup): Promise<string> {
    const muteLabel = group.remindersMuted ? "🔇 Muto" : "✅ Attivo";
    const [households, members] = await Promise.all([
      this.repo.listHouseholds(group.id),
      this.listOrderedAdminMembers(group.id),
    ]);

    const memberIndexById = new Map<string, number>();
    members.forEach((m, i) => memberIndexById.set(m.id, i + 1));

    const membersByHousehold = new Map<string, GroupMember[]>();
    for (const m of members) {
      if (!m.householdId) continue;
      const list = membersByHousehold.get(m.householdId) ?? [];
      list.push(m);
      membersByHousehold.set(m.householdId, list);
    }

    const uncoveredHouseholds: Array<{ idx: number; household: Household }> = [];
    const linkedHouseholds: Array<{ idx: number; household: Household; contacts: GroupMember[] }> = [];
    households.forEach((h, i) => {
      const contacts = membersByHousehold.get(h.id) ?? [];
      if (contacts.length === 0) {
        uncoveredHouseholds.push({ idx: i + 1, household: h });
      } else {
        linkedHouseholds.push({ idx: i + 1, household: h, contacts });
      }
    });

    const unlinkedMembers: Array<{ idx: number; member: GroupMember }> = [];
    const exemptMembers: Array<{ idx: number; member: GroupMember }> = [];
    members.forEach((m, i) => {
      if (m.householdId !== null) return;
      if (m.censusStatus === "exempt") {
        exemptMembers.push({ idx: i + 1, member: m });
      } else {
        unlinkedMembers.push({ idx: i + 1, member: m });
      }
    });

    const sections: string[] = [`👥 *Membri e nuclei — "${group.name}"* (${muteLabel})`];

    if (uncoveredHouseholds.length > 0) {
      const lines = uncoveredHouseholds.map(
        ({ idx, household }) => `• *N${idx}* — ${household.label}`
      );
      sections.push(
        `⚠️ *Nuclei nel calendario senza contatto (${uncoveredHouseholds.length}):*\n${lines.join("\n")}`
      );
    }

    if (unlinkedMembers.length > 0) {
      const lines = unlinkedMembers.map(
        ({ idx, member }) => `• *M${idx}* — ${this.formatAdminMemberDisplay(member)}`
      );
      sections.push(
        `❓ *Membri del gruppo non associati (${unlinkedMembers.length}):*\n${lines.join("\n")}`
      );
    }

    if (linkedHouseholds.length > 0) {
      const lines = linkedHouseholds.map(({ idx, household, contacts }) => {
        const contactStr = contacts
          .map((c) => `M${memberIndexById.get(c.id)} ${this.formatAdminMemberDisplay(c)}`)
          .join(", ");
        return `• *N${idx}* — ${household.label}: ${contactStr}`;
      });
      sections.push(`✅ *Nuclei collegati (${linkedHouseholds.length}):*\n${lines.join("\n")}`);
    }

    if (exemptMembers.length > 0) {
      const lines = exemptMembers.map(
        ({ idx, member }) => `• *M${idx}* — ${this.formatAdminMemberDisplay(member)}`
      );
      sections.push(`🚫 *Membri esentati (${exemptMembers.length}):*\n${lines.join("\n")}`);
    }

    if (households.length === 0 && members.length === 0) {
      sections.push("ℹ️ Nessun membro o nucleo registrato in questo gruppo.");
    }

    sections.push(
      `• */silenzioso associa M<n> N<k>* — collega membro a nucleo\n` +
        `• */silenzioso esenta M<n>* / */silenzioso scollega M<n>* — esenta o scollega\n` +
        `• */silenzioso rimuovi M<n>* — rimuove un membro dall'elenco`
    );

    return sections.join("\n\n");
  }

  private async formatAdminStagingGroupReport(
    group: CondoGroup,
    now: Date,
    mode: "upcoming" | "today" | "status"
  ): Promise<string> {
    const muteLabel = group.remindersMuted ? "🔇 Muto" : "✅ Attivo";
    const { isoDate: todayIso } = getLocalDateTime(now, group.timezone);
    const [upcoming, households, members] = await Promise.all([
      this.repo.listUpcomingShifts(group.id, todayIso, 10),
      this.repo.listHouseholds(group.id),
      this.repo.listMembers(group.id),
    ]);
    const activeHouseholds = households.filter((h) => h.participates);
    const linkedHouseholdIds = new Set(
      members.map((m) => m.householdId).filter((id): id is string => Boolean(id))
    );
    const linkedMembersCount = members.filter((m) => m.householdId !== null).length;
    const unlinkedMembersCount = members.filter(
      (m) => m.householdId === null && m.censusStatus !== "exempt"
    ).length;
    const uncoveredHouseholdsCount = activeHouseholds.filter(
      (h) => !linkedHouseholdIds.has(h.id)
    ).length;

    if (mode === "today") {
      if (upcoming.length === 0) {
        return (
          `ℹ️ *${group.name}* (${muteLabel}): nessun turno ancora importato.\n\n` +
          `📥 Inoltra qui la foto o il PDF del calendario (oppure incolla il testo dopo */importa*) per caricarlo senza scrivere nel gruppo.`
        );
      }
      return this.formatTodayShifts(group, now);
    }

    if (mode === "upcoming") {
      if (upcoming.length === 0) {
        return (
          `ℹ️ *${group.name}* (${muteLabel}): nessun turno ancora importato.\n\n` +
          `📥 Inoltra qui la foto o il PDF del calendario (oppure incolla il testo dopo */importa*) per caricarlo senza scrivere nel gruppo.`
        );
      }
      const [shiftsText, { webUrl }] = await Promise.all([
        this.formatUpcomingShifts(group, now),
        this.getCalendarUrls(group, now),
      ]);
      return (
        `📌 *${group.name}* (${muteLabel})\n\n` +
        `${shiftsText}\n\n` +
        `🌐 *Calendario Web / PDF:* ${webUrl}`
      );
    }

    const membersDetail =
      unlinkedMembersCount > 0 || uncoveredHouseholdsCount > 0
        ? ` (${unlinkedMembersCount} non associati, ${uncoveredHouseholdsCount} nuclei senza contatto)`
        : "";
    const lines = [
      `📊 *Stato gruppo in staging — "${group.name}"*`,
      `• Canale: *${group.channel}* (${muteLabel})`,
      `• Comune: *${group.municipality ?? "Non specificato"}*`,
      `• Nuclei attivi: *${activeHouseholds.length}*`,
      `• Membri collegati: *${linkedMembersCount}/${members.length}*${membersDetail}`,
      `• Prossimi turni futuri caricati: *${upcoming.length}${upcoming.length === 10 ? "+" : ""}*`,
    ];
    if (upcoming.length > 0) {
      const { webUrl } = await this.getCalendarUrls(group, now);
      lines.push(`\n🌐 *Calendario Web / PDF:* ${webUrl}`);
    } else {
      lines.push(
        `\n📥 Inoltra qui la foto o il PDF del calendario (oppure usa */importa*) per caricarlo silenziosamente.`
      );
    }
    return lines.join("\n");
  }

  private async tryHandleAdminSilentStagingDm(
    event: IncomingMessageEvent,
    adapter: ChannelAdapter,
    now: Date,
    startedAt: number
  ): Promise<boolean> {
    const trimmedDm = event.text.trim();
    const isSilentCmd = ADMIN_SILENT_CMD_RE.test(trimmedDm);
    const isUnmuteCmd = ADMIN_UNMUTE_CMD_RE.test(trimmedDm);
    const isMuteCmd = ADMIN_MUTE_CMD_RE.test(trimmedDm);
    const isExplicitAdminCmd = isSilentCmd || isUnmuteCmd || isMuteCmd;

    if (isExplicitAdminCmd) {
      if (!this.adminAuth || !this.adminAuth.isConfigured()) {
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso amministrativo non configurato."
        );
        return true;
      }
      const authCheck = this.adminAuth.authorize(
        event.channel,
        event.senderId,
        event.senderHandle
      );
      if (!authCheck.authorized) {
        await this.recordAnalytics({
          eventType: "privacy_blocked",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "cmd_silent_unauthorized",
          status: "blocked",
          latencyMs: Date.now() - startedAt,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          "⛔ Accesso non autorizzato."
        );
        return true;
      }
    } else {
      const isAdmin = Boolean(
        this.adminAuth?.isConfigured() &&
          this.adminAuth.authorize(event.channel, event.senderId, event.senderHandle).authorized
      );
      if (!isAdmin) {
        return false;
      }
    }

    const staging = await this.repo.getActiveAdminSilentStaging(
      event.channel,
      event.senderId,
      now.toISOString()
    );
    const armExpiresAtIso = new Date(now.getTime() + ADMIN_SILENT_TTL_MS).toISOString();
    const expiresAtIso = new Date(now.getTime() + ADMIN_SILENT_SESSION_TTL_MS).toISOString();

    if (isUnmuteCmd) {
      const arg = trimmedDm.replace(/^\/(?:attiva|unmute)(?:@\w+)?\s*/i, "");
      await this.handleAdminMuteToggle({
        event,
        adapter,
        now,
        rawArg: arg,
        mute: false,
        stagingTargetGroupId: staging?.targetGroupId ?? null,
      });
      return true;
    }

    if (isMuteCmd) {
      const arg = trimmedDm.replace(/^\/(?:muta|silenzia)(?:@\w+)?\s*/i, "");
      await this.handleAdminMuteToggle({
        event,
        adapter,
        now,
        rawArg: arg,
        mute: true,
        stagingTargetGroupId: staging?.targetGroupId ?? null,
      });
      return true;
    }

    // A. Direct WhatsApp invite-link silent join (via /silenzioso <link> or pasted directly by admin)
    const waMatch = trimmedDm.match(WA_INVITE_LINK_RE);
    const isTgInviteLinkEarly = TG_INVITE_LINK_RE.test(trimmedDm);
    if (!isSilentCmd && !waMatch && !isTgInviteLinkEarly && ADMIN_SILENT_HOWTO_RE.test(trimmedDm)) {
      let statusLine = "Nessuna sessione attiva.";
      if (staging?.targetGroupId) {
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (target) {
          statusLine = `Gruppo selezionato: *${target.name}* [${target.channel}] (${target.remindersMuted ? "🔇 Muto" : "✅ Attivo"})`;
        }
      } else if (staging?.armedSilentJoin) {
        statusLine = "Ingresso silenzioso *armato* (scade a breve).";
      }
      await adapter.sendDirectMessage(
        event.senderId,
        this.formatAdminSilentGuide(statusLine)
      );
      return true;
    }

    if (waMatch) {
      if (!this.whatsappBridge) {
        await adapter.sendDirectMessage(
          event.senderId,
          "⚠️ Bridge WhatsApp non configurato (verifica `WHATSAPP_BRIDGE_URL` e `BRIDGE_SHARED_SECRET`)."
        );
        return true;
      }

      await adapter.sendTyping?.(event.chatId).catch(() => {});
      const joinRes = await this.whatsappBridge.joinGroupWithInviteLink(waMatch[0]);
      if (!joinRes.ok) {
        await this.recordAnalytics({
          eventType: "admin_auth",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          action: "silent_wa_group_join_failed",
          status: "error",
          errorCode: String(joinRes.status),
          latencyMs: Date.now() - startedAt,
        });
        const errMsg =
          joinRes.status === 400
            ? "⚠️ Link di invito WhatsApp non valido."
            : joinRes.status === 404
              ? "⚠️ Link di invito scaduto, revocato o non autorizzato."
              : joinRes.status === 503
                ? "⚠️ Il bridge WhatsApp non è connesso in questo momento. Verifica con `/wa`."
                : "⚠️ Impossibile entrare nel gruppo WhatsApp tramite link. Riprova tra poco o aggiungi il numero manualmente dopo `/silenzioso whatsapp`.";
        await adapter.sendDirectMessage(event.senderId, errMsg);
        return true;
      }

      const { group, created } = await this.repo.findOrCreateGroup({
        channel: "whatsapp",
        externalChatId: joinRes.data.chatId,
        name: joinRes.data.chatName || "Condominio",
        timezone: this.cfg.defaultTimezone,
        reminderTime: this.cfg.defaultReminderTime,
        initialOnboardingState: "active",
        remindersMuted: true,
      });
      if (!created && (!group.remindersMuted || group.onboardingState === "census_in_progress")) {
        await this.repo.updateGroupOnboarding(group.id, {
          remindersMuted: true,
          ...(group.onboardingState === "census_in_progress"
            ? { onboardingState: "active" }
            : {}),
        });
      }
      const mutedGroup: CondoGroup = {
        ...group,
        remindersMuted: true,
        onboardingState:
          group.onboardingState === "census_in_progress" ? "active" : group.onboardingState,
      };
      await this.repo.upsertParticipants(mutedGroup.id, joinRes.data.participants);
      await this.repo.upsertAdminSilentStaging({
        channel: event.channel,
        adminUserId: event.senderId,
        targetGroupId: mutedGroup.id,
        armedSilentJoin: false,
        expiresAtIso,
      });
      await this.recordAnalytics({
        eventType: "admin_auth",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        rawGroupId: mutedGroup.id,
        action: "silent_wa_group_joined",
        status: "ok",
        latencyMs: Date.now() - startedAt,
      });

      const remainingText = trimmedDm
        .replace(ADMIN_SILENT_CMD_RE, "")
        .replace(WA_INVITE_LINK_RE, "")
        .trim();
      const hasInlineCalendar =
        Boolean(event.media) ||
        (remainingText.length >= 20 &&
          (/\n/.test(remainingText) ||
            /\d{1,2}[\/.-]\d{1,2}/.test(remainingText) ||
            IMPORT_CALENDAR_RE.test(remainingText)));

      if (hasInlineCalendar) {
        const progressMessageId =
          event.media && adapter.sendMessageReturningId
            ? await adapter
                .sendMessageReturningId({
                  chatId: event.chatId,
                  text: `⏳ Ricevuto! Entrato silenziosamente in *${mutedGroup.name}*, sto leggendo il calendario...`,
                  replyToEventId: event.eventId,
                })
                .catch(() => null)
            : null;
        const importReply = await this.handleImportExistingCalendar(
          mutedGroup,
          remainingText,
          event.senderName,
          now,
          event.media,
          event.senderId,
          { channel: event.channel, adminUserId: event.senderId }
        );
        const statusPrefix = joinRes.data.alreadyJoined
          ? `✅ *Già presente nel gruppo "${mutedGroup.name}"* — modalità muta attivata.\n\n`
          : `✅ *Entrato silenziosamente in "${mutedGroup.name}"* (modalità muta attiva, zero messaggi inviati).\n\n`;
        await this.deliverReply({
          adapter,
          chatId: event.chatId,
          senderId: event.senderId,
          isDm: true,
          replyToEventId: event.eventId,
          text: statusPrefix + importReply,
          progressMessageId,
        });
        return true;
      }

      if (
        DM_STAGING_QUERY_RE.test(remainingText) &&
        !/\b(?:importa|copia|ecco|carica|aggiorna)\b/i.test(remainingText)
      ) {
        const mode = /\b(?:oggi|a\s+chi\s+tocca|chi\s+(?:è|e)\s+di\s+turno)\b/i.test(
          remainingText
        )
          ? "today"
          : "upcoming";
        const report = await this.formatAdminStagingGroupReport(mutedGroup, now, mode);
        await adapter.sendDirectMessage(event.senderId, report);
        return true;
      }

      await adapter.sendDirectMessage(
        event.senderId,
        `${joinRes.data.alreadyJoined ? "🔇 *Già presente nel gruppo" : "🔇 *Entrato silenziosamente nel gruppo"} "${mutedGroup.name}"!*\n\n` +
          `• Partecipanti sincronizzati silenziosamente: *${joinRes.data.participants.length}*\n` +
          `• Nessun messaggio di benvenuto né censimento inviato nel gruppo\n` +
          `• Promemoria e risposte automatiche *in pausa*\n\n` +
          `📥 *Inviami ora qui in chat privata* la foto, il PDF o il testo del calendario esistente (e confermalo qui).\n\n` +
          `Comandi rapidi:\n` +
          `• */silenzioso comune <Nome>* — imposta il comune\n` +
          `• */silenzioso link* — ottieni link web e .ics\n` +
          `• */attiva* — riattiva il bot nel gruppo\n` +
          `• */silenzioso fine* — esci dallo staging (il gruppo resta muto)`
      );
      return true;
    }

    // B. Telegram invite link or /silenzioso telegram | whatsapp armed silent join
    const silentArgs = isSilentCmd
      ? trimmedDm.replace(/^\/(?:silenzioso|staging|setup_silenzioso)(?:@\w+)?\s*/i, "").trim()
      : "";
    const isTgInviteLink = TG_INVITE_LINK_RE.test(trimmedDm);
    const armTargetChannel = isTgInviteLink
      ? "telegram"
      : /^(?:telegram|tg)$/i.test(silentArgs)
        ? "telegram"
        : /^(?:whatsapp|wa)$/i.test(silentArgs)
          ? "whatsapp"
          : null;
    if (armTargetChannel) {
      await this.repo.upsertAdminSilentStaging({
        channel: armTargetChannel,
        adminUserId: event.senderId,
        targetGroupId: null,
        armedSilentJoin: true,
        expiresAtIso: armExpiresAtIso,
      });
      await this.recordAnalytics({
        eventType: "admin_auth",
        channel: event.channel,
        chatScope: "dm",
        rawUserId: event.senderId,
        action: `silent_join_armed_${armTargetChannel}`,
        status: "ok",
        latencyMs: Date.now() - startedAt,
      });
      const channelExplanation =
        armTargetChannel === "telegram"
          ? "I bot Telegram non possono entrare autonomamente dai link `t.me/+...` (limite ufficiale Telegram Bot API).\n\n" +
            `Ho *armato la modalità silenziosa per 60 minuti*: aggiungimi ora manualmente al gruppo Telegram.\n` +
            `• Nessun benvenuto, nessun censimento, promemoria in pausa\n` +
            `• Appena entro ti avviso qui in chat privata e potrai inviarmi il calendario!`
          : "Ho *armato la modalità silenziosa WhatsApp per 60 minuti*.\n\n" +
            `• Puoi aggiungermi manualmente al gruppo oppure incollarmi direttamente il link \`https://chat.whatsapp.com/...\`\n` +
            `• Nessun benvenuto, nessun censimento, promemoria in pausa\n` +
            `• Appena entro ti avviso qui in chat privata e potrai inviarmi il calendario!`;
      await adapter.sendDirectMessage(
        event.senderId,
        `🔇 *Ingresso silenzioso ${armTargetChannel === "telegram" ? "Telegram" : "WhatsApp"} armato*\n\n${channelExplanation}`
      );
      return true;
    }

    // C. /silenzioso subcommands
    if (isSilentCmd) {
      const subMatch = silentArgs.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const sub = subMatch?.[1]?.toLowerCase() ?? "";
      const subArg = subMatch?.[2]?.trim() ?? "";

      if (sub === "gruppi") {
        const allGroups = await this.repo.listAllGroups();
        if (allGroups.length === 0) {
          await adapter.sendDirectMessage(event.senderId, "ℹ️ Nessun gruppo registrato.");
          return true;
        }
        const lines = allGroups.map((g, i) => {
          const activeMarker = staging?.targetGroupId === g.id ? " _(selezionato)_" : "";
          const muteLabel = g.remindersMuted ? "🔇 Muto" : "✅ Attivo";
          return `${i + 1}. *${g.name}* [${g.channel}] — ${muteLabel}${activeMarker}`;
        });
        await adapter.sendDirectMessage(
          event.senderId,
          `📋 *Gruppi configurati (${allGroups.length}):*\n\n${lines.join("\n")}\n\n` +
            `Usa */silenzioso seleziona <N>*, */attiva <N>* o */muta <N>*.`
        );
        return true;
      }

      if (sub === "seleziona") {
        const { group, allGroups } = await this.resolveAdminTargetGroup(subArg, null, false);
        if (!group) {
          await adapter.sendDirectMessage(
            event.senderId,
            allGroups.length === 0
              ? "ℹ️ Nessun gruppo registrato."
              : "⚠️ Gruppo non trovato. Usa */silenzioso gruppi* per vedere l'elenco numerato."
          );
          return true;
        }
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: group.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          `✅ *Staging attivo su "${group.name}" [${group.channel}]* (${group.remindersMuted ? "🔇 Muto" : "✅ Attivo"})\n\n` +
            `Ora puoi inviarmi qui foto/PDF/testo del calendario, usare */silenzioso membri*, */silenzioso comune <Nome>*, */silenzioso link*, */attiva* o */silenzioso fine*.`
        );
        return true;
      }

      if (sub === "comune") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        if (!subArg) {
          await adapter.sendDirectMessage(
            event.senderId,
            `🏛️ Comune attuale per *${target.name}*: *${target.municipality ?? "Non specificato"}*\nUso: */silenzioso comune <Nome>*`
          );
          return true;
        }
        await this.repo.updateGroupOnboarding(target.id, {
          municipality: subArg.slice(0, 120),
        });
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: target.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          `✅ Comune per *${target.name}* impostato silenziosamente su *${subArg.slice(0, 120)}* (nessun messaggio inviato al gruppo).`
        );
        return true;
      }

      if (sub === "link") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        const { webUrl, icsUrl } = await this.getCalendarUrls(target, now);
        await adapter.sendDirectMessage(
          event.senderId,
          `🔗 *Link calendario per "${target.name}"* (${target.remindersMuted ? "🔇 Muto" : "✅ Attivo"}):\n\n` +
            `🌐 *Web / PDF:* ${webUrl}\n` +
            `📲 *Abbonamento .ics:* ${icsUrl}`
        );
        return true;
      }

      if (sub === "fine" || sub === "esci" || sub === "chiudi") {
        await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
        await adapter.sendDirectMessage(
          event.senderId,
          "✅ Uscito dalla modalità staging in chat privata. _(Lo stato muto/attivo del gruppo resta invariato.)_"
        );
        return true;
      }

      if (sub === "attiva" || sub === "unmute") {
        await this.handleAdminMuteToggle({
          event,
          adapter,
          now,
          rawArg: subArg,
          mute: false,
          stagingTargetGroupId: staging?.targetGroupId ?? null,
        });
        return true;
      }

      if (sub === "muta" || sub === "pausa" || sub === "silenzia") {
        await this.handleAdminMuteToggle({
          event,
          adapter,
          now,
          rawArg: subArg,
          mute: true,
          stagingTargetGroupId: staging?.targetGroupId ?? null,
        });
        return true;
      }

      if (sub === "turni") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        const report = await this.formatAdminStagingGroupReport(target, now, "upcoming");
        await adapter.sendDirectMessage(event.senderId, report);
        return true;
      }

      if (sub === "membri" || sub === "nuclei" || sub === "contatti") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: target.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        const report = await this.formatAdminStagingMembersReport(target);
        await adapter.sendDirectMessage(event.senderId, report);
        return true;
      }

      if (sub === "associa" || sub === "collega") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        const parsedArgs = this.parseAdminLinkArgs(subArg);
        if (!parsedArgs) {
          await adapter.sendDirectMessage(
            event.senderId,
            `Uso: */silenzioso associa M1 N3* oppure */silenzioso associa +39... Nome Nucleo*\nUsa */silenzioso membri* per vedere gli indici.`
          );
          return true;
        }
        const result = await this.executeAdminLinkMember({
          target,
          memberQuery: parsedArgs.memberQuery,
          householdQuery: parsedArgs.householdQuery,
          isSelfHousehold: parsedArgs.isSelfHousehold,
          displayNameHint: parsedArgs.displayNameHint,
          event,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          result.startsWith("✅")
            ? `${result}\n_(Nessun messaggio inviato al gruppo.)_`
            : result
        );
        return true;
      }

      if (sub === "esenta") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        if (!subArg) {
          await adapter.sendDirectMessage(
            event.senderId,
            `Uso: */silenzioso esenta M1*\nUsa */silenzioso membri* per vedere gli indici.`
          );
          return true;
        }
        const result = await this.executeAdminExemptMember({
          target,
          memberQuery: subArg,
          event,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          result.startsWith("🚫")
            ? `${result}\n_(Nessun messaggio inviato al gruppo.)_`
            : result
        );
        return true;
      }

      if (sub === "scollega" || sub === "dissocia") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        if (!subArg) {
          await adapter.sendDirectMessage(
            event.senderId,
            `Uso: */silenzioso scollega M1*\nUsa */silenzioso membri* per vedere gli indici.`
          );
          return true;
        }
        const result = await this.executeAdminUnlinkMember({
          target,
          memberQuery: subArg,
          event,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          result.startsWith("↩️")
            ? `${result}\n_(Nessun messaggio inviato al gruppo.)_`
            : result
        );
        return true;
      }

      if (sub === "rimuovi" || sub === "elimina") {
        if (!staging?.targetGroupId) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo in staging. Usa prima */silenzioso <link-whatsapp>* o */silenzioso seleziona <N>*."
          );
          return true;
        }
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (!target) {
          await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
          await adapter.sendDirectMessage(event.senderId, "⚠️ Gruppo in staging non più trovato.");
          return true;
        }
        if (!subArg) {
          await adapter.sendDirectMessage(
            event.senderId,
            `Uso: */silenzioso rimuovi M1*\nUsa */silenzioso membri* per vedere gli indici.`
          );
          return true;
        }
        const [members, households] = await Promise.all([
          this.listOrderedAdminMembers(target.id),
          this.repo.listHouseholds(target.id),
        ]);
        const { operations, errors } = await this.resolveAdminStagingLlmMutations({
          target,
          commands: [{ command: "remove_member", memberSelector: subArg }],
          members,
          households,
          event,
          now,
        });
        if (errors.length > 0 || operations.length === 0) {
          await adapter.sendDirectMessage(
            event.senderId,
            errors.join("\n") || "⚠️ Membro non trovato. Usa */silenzioso membri* per vedere gli indici."
          );
          return true;
        }
        const pending: PendingAction = {
          type: "admin_staging_commands",
          operations,
          stagingMeta: { channel: event.channel, adminUserId: event.senderId },
          requestedBy: event.senderName,
          requestedByUserId: event.senderId,
          createdAtIso: now.toISOString(),
        };
        await this.repo.updateGroupOnboarding(target.id, {
          pendingActionJson: JSON.stringify(pending),
        });
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: target.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        await this.recordAnalytics({
          eventType: "admin_auth",
          channel: event.channel,
          chatScope: "dm",
          rawUserId: event.senderId,
          rawGroupId: target.id,
          action: "silent_member_remove_preview",
          status: "ok",
        });
        await adapter.sendDirectMessage(
          event.senderId,
          this.formatAdminStagingPendingPreview(target, operations)
        );
        return true;
      }

      if (sub === "stato" && staging?.targetGroupId) {
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (target) {
          const report = await this.formatAdminStagingGroupReport(target, now, "status");
          await adapter.sendDirectMessage(event.senderId, report);
          return true;
        }
      }

      // Bare /silenzioso or /silenzioso stato
      let statusLine = "Nessuna sessione attiva.";
      if (staging?.targetGroupId) {
        const target = await this.repo.getGroupById(staging.targetGroupId);
        if (target) {
          statusLine = `Gruppo selezionato: *${target.name}* [${target.channel}] (${target.remindersMuted ? "🔇 Muto" : "✅ Attivo"})`;
        }
      } else if (staging?.armedSilentJoin) {
        statusLine = `Ingresso silenzioso *armato* (scade a breve).`;
      }
      await adapter.sendDirectMessage(
        event.senderId,
        this.formatAdminSilentGuide(statusLine)
      );
      return true;
    }

    // E. Active staging session follow-ups (with safe auto-resume if expired for clear staging intents)
    let targetGroup: CondoGroup | null = null;
    let wasAutoResumed = false;
    if (staging?.targetGroupId) {
      targetGroup = await this.repo.getGroupById(staging.targetGroupId);
      if (!targetGroup) {
        await this.repo.clearAdminSilentStaging(event.channel, event.senderId);
        return false;
      }
    } else if (
      !isSilentCmd &&
      !isUnmuteCmd &&
      !isMuteCmd &&
      !event.media &&
      !trimmedDm.startsWith("/")
    ) {
      const nonEmptyLines = trimmedDm
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const isDeterministicMemberAction =
        nonEmptyLines.length >= 1 &&
        nonEmptyLines.length <= 20 &&
        nonEmptyLines.every((l) => this.parseAdminStagingMemberActionLine(l) !== null);
      const isExplicitStagingQuery =
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        (DM_STAGING_MEMBERS_QUERY_RE.test(trimmedDm) ||
          DM_STAGING_LINK_QUERY_RE.test(trimmedDm));
      const isStagingMemberPhrasing =
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        !REGULATION_KEYWORD_RE.test(trimmedDm) &&
        /\b(?:nucle[oi]|membr\w*|associ\w*|colleg\w*|scolleg\w*|dissoci\w*|esent\w*)\b/i.test(
          trimmedDm
        );

      if (isDeterministicMemberAction || isExplicitStagingQuery || isStagingMemberPhrasing) {
        let resumedGroup: CondoGroup | null = null;
        const lastStaging = await this.repo.getLastAdminSilentStaging(
          event.channel,
          event.senderId
        );
        if (lastStaging?.targetGroupId) {
          resumedGroup = await this.repo.getGroupById(lastStaging.targetGroupId);
        }
        if (!resumedGroup) {
          const allGroups = await this.repo.listAllGroups();
          const mutedOnChannel = allGroups.filter(
            (g) => g.channel === event.channel && Boolean(g.remindersMuted)
          );
          if (mutedOnChannel.length === 1) {
            resumedGroup = mutedOnChannel[0]!;
          }
        }
        if (!resumedGroup) {
          await adapter.sendDirectMessage(
            event.senderId,
            "ℹ️ Nessun gruppo selezionato in staging.\nUsa */silenzioso gruppi* o */silenzioso seleziona <N>* per scegliere su quale gruppo operare."
          );
          return true;
        }
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: resumedGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        targetGroup = resumedGroup;
        wasAutoResumed = true;
      }
    }

    if (targetGroup) {
      const resumedPrefix = wasAutoResumed
        ? `🔄 _Sessione staging riaperta su "${targetGroup.name}"._\n\n`
        : "";

      const hasPending = Boolean(
        targetGroup.pendingActionJson ||
          targetGroup.pendingScheduleJson ||
          targetGroup.onboardingState === "awaiting_schedule_confirm"
      );
      if (hasPending) {
        if (
          isFuzzyConfirmReply(trimmedDm) ||
          /^\/confermo(?:@\w+)?$/i.test(trimmedDm)
        ) {
          const reply = await this.handleConfirmPending(
            targetGroup,
            adapter,
            now,
            true,
            event.senderId,
            { suppressGroupEcho: true }
          );
          if (reply) {
            await adapter.sendDirectMessage(event.senderId, reply);
          }
          return true;
        }
        if (
          isFuzzyCancelReply(trimmedDm) ||
          /^\/annulla(?:@\w+)?$/i.test(trimmedDm)
        ) {
          const reply = await this.handleCancelPending(
            targetGroup,
            now,
            event.senderId
          );
          await adapter.sendDirectMessage(event.senderId, reply);
          return true;
        }
      }

      const isImportCmd = /^\/importa(?:@\w+)?(?:\s|$)/i.test(trimmedDm);
      const isDocumentUpload = event.media?.kind === "document";
      const isImageCalendar =
        event.media?.kind === "image" && !WASTE_QUESTION_RE.test(trimmedDm);
      const isTextCalendarImport = IMPORT_CALENDAR_RE.test(trimmedDm);

      if (isImportCmd || isDocumentUpload || isImageCalendar || isTextCalendarImport) {
        const cleanedText = isImportCmd
          ? trimmedDm.replace(/^\/importa(?:@\w+)?\s*/i, "").trim()
          : trimmedDm;
        await adapter.sendTyping?.(event.chatId).catch(() => {});
        const progressMessageId =
          event.media && adapter.sendMessageReturningId
            ? await adapter
                .sendMessageReturningId({
                  chatId: event.chatId,
                  text: `⏳ Ricevuto! Sto leggendo il calendario per *${targetGroup.name}* (modalità silenziosa)...`,
                  replyToEventId: event.eventId,
                })
                .catch(() => null)
            : null;
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        const reply = await this.handleImportExistingCalendar(
          targetGroup,
          cleanedText,
          event.senderName,
          now,
          event.media,
          event.senderId,
          { channel: event.channel, adminUserId: event.senderId }
        );
        await this.deliverReply({
          adapter,
          chatId: event.chatId,
          senderId: event.senderId,
          isDm: true,
          replyToEventId: event.eventId,
          text: reply,
          progressMessageId,
        });
        return true;
      }

      // E3a. Natural-language member actions (single or multi-line batch, zero LLM calls)
      if (!event.media) {
        const rawLines = trimmedDm
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (rawLines.length >= 1 && rawLines.length <= 20) {
          const parsedActions = rawLines.map((l) =>
            this.parseAdminStagingMemberActionLine(l)
          );
          if (parsedActions.every((a) => a !== null)) {
            const validActions = parsedActions.filter(
              (a): a is NonNullable<typeof a> => a !== null
            );

            // Do not hijack loose identity sentences (e.g. "M3 è l'amministratore del palazzo")
            // if the RHS does not match an existing household and the LLM Command Router can handle it.
            let shouldDeferToLlm = false;
            const inferredLinks = validActions.filter(
              (a): a is Extract<typeof a, { kind: "link" }> =>
                a.kind === "link" &&
                Boolean(a.inferredFromIdentity) &&
                !a.isSelfHousehold
            );
            if (
              inferredLinks.length > 0 &&
              this.llm.isConfigured &&
              this.llm.parseAdminStagingCommands
            ) {
              const households = await this.repo.listHouseholds(targetGroup.id);
              const allResolved = inferredLinks.every((a) =>
                Boolean(this.resolveAdminHouseholdSelector(a.householdQuery, households).household)
              );
              if (!allResolved) {
                shouldDeferToLlm = true;
              }
            }

            if (!shouldDeferToLlm) {
              const requiresConfirmation =
                wasAutoResumed || validActions.some((a) => a.kind === "remove");
              if (requiresConfirmation) {
                const commands: ParsedAdminStagingCommand[] = validActions.map((action) => {
                  if (action.kind === "link") {
                    return {
                      command: "link_member" as const,
                      memberSelector: action.memberQuery,
                      householdSelector: action.isSelfHousehold
                        ? "__SELF__"
                        : action.householdQuery,
                      displayNameHint: action.displayNameHint ?? null,
                    };
                  }
                  if (action.kind === "exempt") {
                    return {
                      command: "exempt_member" as const,
                      memberSelector: action.memberQuery,
                    };
                  }
                  if (action.kind === "remove") {
                    return {
                      command: "remove_member" as const,
                      memberSelector: action.memberQuery,
                    };
                  }
                  return {
                    command: "unlink_member" as const,
                    memberSelector: action.memberQuery,
                  };
                });
                const [members, households] = await Promise.all([
                  this.listOrderedAdminMembers(targetGroup.id),
                  this.repo.listHouseholds(targetGroup.id),
                ]);
                const { operations, errors } = await this.resolveAdminStagingLlmMutations({
                  target: targetGroup,
                  commands,
                  members,
                  households,
                  event,
                  now,
                });
                if (errors.length > 0 || operations.length === 0) {
                  const body =
                    errors.length > 0
                      ? errors.join("\n")
                      : "⚠️ Non sono riuscito a risolvere gli elementi indicati. Usa */silenzioso membri* per vedere gli indici.";
                  await adapter.sendDirectMessage(event.senderId, `${resumedPrefix}${body}`);
                  return true;
                }
                const pending: PendingAction = {
                  type: "admin_staging_commands",
                  operations,
                  stagingMeta: { channel: event.channel, adminUserId: event.senderId },
                  requestedBy: event.senderName,
                  requestedByUserId: event.senderId,
                  createdAtIso: now.toISOString(),
                };
                await this.repo.updateGroupOnboarding(targetGroup.id, {
                  pendingActionJson: JSON.stringify(pending),
                });
                await this.recordAnalytics({
                  eventType: "admin_auth",
                  channel: event.channel,
                  chatScope: "dm",
                  rawUserId: event.senderId,
                  rawGroupId: targetGroup.id,
                  action: wasAutoResumed
                    ? "silent_staging_autoresumed_preview"
                    : "silent_member_remove_preview",
                  status: "ok",
                });
                await adapter.sendDirectMessage(
                  event.senderId,
                  `${resumedPrefix}${this.formatAdminStagingPendingPreview(targetGroup, operations)}`
                );
                return true;
              }

              const results: string[] = [];
              for (const action of validActions) {
                if (action.kind === "link") {
                  results.push(
                    await this.executeAdminLinkMember({
                      target: targetGroup,
                      memberQuery: action.memberQuery,
                      householdQuery: action.householdQuery,
                      isSelfHousehold: action.isSelfHousehold,
                      displayNameHint: action.displayNameHint,
                      event,
                      expiresAtIso,
                    })
                  );
                } else if (action.kind === "exempt") {
                  results.push(
                    await this.executeAdminExemptMember({
                      target: targetGroup,
                      memberQuery: action.memberQuery,
                      event,
                      expiresAtIso,
                    })
                  );
                } else if (action.kind === "unlink") {
                  results.push(
                    await this.executeAdminUnlinkMember({
                      target: targetGroup,
                      memberQuery: action.memberQuery,
                      event,
                      expiresAtIso,
                    })
                  );
                }
              }
              const hasMutation = results.some(
                (r) => r.startsWith("✅") || r.startsWith("🚫") || r.startsWith("↩️")
              );
              const suffix = hasMutation
                ? `\n_(Nessun messaggio inviato al gruppo.)_`
                : "";
              await adapter.sendDirectMessage(
                event.senderId,
                `${results.join("\n")}${suffix}`
              );
              return true;
            }
          }
        }
      }

      // E3b. Natural-language members / uncovered households query
      if (
        !event.media &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        DM_STAGING_MEMBERS_QUERY_RE.test(trimmedDm)
      ) {
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        const report = await this.formatAdminStagingMembersReport(targetGroup);
        await adapter.sendDirectMessage(
          event.senderId,
          `${resumedPrefix}${this.appendStagingPendingReminder(report, targetGroup, now)}`
        );
        return true;
      }

      // E3c. Natural-language calendar link query
      if (
        !event.media &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        DM_STAGING_LINK_QUERY_RE.test(trimmedDm)
      ) {
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        const { webUrl, icsUrl } = await this.getCalendarUrls(targetGroup, now);
        const linkReply =
          `🔗 *Link calendario per "${targetGroup.name}"* (${targetGroup.remindersMuted ? "🔇 Muto" : "✅ Attivo"}):\n\n` +
          `🌐 *Web / PDF:* ${webUrl}\n` +
          `📲 *Abbonamento .ics:* ${icsUrl}`;
        await adapter.sendDirectMessage(
          event.senderId,
          `${resumedPrefix}${this.appendStagingPendingReminder(linkReply, targetGroup, now)}`
        );
        return true;
      }

      if (
        !event.media &&
        DM_STAGING_QUERY_RE.test(trimmedDm) &&
        !IMPORT_CALENDAR_RE.test(trimmedDm)
      ) {
        const mode = /\b(?:oggi|a\s+chi\s+tocca|chi\s+(?:è|e)\s+di\s+turno)\b/i.test(
          trimmedDm
        )
          ? "today"
          : /\bstato\s+del\s+gruppo\b/i.test(trimmedDm)
            ? "status"
            : "upcoming";
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        const report = await this.formatAdminStagingGroupReport(
          targetGroup,
          now,
          mode
        );
        await adapter.sendDirectMessage(
          event.senderId,
          `${resumedPrefix}${this.appendStagingPendingReminder(report, targetGroup, now)}`
        );
        return true;
      }

      // E4. Hybrid LLM Command Router fallback (closed library, preview + confirm on mutations)
      const isEllipticalWaste =
        DM_ELLIPTICAL_WASTE_RE.test(trimmedDm) &&
        !DM_ELLIPTICAL_EXCLUDE_RE.test(trimmedDm);
      if (
        !event.media &&
        !trimmedDm.startsWith("/") &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        !REGULATION_KEYWORD_RE.test(trimmedDm) &&
        !DM_GREETING_ONLY_RE.test(trimmedDm) &&
        !DM_META_OR_ACK_RE.test(trimmedDm) &&
        !DM_BOT_MESSAGE_META_RE.test(trimmedDm) &&
        !isEllipticalWaste &&
        this.llm.isConfigured &&
        this.llm.parseAdminStagingCommands
      ) {
        try {
          const [members, households] = await Promise.all([
            this.listOrderedAdminMembers(targetGroup.id),
            this.repo.listHouseholds(targetGroup.id),
          ]);
          const llmContext = this.buildAdminStagingLlmContext(
            targetGroup,
            members,
            households,
            event
          );
          const stagingBotName = await this.resolveBotName(targetGroup.channel);
          const plan = await this.llm.parseAdminStagingCommands({
            messageText: trimmedDm,
            context: llmContext,
            botName: stagingBotName,
          });
          const readOnlyCmds = plan.commands.filter(
            (c) =>
              c.command === "list_members" ||
              c.command === "show_shifts" ||
              c.command === "show_status" ||
              c.command === "show_links"
          );
          const mutatingCmds = plan.commands.filter(
            (c) =>
              c.command === "create_household" ||
              c.command === "link_member" ||
              c.command === "exempt_member" ||
              c.command === "unlink_member" ||
              c.command === "remove_member" ||
              c.command === "set_municipality" ||
              c.command === "mute_group" ||
              c.command === "unmute_group" ||
              c.command === "send_group_welcome"
          );

          if (plan.understood && (readOnlyCmds.length > 0 || mutatingCmds.length > 0)) {
            await this.repo.upsertAdminSilentStaging({
              channel: event.channel,
              adminUserId: event.senderId,
              targetGroupId: targetGroup.id,
              armedSilentJoin: false,
              expiresAtIso,
            });

            const readChunks: string[] = [];
            for (const cmd of readOnlyCmds) {
              if (cmd.command === "list_members") {
                readChunks.push(await this.formatAdminStagingMembersReport(targetGroup));
              } else if (cmd.command === "show_shifts") {
                const mode = cmd.shiftScope === "today" ? "today" : "upcoming";
                readChunks.push(
                  await this.formatAdminStagingGroupReport(targetGroup, now, mode)
                );
              } else if (cmd.command === "show_status") {
                readChunks.push(
                  await this.formatAdminStagingGroupReport(targetGroup, now, "status")
                );
              } else if (cmd.command === "show_links") {
                const { webUrl, icsUrl } = await this.getCalendarUrls(targetGroup, now);
                readChunks.push(
                  `🔗 *Link calendario per "${targetGroup.name}"* (${targetGroup.remindersMuted ? "🔇 Muto" : "✅ Attivo"}):\n\n` +
                    `🌐 *Web / PDF:* ${webUrl}\n` +
                    `📲 *Abbonamento .ics:* ${icsUrl}`
                );
              }
            }

            if (mutatingCmds.length === 0) {
              await this.recordAnalytics({
                eventType: "admin_auth",
                channel: event.channel,
                chatScope: "dm",
                rawUserId: event.senderId,
                rawGroupId: targetGroup.id,
                action: "silent_llm_command_read",
                status: "ok",
              });
              await adapter.sendDirectMessage(
                event.senderId,
                `${resumedPrefix}${this.appendStagingPendingReminder(
                  readChunks.join("\n\n"),
                  targetGroup,
                  now
                )}`
              );
              return true;
            }

            const { operations, errors } = await this.resolveAdminStagingLlmMutations({
              target: targetGroup,
              commands: mutatingCmds,
              members,
              households,
              event,
              now,
            });
            if (errors.length > 0 || operations.length === 0) {
              const parts = [...readChunks];
              if (errors.length > 0) {
                parts.push(errors.join("\n"));
              } else {
                parts.push(
                  "⚠️ Non sono riuscito a risolvere gli elementi indicati. Usa */silenzioso membri* per vedere gli indici."
                );
              }
              await adapter.sendDirectMessage(
                event.senderId,
                `${resumedPrefix}${parts.join("\n\n")}`
              );
              return true;
            }

            const pending: PendingAction = {
              type: "admin_staging_commands",
              operations,
              stagingMeta: { channel: event.channel, adminUserId: event.senderId },
              requestedBy: event.senderName,
              requestedByUserId: event.senderId,
              createdAtIso: now.toISOString(),
            };
            await this.repo.updateGroupOnboarding(targetGroup.id, {
              pendingActionJson: JSON.stringify(pending),
            });
            await this.recordAnalytics({
              eventType: "admin_auth",
              channel: event.channel,
              chatScope: "dm",
              rawUserId: event.senderId,
              rawGroupId: targetGroup.id,
              action: "silent_llm_command_preview",
              status: "ok",
            });
            const preview = this.formatAdminStagingPendingPreview(
              targetGroup,
              operations
            );
            const parts = [...readChunks, preview];
            await adapter.sendDirectMessage(
              event.senderId,
              `${resumedPrefix}${parts.join("\n\n")}`
            );
            return true;
          }

          if (
            !plan.understood &&
            plan.clarificationQuestion &&
            /\b(?:nucle[oi]|membr\w*|associ\w*|colleg\w*|scolleg\w*|dissoci\w*|esent\w*|grupp\w*|condomin\w*|comun\w*|turn[oi]|calendari\w*|benvenut\w*|messagg\w*|annunci\w*|attiv\w*|disattiv\w*|mut\w*|silenz\w*|staging)\b/i.test(
              trimmedDm
            )
          ) {
            await this.repo.upsertAdminSilentStaging({
              channel: event.channel,
              adminUserId: event.senderId,
              targetGroupId: targetGroup.id,
              armedSilentJoin: false,
              expiresAtIso,
            });
            await adapter.sendDirectMessage(
              event.senderId,
              `${resumedPrefix}${this.appendStagingPendingReminder(
                plan.clarificationQuestion,
                targetGroup,
                now
              )}`
            );
            return true;
          }
        } catch (err) {
          await this.recordAnalytics({
            eventType: "admin_auth",
            channel: event.channel,
            chatScope: "dm",
            rawUserId: event.senderId,
            rawGroupId: targetGroup.id,
            action: "silent_llm_command_error",
            status: "error",
            errorCode: sanitizeErrorCode(err),
          });
        }
      }

      // E3d. Helpful admin staging syntax fallback instead of non-admin privacy block
      const isMemberStagingQuery =
        !event.media &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        /\b(?:nucle[oi]|membr\w*|associ\w*|colleg\w*|scolleg\w*|dissoci\w*|esent\w*)\b/i.test(
          trimmedDm
        );
      if (isMemberStagingQuery) {
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          `${resumedPrefix}${this.appendStagingPendingReminder(
            `ℹ️ Non ho capito l'operazione sui membri per *${targetGroup.name}*.\n\n` +
              `Esempi rapidi:\n` +
              `• _mostrami i membri non associati_\n` +
              `• _+39... è nel nucleo con Nome_\n` +
              `• _Nome +39... è nel mio nucleo_\n` +
              `• _esenta M4_ / _scollega M2_`,
            targetGroup,
            now
          )}`
        );
        return true;
      }

      if (
        !event.media &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        !REGULATION_KEYWORD_RE.test(trimmedDm) &&
        !DM_PUBLIC_COLLECTION_RE.test(trimmedDm) &&
        !DM_BOT_MESSAGE_META_RE.test(trimmedDm) &&
        /\b(?:grupp\w*|benvenut\w*|annunci\w*|staging)\b/i.test(trimmedDm)
      ) {
        await this.repo.upsertAdminSilentStaging({
          channel: event.channel,
          adminUserId: event.senderId,
          targetGroupId: targetGroup.id,
          armedSilentJoin: false,
          expiresAtIso,
        });
        await adapter.sendDirectMessage(
          event.senderId,
          `${resumedPrefix}${this.appendStagingPendingReminder(
            `ℹ️ Stai gestendo in modalità admin *${targetGroup.name}*.\n\n` +
              `Ecco cosa puoi chiedermi qui in chat privata:\n` +
              `• _manda un messaggio di benvenuto nel gruppo_\n` +
              `• _attiva il gruppo_ / _metti il gruppo in silenzio_\n` +
              `• _mostra membri_, _turni_, _stato_ o _link calendario_`,
            targetGroup,
            now
          )}`
        );
        return true;
      }

      // E3e. Guard near confirm/cancel typos and short acknowledgements while a staging action is pending
      if (
        hasPending &&
        !event.media &&
        !WASTE_QUESTION_RE.test(trimmedDm) &&
        !REGULATION_KEYWORD_RE.test(trimmedDm) &&
        !DM_PUBLIC_COLLECTION_RE.test(trimmedDm) &&
        (isNearConfirmOrCancelTypo(trimmedDm) || DM_META_OR_ACK_RE.test(trimmedDm))
      ) {
        const pendingAction = parsePendingAction(targetGroup.pendingActionJson);
        if (!(pendingAction && isPendingActionExpired(pendingAction, now))) {
          await adapter.sendDirectMessage(
            event.senderId,
            `⏳ *Modifica in attesa di conferma — "${targetGroup.name}"*\n\n` +
              `• ${describePendingAction(targetGroup) ?? "operazione in staging"}\n\n` +
              `✅ Rispondi *"confermo"* per applicare in silenzio, oppure *"annulla"* per annullare.`
          );
          return true;
        }
      }
    }

    return false;
  }
}
