/**
 * D1 SQLite repository for multi-tenant condominium data.
 */

import type {
  AdminSilentStaging,
  CensusStatus,
  CollectionFrequency,
  CollectionRule,
  CondoGroup,
  GroupMember,
  HolidayOverride,
  Household,
  OnboardingState,
  Shift,
  ShiftSwap,
  ShiftWithHousehold,
  SwapStatus,
} from "../types/domain.js";
import type { ChannelName, GroupParticipant } from "../types/channel.js";
import { addDays, formatIsoDate, parseIsoDate } from "../calendar/engine.js";

export interface ShiftCoverageSummary {
  count: number;
  firstDate: string | null;
  lastDate: string | null;
  lastHouseholdId: string | null;
}

export interface MunicipalRegulationRecord {
  normalizedKey: string;
  municipalityName: string;
  wasteRulesText: string;
  wasteRulesSummary: string | null;
}

const MUNICIPALITY_STOPWORDS = new Set([
  "comune",
  "di",
  "citta",
  "municipio",
  "provincia",
]);

export function normalizeMunicipalityKey(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function municipalityTokens(name: string): string[] {
  const tokens = normalizeMunicipalityKey(name)
    .split(/\s+/)
    .filter(Boolean);
  const filtered = tokens.filter((t) => !MUNICIPALITY_STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : tokens;
}

function stripParentheticalSuffix(name: string): string {
  return name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

export function municipalitiesMatch(a: string, b: string): boolean {
  const aBaseTokens = municipalityTokens(stripParentheticalSuffix(a));
  const bBaseTokens = municipalityTokens(stripParentheticalSuffix(b));
  if (aBaseTokens.length > 0 && bBaseTokens.length > 0) {
    if (
      aBaseTokens.length === bBaseTokens.length &&
      aBaseTokens.every((t, idx) => t === bBaseTokens[idx])
    ) {
      return true;
    }
  }
  const aTokens = municipalityTokens(a);
  const bTokens = municipalityTokens(b);
  if (aTokens.length === 0 || bTokens.length === 0) return false;
  return (
    aTokens.length === bTokens.length &&
    aTokens.every((t, idx) => t === bTokens[idx])
  );
}

export interface MunicipalStreetScheduleRecord {
  id: string;
  municipalityKey: string;
  streetName: string;
  streetNormalized: string;
  district: string;
  zoneName: string;
  scheduleSummary: string;
  notes: string | null;
  sourceUrl: string | null;
}

const STREET_PREFIX_SET = new Set([
  "via",
  "viale",
  "piazza",
  "piazzale",
  "piazzetta",
  "strada",
  "stradella",
  "stradone",
  "vicolo",
  "corso",
  "largo",
  "lungadige",
  "contrada",
  "corte",
  "corticella",
  "salita",
  "borgo",
  "galleria",
]);

const STREET_CORE_STOPWORDS = new Set([
  "questa",
  "questo",
  "mia",
  "tua",
  "loro",
  "zona",
  "citta",
  "comune",
  "casa",
]);

const STREET_GENERIC_TOKENS = new Set([
  "della",
  "delle",
  "degli",
  "dello",
  "dell",
  "santa",
  "santo",
  "monte",
  "porta",
  "san",
  "don",
  "fratelli",
  "generale",
  "brigata",
  "nuova",
  "nuovo",
  "vecchia",
  "vecchio",
  "borgo",
]);

export function normalizeStreetName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\bp\.?\s*zza\b/g, "piazza")
    .replace(/\bs\.?\s*da\b/g, "strada")
    .replace(/\bc\.?\s*da\b/g, "contrada")
    .replace(/\bv\.?\s*le\b/g, "viale")
    .replace(/\bc\.?\s*so\b/g, "corso")
    .replace(/\bl\.?\s*go\b/g, "largo")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractStreetSearchTerms(queryText: string): string[] {
  if (!queryText.trim()) return [];
  const re =
    /(?:^|[\s"'(\[.,;:])((?:via|viale|v\.?le|piazza|piazzale|piazzetta|p\.?zza|strada|stradella|s\.?da|stradone|vicolo|corso|c\.?so|largo|l\.?go|lungadige|contrada|c\.?da|corte|corticella|salita|borgo|galleria)\s+[a-zA-ZÀ-ÿ0-9'’.\- ]{2,60})/gi;

  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    const clean = term.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    terms.push(clean);
  };

  let match: RegExpExecArray | null;
  while ((match = re.exec(queryText)) !== null) {
    let phrase = match[1] ?? "";
    // Cut at punctuation, newline, house numbers, or trailing question clauses
    phrase = phrase.split(/[,?!;"\)\]\r\n]/)[0] ?? "";
    phrase = phrase.replace(/\b(?:n\.?|civ\.?|civico)\s*\d.*$/i, "");
    phrase = phrase.replace(
      /\b(?:quando|passano|passa|ritiro|raccolta|rifiuti|calendario|giorni|orari|zona|circoscrizione|comune|questa|questo|dove)\b.*$/i,
      ""
    );
    phrase = phrase.replace(/\bin\s+(?:questa|questo|che|quale)\b.*$/i, "");
    phrase = phrase.replace(/\s+\d+[a-z]?(?:\s*\/\s*[a-z0-9]+)?\s*$/i, "");

    const normalized = normalizeStreetName(phrase);
    if (!normalized) continue;

    const parts = normalized.split(" ").filter(Boolean);
    if (parts.length < 2 || !STREET_PREFIX_SET.has(parts[0]!)) continue;

    const coreParts = parts.slice(1);
    const core = coreParts.join(" ");
    if (core.length < 3 || STREET_CORE_STOPWORDS.has(core)) continue;

    push(normalized);
    push(core);

    if (coreParts.length >= 2) {
      for (let i = coreParts.length - 1; i >= 0; i--) {
        const tok = coreParts[i]!;
        if (tok.length >= 4 && !STREET_GENERIC_TOKENS.has(tok) && !STREET_CORE_STOPWORDS.has(tok)) {
          push(tok);
          break;
        }
      }
    }
    if (terms.length >= 6) break;
  }

  return terms.slice(0, 6);
}

const LOCALITY_STOPWORDS = new Set([
  "il", "lo", "la", "i", "gli", "le", "un", "uno", "una",
  "di", "a", "da", "in", "con", "su", "per", "tra", "fra",
  "del", "della", "dello", "dei", "degli", "delle",
  "al", "alla", "allo", "ai", "agli", "alle",
  "nel", "nella", "nello", "nei", "negli", "nelle",
  "sul", "sulla", "sullo", "sui", "sugli", "sulle",
  "che", "chi", "come", "dove", "quando", "quale", "quali", "quanto", "quanti",
  "questo", "questa", "questi", "queste", "quello", "quella",
  "sono", "siamo", "abito", "vivo", "casa", "mia", "mio",
  "zona", "quartiere", "frazione", "circoscrizione", "comune", "citta",
  "verona", "amia", "porta", "raccolta", "ritiro", "calendario",
  "giorni", "giorno", "orari", "orario", "passa", "passano",
  "buttare", "butto", "getto", "gettare", "metto", "mettere",
  "rifiuti", "rifiuto", "differenziata", "bidone", "bidoni",
  "cassonetti", "cassonetto", "carta", "cartone", "plastica", "metalli",
  "lattine", "umido", "organico", "secco", "residuo",
  "indifferenziato", "indifferenziata", "vetro", "verde", "sfalci",
  "oggi", "domani", "ieri", "settimana", "sera", "mattina", "pomeriggio",
  "info", "informazioni", "sapere", "dimmi", "vorrei", "puoi", "posso",
  "ce", "ci", "si", "no", "non", "ma", "ed", "o", "e", "ho", "ha", "hai",
  "mio", "tuo", "suo", "nostro", "vostro", "loro", "perche", "cosa",
  "via", "viale", "piazza", "piazzale", "piazzetta", "strada", "vicolo", "corso", "largo",
]);

const LOCALITY_EDGE_STOPWORDS = new Set([
  ...LOCALITY_STOPWORDS,
  "de", "d", "s",
]);

// Tokens allowed as the leading word of a multi-word locality (e.g., "La Sorte", "San Massimo", "Città Antica").
const LOCALITY_LEADING_ALLOWED = new Set(["la", "citta", "ca", "borgo", "san", "santa", "santo", "basse", "ponte", "porto", "madonna", "zai", "ansa", "piazza"]);

export function extractLocalitySearchTerms(queryText: string): string[] {
  const normalized = normalizeStreetName(queryText);
  if (!normalized) return [];
  const words = normalized.split(" ").filter(Boolean);
  if (words.length === 0) return [];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (term: string) => {
    if (!term || seen.has(term)) return;
    seen.add(term);
    candidates.push(term);
  };

  // Prefer longer n-grams first so "santa maria in stelle" / "zai montorio" rank above shorter parts.
  for (let len = Math.min(4, words.length); len >= 1; len--) {
    for (let i = 0; i <= words.length - len; i++) {
      const slice = words.slice(i, i + len);
      const first = slice[0]!;
      const last = slice[slice.length - 1]!;
      if (len === 1) {
        if (first.length < 3 || LOCALITY_STOPWORDS.has(first)) continue;
        add(first);
      } else {
        if (LOCALITY_EDGE_STOPWORDS.has(first) && !LOCALITY_LEADING_ALLOWED.has(first)) {
          continue;
        }
        if (LOCALITY_EDGE_STOPWORDS.has(last)) continue;
        // Require at least one substantive non-stopword token.
        if (!slice.some((w) => !LOCALITY_STOPWORDS.has(w))) continue;
        add(slice.join(" "));
      }
      if (candidates.length >= 24) return candidates;
    }
  }

  return candidates;
}

function randomToken(bytesLength = 16): string {
  const bytes = new Uint8Array(bytesLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function mapGroup(row: Record<string, unknown>): CondoGroup {
  return {
    id: String(row.id),
    channel: String(row.channel),
    externalChatId: String(row.external_chat_id),
    name: String(row.name),
    publicToken: String(row.public_token),
    municipality: row.municipality ? String(row.municipality) : null,
    timezone: String(row.timezone),
    reminderTime: String(row.reminder_time),
    onboardingState: String(row.onboarding_state) as OnboardingState,
    pendingScheduleJson: row.pending_schedule_json
      ? String(row.pending_schedule_json)
      : null,
    pendingActionJson: row.pending_action_json
      ? String(row.pending_action_json)
      : null,
    wasteRulesText: row.waste_rules_text ? String(row.waste_rules_text) : null,
    wasteRulesSummary: row.waste_rules_summary ? String(row.waste_rules_summary) : null,
    lastReminderDate: row.last_reminder_date ? String(row.last_reminder_date) : null,
    remindersMuted: Number(row.reminders_muted ?? 0) === 1,
  };
}

function mapHousehold(row: Record<string, unknown>): Household {
  return {
    id: String(row.id),
    groupId: String(row.group_id),
    label: String(row.label),
    participates: Number(row.participates) === 1,
    rotationOrder: Number(row.rotation_order),
    notifyAllMembers: Number(row.notify_all_members) === 1,
  };
}

function mapMember(row: Record<string, unknown>): GroupMember {
  return {
    id: String(row.id),
    groupId: String(row.group_id),
    externalUserId: String(row.external_user_id),
    displayName: String(row.display_name),
    phoneOrHandle: row.phone_or_handle ? String(row.phone_or_handle) : null,
    householdId: row.household_id ? String(row.household_id) : null,
    isPrimaryContact: Number(row.is_primary_contact) === 1,
    participates:
      row.participates === null || row.participates === undefined
        ? null
        : Number(row.participates) === 1,
    censusStatus: String(row.census_status) as CensusStatus,
    dmSentAt: row.dm_sent_at ? String(row.dm_sent_at) : null,
    confirmedAt: row.confirmed_at ? String(row.confirmed_at) : null,
  };
}

export class CondoRepository {
  constructor(private readonly db: D1Database) {}

  // --- GROUPS ---

  async findOrCreateGroup(params: {
    channel: ChannelName;
    externalChatId: string;
    name: string;
    timezone: string;
    reminderTime: string;
    initialOnboardingState?: OnboardingState;
    remindersMuted?: boolean;
  }): Promise<{ group: CondoGroup; created: boolean }> {
    const existing = await this.getGroupByExternalChat(
      params.channel,
      params.externalChatId
    );
    if (existing) {
      const nextName = params.name.trim();
      if (nextName && nextName !== "Condominio" && nextName !== existing.name) {
        await this.db
          .prepare("UPDATE groups SET name = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(nextName, existing.id)
          .run();
        return { group: { ...existing, name: nextName }, created: false };
      }
      return { group: existing, created: false };
    }

    const id = crypto.randomUUID();
    const publicToken = randomToken(16);
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO groups (id, channel, external_chat_id, name, public_token, timezone, reminder_time, onboarding_state, reminders_muted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        params.channel,
        params.externalChatId,
        params.name || "Condominio",
        publicToken,
        params.timezone,
        params.reminderTime,
        params.initialOnboardingState ?? "census_in_progress",
        params.remindersMuted ? 1 : 0
      )
      .run();

    const created = Number(res.meta?.changes ?? 0) > 0;
    const group = await this.getGroupByExternalChat(
      params.channel,
      params.externalChatId
    );
    if (!group) {
      throw new Error("Failed to reload newly created group");
    }
    return { group, created };
  }

  async rotateGroupPublicToken(groupId: string): Promise<string> {
    const newToken = randomToken(16);
    await this.db
      .prepare("UPDATE groups SET public_token = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(newToken, groupId)
      .run();
    return newToken;
  }

  async migrateGroupChatId(
    channel: ChannelName,
    oldChatId: string,
    newChatId: string
  ): Promise<boolean> {
    if (!oldChatId || !newChatId || oldChatId === newChatId) return false;
    try {
      const existingTarget = await this.getGroupByExternalChat(channel, newChatId);
      if (existingTarget) return false;
      const res = await this.db
        .prepare(
          "UPDATE groups SET external_chat_id = ? WHERE channel = ? AND external_chat_id = ?"
        )
        .bind(newChatId, channel, oldChatId)
        .run();
      return Number(res.meta?.changes ?? 0) > 0;
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "group_chat_id_migration_failed",
          channel,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return false;
    }
  }

  async getGroupById(id: string): Promise<CondoGroup | null> {
    const row = await this.db
      .prepare("SELECT * FROM groups WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    return row ? mapGroup(row) : null;
  }

  async getGroupByExternalChat(
    channel: string,
    externalChatId: string
  ): Promise<CondoGroup | null> {
    const row = await this.db
      .prepare("SELECT * FROM groups WHERE channel = ? AND external_chat_id = ?")
      .bind(channel, externalChatId)
      .first<Record<string, unknown>>();
    return row ? mapGroup(row) : null;
  }

  async getGroupByPublicToken(token: string): Promise<CondoGroup | null> {
    const row = await this.db
      .prepare("SELECT * FROM groups WHERE public_token = ?")
      .bind(token)
      .first<Record<string, unknown>>();
    return row ? mapGroup(row) : null;
  }

  async listAllGroups(): Promise<CondoGroup[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM groups ORDER BY created_at ASC")
      .all<Record<string, unknown>>();
    return (results ?? []).map(mapGroup);
  }

  async updateGroupOnboarding(
    groupId: string,
    patch: {
      onboardingState?: OnboardingState;
      municipality?: string | null;
      pendingScheduleJson?: string | null;
      pendingActionJson?: string | null;
      wasteRulesText?: string | null;
      wasteRulesSummary?: string | null;
      lastReminderDate?: string | null;
      remindersMuted?: boolean;
    }
  ): Promise<void> {
    const fields: string[] = [];
    const values: unknown[] = [];

    if (patch.onboardingState !== undefined) {
      fields.push("onboarding_state = ?");
      values.push(patch.onboardingState);
    }
    if (patch.municipality !== undefined) {
      fields.push("municipality = ?");
      values.push(patch.municipality);
    }
    if (patch.pendingScheduleJson !== undefined) {
      fields.push("pending_schedule_json = ?");
      values.push(patch.pendingScheduleJson);
    }
    if (patch.pendingActionJson !== undefined) {
      fields.push("pending_action_json = ?");
      values.push(patch.pendingActionJson);
    }
    if (patch.wasteRulesText !== undefined) {
      fields.push("waste_rules_text = ?");
      values.push(patch.wasteRulesText);
    }
    if (patch.wasteRulesSummary !== undefined) {
      fields.push("waste_rules_summary = ?");
      values.push(patch.wasteRulesSummary);
    } else if (patch.wasteRulesText !== undefined) {
      fields.push("waste_rules_summary = ?");
      values.push(null);
    }
    if (patch.lastReminderDate !== undefined) {
      fields.push("last_reminder_date = ?");
      values.push(patch.lastReminderDate);
    }
    if (patch.remindersMuted !== undefined) {
      fields.push("reminders_muted = ?");
      values.push(patch.remindersMuted ? 1 : 0);
    }
    if (fields.length === 0) return;

    fields.push("updated_at = datetime('now')");
    values.push(groupId);

    await this.db
      .prepare(`UPDATE groups SET ${fields.join(", ")} WHERE id = ?`)
      .bind(...values)
      .run();
  }

  // --- MEMBERS & HOUSEHOLDS ---

  async upsertParticipants(
    groupId: string,
    participants: GroupParticipant[]
  ): Promise<number> {
    const botIds = participants
      .filter((p) => p.isBot && p.externalUserId)
      .map((p) => p.externalUserId);
    const valid = participants.filter((p) => !p.isBot && p.externalUserId);
    if (botIds.length === 0 && valid.length === 0) return 0;

    const existingRows = valid.length > 0 ? await this.listMembers(groupId) : [];
    const existingIds = new Set(existingRows.map((m) => m.externalUserId));

    const stmts: D1PreparedStatement[] = [];
    let inserted = 0;

    for (const botId of botIds) {
      stmts.push(
        this.db
          .prepare("DELETE FROM members WHERE group_id = ? AND external_user_id = ?")
          .bind(groupId, botId)
      );
    }

    for (const p of valid) {
      if (!existingIds.has(p.externalUserId)) {
        inserted++;
        existingIds.add(p.externalUserId);
      }
      const displayName = p.displayName || p.externalUserId;
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO members (id, group_id, external_user_id, display_name, phone_or_handle, census_status)
             VALUES (?, ?, ?, ?, ?, 'pending')
             ON CONFLICT(group_id, external_user_id)
             DO UPDATE SET
               display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE members.display_name END,
               phone_or_handle = COALESCE(excluded.phone_or_handle, members.phone_or_handle)`
          )
          .bind(
            crypto.randomUUID(),
            groupId,
            p.externalUserId,
            displayName,
            p.phoneOrHandle ?? null
          )
      );
    }

    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }
    return inserted;
  }

  async getMemberByExternalUser(
    groupId: string,
    externalUserId: string
  ): Promise<GroupMember | null> {
    const row = await this.db
      .prepare("SELECT * FROM members WHERE group_id = ? AND external_user_id = ?")
      .bind(groupId, externalUserId)
      .first<Record<string, unknown>>();
    return row ? mapMember(row) : null;
  }

  async findMembersByExternalUserAcrossGroups(
    externalUserId: string,
    channel?: string
  ): Promise<Array<{ member: GroupMember; group: CondoGroup }>> {
    const sql = channel
      ? `SELECT m.*, g.channel as g_channel, g.external_chat_id as g_chat_id,
                g.name as g_name, g.public_token as g_token, g.municipality as g_muni,
                g.timezone as g_tz, g.reminder_time as g_rem, g.onboarding_state as g_state,
                g.pending_schedule_json as g_pending,
                g.pending_action_json as g_pending_action,
                g.waste_rules_text as g_rules,
                g.waste_rules_summary as g_rules_summary,
                g.last_reminder_date as g_last_rem
         FROM members m
         JOIN groups g ON g.id = m.group_id
         WHERE m.external_user_id = ? AND g.channel = ?
         ORDER BY CASE m.census_status WHEN 'dm_sent' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END`
      : `SELECT m.*, g.channel as g_channel, g.external_chat_id as g_chat_id,
                g.name as g_name, g.public_token as g_token, g.municipality as g_muni,
                g.timezone as g_tz, g.reminder_time as g_rem, g.onboarding_state as g_state,
                g.pending_schedule_json as g_pending,
                g.pending_action_json as g_pending_action,
                g.waste_rules_text as g_rules,
                g.waste_rules_summary as g_rules_summary,
                g.last_reminder_date as g_last_rem
         FROM members m
         JOIN groups g ON g.id = m.group_id
         WHERE m.external_user_id = ?
         ORDER BY CASE m.census_status WHEN 'dm_sent' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END`;
    const stmt = channel
      ? this.db.prepare(sql).bind(externalUserId, channel)
      : this.db.prepare(sql).bind(externalUserId);
    const { results } = await stmt.all<Record<string, unknown>>();

    return (results ?? []).map((row) => ({
      member: mapMember(row),
      group: {
        id: String(row.group_id),
        channel: String(row.g_channel),
        externalChatId: String(row.g_chat_id),
        name: String(row.g_name),
        publicToken: String(row.g_token),
        municipality: row.g_muni ? String(row.g_muni) : null,
        timezone: String(row.g_tz),
        reminderTime: String(row.g_rem),
        onboardingState: String(row.g_state) as OnboardingState,
        pendingScheduleJson: row.g_pending ? String(row.g_pending) : null,
        pendingActionJson: row.g_pending_action ? String(row.g_pending_action) : null,
        wasteRulesText: row.g_rules ? String(row.g_rules) : null,
        wasteRulesSummary: row.g_rules_summary ? String(row.g_rules_summary) : null,
        lastReminderDate: row.g_last_rem ? String(row.g_last_rem) : null,
      },
    }));
  }

  async listMembers(groupId: string): Promise<GroupMember[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM members WHERE group_id = ? ORDER BY display_name ASC")
      .bind(groupId)
      .all<Record<string, unknown>>();
    return (results ?? []).map(mapMember);
  }

  async listPendingCensusMembers(
    groupId: string,
    limit: number
  ): Promise<GroupMember[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM members
         WHERE group_id = ? AND census_status = 'pending'
         ORDER BY display_name ASC
         LIMIT ?`
      )
      .bind(groupId, limit)
      .all<Record<string, unknown>>();
    return (results ?? []).map(mapMember);
  }

  async markMemberDmSent(memberId: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE members SET census_status = 'dm_sent', dm_sent_at = datetime('now') WHERE id = ?`
      )
      .bind(memberId)
      .run();
  }

  async markMemberDmFailed(memberId: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE members SET census_status = 'dm_failed', dm_sent_at = datetime('now') WHERE id = ? AND census_status = 'pending'`
      )
      .bind(memberId)
      .run();
  }

  async listHouseholds(groupId: string): Promise<Household[]> {
    const { results } = await this.db
      .prepare(
        "SELECT * FROM households WHERE group_id = ? ORDER BY rotation_order ASC, label ASC"
      )
      .bind(groupId)
      .all<Record<string, unknown>>();
    return (results ?? []).map(mapHousehold);
  }

  async createHousehold(params: {
    groupId: string;
    label: string;
    participates: boolean;
    notifyAllMembers?: boolean;
    rotationOrder?: number;
  }): Promise<Household> {
    const id = crypto.randomUUID();
    if (params.rotationOrder !== undefined) {
      await this.db
        .prepare(
          `INSERT INTO households (id, group_id, label, participates, rotation_order, notify_all_members)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          params.groupId,
          params.label,
          params.participates ? 1 : 0,
          params.rotationOrder,
          params.notifyAllMembers ? 1 : 0
        )
        .run();
      return {
        id,
        groupId: params.groupId,
        label: params.label,
        participates: params.participates,
        rotationOrder: params.rotationOrder,
        notifyAllMembers: Boolean(params.notifyAllMembers),
      };
    }

    await this.db
      .prepare(
        `INSERT INTO households (id, group_id, label, participates, rotation_order, notify_all_members)
         VALUES (
           ?, ?, ?, ?,
           COALESCE((SELECT MAX(rotation_order) FROM households WHERE group_id = ?), -1) + 1,
           ?
         )`
      )
      .bind(
        id,
        params.groupId,
        params.label,
        params.participates ? 1 : 0,
        params.groupId,
        params.notifyAllMembers ? 1 : 0
      )
      .run();

    const inserted = await this.db
      .prepare("SELECT * FROM households WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();

    if (inserted) return mapHousehold(inserted);
    return {
      id,
      groupId: params.groupId,
      label: params.label,
      participates: params.participates,
      rotationOrder: 0,
      notifyAllMembers: Boolean(params.notifyAllMembers),
    };
  }

  async assignMemberToHousehold(params: {
    memberId: string;
    groupId?: string;
    householdId: string | null;
    participates: boolean;
    isPrimaryContact: boolean;
    censusStatus: CensusStatus;
    displayName?: string;
  }): Promise<void> {
    const trimmedName = params.displayName?.trim() || "";
    if (params.groupId) {
      if (trimmedName) {
        await this.db
          .prepare(
            `UPDATE members
             SET household_id = ?, participates = ?, is_primary_contact = ?,
                 census_status = ?, display_name = ?, confirmed_at = datetime('now')
             WHERE id = ? AND group_id = ?`
          )
          .bind(
            params.householdId,
            params.participates ? 1 : 0,
            params.isPrimaryContact ? 1 : 0,
            params.censusStatus,
            trimmedName,
            params.memberId,
            params.groupId
          )
          .run();
        return;
      }
      await this.db
        .prepare(
          `UPDATE members
           SET household_id = ?, participates = ?, is_primary_contact = ?,
               census_status = ?, confirmed_at = datetime('now')
           WHERE id = ? AND group_id = ?`
        )
        .bind(
          params.householdId,
          params.participates ? 1 : 0,
          params.isPrimaryContact ? 1 : 0,
          params.censusStatus,
          params.memberId,
          params.groupId
        )
        .run();
      return;
    }
    if (trimmedName) {
      await this.db
        .prepare(
          `UPDATE members
           SET household_id = ?, participates = ?, is_primary_contact = ?,
               census_status = ?, display_name = ?, confirmed_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          params.householdId,
          params.participates ? 1 : 0,
          params.isPrimaryContact ? 1 : 0,
          params.censusStatus,
          trimmedName,
          params.memberId
        )
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE members
         SET household_id = ?, participates = ?, is_primary_contact = ?,
             census_status = ?, confirmed_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        params.householdId,
        params.participates ? 1 : 0,
        params.isPrimaryContact ? 1 : 0,
        params.censusStatus,
        params.memberId
      )
      .run();
  }

  async unlinkMember(memberId: string, groupId: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE members
         SET household_id = NULL, participates = NULL, is_primary_contact = 0,
             census_status = 'pending', confirmed_at = NULL
         WHERE id = ? AND group_id = ?`
      )
      .bind(memberId, groupId)
      .run();
  }

  async deleteMember(memberId: string, groupId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM members WHERE id = ? AND group_id = ?")
      .bind(memberId, groupId)
      .run();
  }

  async setHouseholdParticipates(
    householdId: string,
    participates: boolean,
    groupId?: string
  ): Promise<void> {
    if (groupId) {
      await this.db
        .prepare("UPDATE households SET participates = ? WHERE id = ? AND group_id = ?")
        .bind(participates ? 1 : 0, householdId, groupId)
        .run();
      return;
    }
    await this.db
      .prepare("UPDATE households SET participates = ? WHERE id = ?")
      .bind(participates ? 1 : 0, householdId)
      .run();
  }

  async updateHouseholdRotationOrder(
    householdId: string,
    rotationOrder: number,
    groupId?: string
  ): Promise<void> {
    if (groupId) {
      await this.db
        .prepare("UPDATE households SET rotation_order = ? WHERE id = ? AND group_id = ?")
        .bind(rotationOrder, householdId, groupId)
        .run();
      return;
    }
    await this.db
      .prepare("UPDATE households SET rotation_order = ? WHERE id = ?")
      .bind(rotationOrder, householdId)
      .run();
  }

  async getHouseholdContacts(
    householdId: string,
    groupId?: string
  ): Promise<GroupMember[]> {
    const stmt = groupId
      ? this.db
          .prepare(
            `SELECT * FROM members
             WHERE household_id = ? AND group_id = ?
             ORDER BY is_primary_contact DESC, display_name ASC`
          )
          .bind(householdId, groupId)
      : this.db
          .prepare(
            `SELECT * FROM members
             WHERE household_id = ?
             ORDER BY is_primary_contact DESC, display_name ASC`
          )
          .bind(householdId);
    const { results } = await stmt.all<Record<string, unknown>>();
    return (results ?? []).map(mapMember);
  }

  async getHouseholdContactsForGroup(
    groupId: string
  ): Promise<Map<string, GroupMember[]>> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM members
         WHERE group_id = ? AND household_id IS NOT NULL
         ORDER BY is_primary_contact DESC, display_name ASC`
      )
      .bind(groupId)
      .all<Record<string, unknown>>();
    const byHousehold = new Map<string, GroupMember[]>();
    for (const row of results ?? []) {
      const member = mapMember(row);
      if (!member.householdId) continue;
      const list = byHousehold.get(member.householdId) ?? [];
      list.push(member);
      byHousehold.set(member.householdId, list);
    }
    return byHousehold;
  }

  async updateGroupReminderTime(groupId: string, reminderTime: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE groups SET reminder_time = ?, updated_at = datetime('now') WHERE id = ?`
      )
      .bind(reminderTime, groupId)
      .run();
  }

  // --- MUNICIPAL COLLECTION RULES & HOLIDAYS ---

  async replaceMunicipalSchedule(
    groupId: string,
    rules: Array<{
      weekday: number;
      binName: string;
      frequency: CollectionFrequency;
      notes?: string | null;
    }>,
    holidays: Array<{
      originalDate: string;
      movedToDate: string | null;
      binName?: string | null;
      note: string;
    }>
  ): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db.prepare("DELETE FROM collection_rules WHERE group_id = ?").bind(groupId),
      this.db.prepare("DELETE FROM holiday_overrides WHERE group_id = ?").bind(groupId),
    ];

    for (const r of rules) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO collection_rules (id, group_id, weekday, bin_name, frequency, notes)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            groupId,
            r.weekday,
            r.binName,
            r.frequency,
            r.notes ?? null
          )
      );
    }

    for (const h of holidays) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO holiday_overrides (id, group_id, original_date, moved_to_date, bin_name, note)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            groupId,
            h.originalDate,
            h.movedToDate,
            h.binName ?? null,
            h.note
          )
      );
    }

    await this.db.batch(stmts);
  }

  async listCollectionRules(groupId: string): Promise<CollectionRule[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM collection_rules WHERE group_id = ? ORDER BY weekday ASC, bin_name ASC")
      .bind(groupId)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => ({
      id: String(r.id),
      groupId: String(r.group_id),
      weekday: Number(r.weekday),
      binName: String(r.bin_name),
      frequency: String(r.frequency) as CollectionFrequency,
      notes: r.notes ? String(r.notes) : null,
    }));
  }

  async listHolidayOverrides(groupId: string): Promise<HolidayOverride[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM holiday_overrides WHERE group_id = ? ORDER BY original_date ASC")
      .bind(groupId)
      .all<Record<string, unknown>>();
    return (results ?? []).map((h) => ({
      id: String(h.id),
      groupId: String(h.group_id),
      originalDate: String(h.original_date),
      movedToDate: h.moved_to_date ? String(h.moved_to_date) : null,
      binName: h.bin_name ? String(h.bin_name) : null,
      note: String(h.note),
    }));
  }

  // --- SHIFTS ---

  async replaceFutureShifts(
    groupId: string,
    fromDateIso: string,
    shifts: Omit<Shift, "id">[]
  ): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare("DELETE FROM shifts WHERE group_id = ? AND shift_date >= ?")
        .bind(groupId, fromDateIso),
    ];

    const ROWS_PER_INSERT = 12; // 12 * 7 = 84 bind params (under D1's 100-param limit)
    for (let i = 0; i < shifts.length; i += ROWS_PER_INSERT) {
      const chunk = shifts.slice(i, i + ROWS_PER_INSERT);
      const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
      const binds: unknown[] = [];
      for (const s of chunk) {
        binds.push(
          crypto.randomUUID(),
          s.groupId,
          s.shiftDate,
          s.binName,
          s.householdId,
          s.status,
          s.note
        );
      }
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO shifts (id, group_id, shift_date, bin_name, household_id, status, note)
             VALUES ${placeholders}`
          )
          .bind(...binds)
      );
    }

    await this.db.batch(stmts);
  }

  async getShiftsOnDate(
    groupId: string,
    isoDate: string
  ): Promise<ShiftWithHousehold[]> {
    const { results } = await this.db
      .prepare(
        `SELECT s.*, h.label AS household_label
         FROM shifts s
         JOIN households h ON h.id = s.household_id
         WHERE s.group_id = ? AND s.shift_date = ?
         ORDER BY s.bin_name ASC`
      )
      .bind(groupId, isoDate)
      .all<Record<string, unknown>>();

    return (results ?? []).map((r) => ({
      id: String(r.id),
      groupId: String(r.group_id),
      shiftDate: String(r.shift_date),
      binName: String(r.bin_name),
      householdId: String(r.household_id),
      status: String(r.status) as Shift["status"],
      note: r.note ? String(r.note) : null,
      householdLabel: String(r.household_label),
    }));
  }

  async listUpcomingShifts(
    groupId: string,
    fromDateIso: string,
    limit = 20
  ): Promise<ShiftWithHousehold[]> {
    const { results } = await this.db
      .prepare(
        `SELECT s.*, h.label AS household_label
         FROM shifts s
         JOIN households h ON h.id = s.household_id
         WHERE s.group_id = ? AND s.shift_date >= ?
         ORDER BY s.shift_date ASC, s.bin_name ASC
         LIMIT ?`
      )
      .bind(groupId, fromDateIso, limit)
      .all<Record<string, unknown>>();

    return (results ?? []).map((r) => ({
      id: String(r.id),
      groupId: String(r.group_id),
      shiftDate: String(r.shift_date),
      binName: String(r.bin_name),
      householdId: String(r.household_id),
      status: String(r.status) as Shift["status"],
      note: r.note ? String(r.note) : null,
      householdLabel: String(r.household_label),
    }));
  }

  async getUpcomingShiftCoverage(
    groupId: string,
    fromDateIso: string
  ): Promise<ShiftCoverageSummary> {
    const agg = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MIN(shift_date) AS first_date, MAX(shift_date) AS last_date
         FROM shifts
         WHERE group_id = ? AND shift_date >= ?`
      )
      .bind(groupId, fromDateIso)
      .first<Record<string, unknown>>();

    const count = Number(agg?.cnt ?? 0);
    const firstDate = agg?.first_date ? String(agg.first_date) : null;
    const lastDate = agg?.last_date ? String(agg.last_date) : null;

    if (count === 0) {
      return { count: 0, firstDate: null, lastDate: null, lastHouseholdId: null };
    }

    const lastRow = await this.db
      .prepare(
        `SELECT household_id
         FROM shifts
         WHERE group_id = ? AND shift_date >= ?
         ORDER BY shift_date DESC, bin_name DESC
         LIMIT 1`
      )
      .bind(groupId, fromDateIso)
      .first<Record<string, unknown>>();

    return {
      count,
      firstDate,
      lastDate,
      lastHouseholdId: lastRow?.household_id ? String(lastRow.household_id) : null,
    };
  }

  async getNextShiftForHousehold(
    groupId: string,
    householdId: string,
    fromDateIso: string
  ): Promise<ShiftWithHousehold | null> {
    const row = await this.db
      .prepare(
        `SELECT s.*, h.label AS household_label
         FROM shifts s
         JOIN households h ON h.id = s.household_id
         WHERE s.group_id = ? AND s.household_id = ? AND s.shift_date >= ? AND s.status = 'scheduled'
         ORDER BY s.shift_date ASC
         LIMIT 1`
      )
      .bind(groupId, householdId, fromDateIso)
      .first<Record<string, unknown>>();

    if (!row) return null;
    return {
      id: String(row.id),
      groupId: String(row.group_id),
      shiftDate: String(row.shift_date),
      binName: String(row.bin_name),
      householdId: String(row.household_id),
      status: String(row.status) as Shift["status"],
      note: row.note ? String(row.note) : null,
      householdLabel: String(row.household_label),
    };
  }

  async markHouseholdShiftsCompleted(
    groupId: string,
    householdId: string,
    isoDate: string
  ): Promise<number> {
    const res = await this.db
      .prepare(
        `UPDATE shifts SET status = 'completed'
         WHERE group_id = ? AND household_id = ? AND shift_date = ? AND status = 'scheduled'`
      )
      .bind(groupId, householdId, isoDate)
      .run();
    return res.meta.changes ?? 0;
  }

  // --- SHIFT SWAPS ---

  async createShiftSwap(params: {
    groupId: string;
    requesterHouseholdId: string;
    targetHouseholdId: string;
    requesterWeekStart: string;
    targetWeekStart: string;
  }): Promise<ShiftSwap> {
    const id = crypto.randomUUID();
    await this.db
      .prepare(
        `INSERT INTO shift_swaps (id, group_id, requester_household_id, target_household_id, requester_week_start, target_week_start, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`
      )
      .bind(
        id,
        params.groupId,
        params.requesterHouseholdId,
        params.targetHouseholdId,
        params.requesterWeekStart,
        params.targetWeekStart
      )
      .run();
    return { ...params, id, status: "pending" };
  }

  async findPendingSwapForTarget(
    groupId: string,
    targetHouseholdId: string
  ): Promise<ShiftSwap | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM shift_swaps
         WHERE group_id = ? AND target_household_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(groupId, targetHouseholdId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id),
      groupId: String(row.group_id),
      requesterHouseholdId: String(row.requester_household_id),
      targetHouseholdId: String(row.target_household_id),
      requesterWeekStart: String(row.requester_week_start),
      targetWeekStart: String(row.target_week_start),
      status: String(row.status) as SwapStatus,
    };
  }

  async applySwap(swap: ShiftSwap): Promise<boolean> {
    if (swap.requesterWeekStart === swap.targetWeekStart) {
      throw new Error("cannot_swap_same_week");
    }
    const reqEnd = formatIsoDate(addDays(parseIsoDate(swap.requesterWeekStart), 6));
    const tgtEnd = formatIsoDate(addDays(parseIsoDate(swap.targetWeekStart), 6));

    // Atomic compare-and-swap claim prevents double-accept or overwriting a rejected swap
    const claim = await this.db
      .prepare(
        `UPDATE shift_swaps
         SET status = 'accepted', resolved_at = datetime('now')
         WHERE id = ? AND group_id = ? AND status = 'pending'`
      )
      .bind(swap.id, swap.groupId)
      .run();
    if ((claim.meta?.changes ?? 0) !== 1) {
      return false;
    }

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE shifts
           SET household_id = ?,
               note = CASE WHEN note IS NULL OR note = '' THEN 'Scambio confermato' ELSE note || ' | Scambio confermato' END
           WHERE group_id = ? AND household_id = ? AND shift_date BETWEEN ? AND ? AND status != 'skipped'`
        )
        .bind(
          swap.targetHouseholdId,
          swap.groupId,
          swap.requesterHouseholdId,
          swap.requesterWeekStart,
          reqEnd
        ),
      this.db
        .prepare(
          `UPDATE shifts
           SET household_id = ?,
               note = CASE WHEN note IS NULL OR note = '' THEN 'Scambio confermato' ELSE note || ' | Scambio confermato' END
           WHERE group_id = ? AND household_id = ? AND shift_date BETWEEN ? AND ? AND status != 'skipped'`
        )
        .bind(
          swap.requesterHouseholdId,
          swap.groupId,
          swap.targetHouseholdId,
          swap.targetWeekStart,
          tgtEnd
        ),
    ]);
    return true;
  }

  async applyDirectSwap(params: {
    groupId: string;
    householdAId: string;
    weekAStart: string;
    householdBId: string;
    weekBStart: string;
    note?: string;
  }): Promise<void> {
    if (params.weekAStart === params.weekBStart) {
      throw new Error("cannot_swap_same_week");
    }
    const aEnd = formatIsoDate(addDays(parseIsoDate(params.weekAStart), 6));
    const bEnd = formatIsoDate(addDays(parseIsoDate(params.weekBStart), 6));
    const noteText = params.note ?? "Scambio confermato";

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE shifts
           SET household_id = ?, note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || ' | ' || ? END
           WHERE group_id = ? AND household_id = ? AND shift_date BETWEEN ? AND ? AND status = 'scheduled'`
        )
        .bind(
          params.householdBId,
          noteText,
          noteText,
          params.groupId,
          params.householdAId,
          params.weekAStart,
          aEnd
        ),
      this.db
        .prepare(
          `UPDATE shifts
           SET household_id = ?, note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || ' | ' || ? END
           WHERE group_id = ? AND household_id = ? AND shift_date BETWEEN ? AND ? AND status = 'scheduled'`
        )
        .bind(
          params.householdAId,
          noteText,
          noteText,
          params.groupId,
          params.householdBId,
          params.weekBStart,
          bEnd
        ),
      this.db
        .prepare(
          `INSERT INTO shift_swaps (
             id, group_id, requester_household_id, target_household_id,
             requester_week_start, target_week_start, status, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', datetime('now'))`
        )
        .bind(
          crypto.randomUUID(),
          params.groupId,
          params.householdAId,
          params.householdBId,
          params.weekAStart,
          params.weekBStart
        ),
    ]);
  }

  async reassignWeekShifts(params: {
    groupId: string;
    fromHouseholdId: string;
    toHouseholdId: string;
    weekStart: string;
    note: string;
  }): Promise<number> {
    const weekEnd = formatIsoDate(addDays(parseIsoDate(params.weekStart), 6));
    const res = await this.db
      .prepare(
        `UPDATE shifts
         SET household_id = ?, note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || ' | ' || ? END
         WHERE group_id = ? AND household_id = ? AND shift_date BETWEEN ? AND ? AND status = 'scheduled'`
      )
      .bind(
        params.toHouseholdId,
        params.note,
        params.note,
        params.groupId,
        params.fromHouseholdId,
        params.weekStart,
        weekEnd
      )
      .run();
    return res.meta.changes ?? 0;
  }

  async rejectSwap(swapId: string, groupId?: string): Promise<void> {
    if (groupId) {
      await this.db
        .prepare(
          `UPDATE shift_swaps SET status = 'rejected', resolved_at = datetime('now') WHERE id = ? AND group_id = ?`
        )
        .bind(swapId, groupId)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE shift_swaps SET status = 'rejected', resolved_at = datetime('now') WHERE id = ?`
      )
      .bind(swapId)
      .run();
  }

  // --- YEAR-END RECAP ("Com'è andato il tuo YYYY") ---

  async getUserYearActivityStats(params: {
    channel: string;
    externalUserId: string;
    year: number;
    cutoffDateIso: string;
    groupId?: string;
    /** Only aggregate memberships in live groups (active and not muted/silent staging). */
    onlyLiveGroups?: boolean;
  }): Promise<{
    displayName: string;
    totalShifts: number;
    completedShifts: number;
    topBins: Array<{ binName: string; count: number }>;
    busiestMonth: { monthIndex: number; count: number } | null;
    swapsAccepted: number;
  } | null> {
    const liveGroupFilter = params.onlyLiveGroups
      ? ` AND g.onboarding_state = 'active' AND g.reminders_muted = 0`
      : "";
    const memberships = params.groupId
      ? await this.db
          .prepare(
            `SELECT m.display_name, m.household_id
             FROM members m
             JOIN groups g ON g.id = m.group_id
             WHERE m.group_id = ? AND m.external_user_id = ?${liveGroupFilter}`
          )
          .bind(params.groupId, params.externalUserId)
          .all<Record<string, unknown>>()
      : await this.db
          .prepare(
            `SELECT m.display_name, m.household_id
             FROM members m
             JOIN groups g ON g.id = m.group_id
             WHERE g.channel = ? AND m.external_user_id = ?${liveGroupFilter}`
          )
          .bind(params.channel, params.externalUserId)
          .all<Record<string, unknown>>();

    const rows = memberships.results ?? [];
    if (rows.length === 0) return null;

    const displayName = String(rows[0]?.display_name || "utente");
    const householdIds = Array.from(
      new Set(
        rows
          .map((r) => (r.household_id ? String(r.household_id) : null))
          .filter((id): id is string => Boolean(id))
      )
    );

    const yearStart = `${params.year}-01-01`;
    const yearDec31 = `${params.year}-12-31`;
    const yearEnd = params.cutoffDateIso < yearDec31 ? params.cutoffDateIso : yearDec31;

    if (householdIds.length === 0 || yearEnd < yearStart) {
      return {
        displayName,
        totalShifts: 0,
        completedShifts: 0,
        topBins: [],
        busiestMonth: null,
        swapsAccepted: 0,
      };
    }

    const placeholders = householdIds.map(() => "?").join(", ");
    const shiftSql = params.groupId
      ? `SELECT shift_date, bin_name, status
         FROM shifts
         WHERE group_id = ? AND household_id IN (${placeholders})
           AND shift_date >= ? AND shift_date <= ? AND status != 'skipped'`
      : `SELECT shift_date, bin_name, status
         FROM shifts
         WHERE household_id IN (${placeholders})
           AND shift_date >= ? AND shift_date <= ? AND status != 'skipped'`;
    const shiftBindings = params.groupId
      ? [params.groupId, ...householdIds, yearStart, yearEnd]
      : [...householdIds, yearStart, yearEnd];

    const swapSql = params.groupId
      ? `SELECT COUNT(*) AS cnt
         FROM shift_swaps
         WHERE group_id = ? AND status = 'accepted'
           AND (requester_household_id IN (${placeholders}) OR target_household_id IN (${placeholders}))
           AND (requester_week_start BETWEEN ? AND ? OR target_week_start BETWEEN ? AND ?)`
      : `SELECT COUNT(*) AS cnt
         FROM shift_swaps
         WHERE status = 'accepted'
           AND (requester_household_id IN (${placeholders}) OR target_household_id IN (${placeholders}))
           AND (requester_week_start BETWEEN ? AND ? OR target_week_start BETWEEN ? AND ?)`;
    const swapBindings = params.groupId
      ? [
          params.groupId,
          ...householdIds,
          ...householdIds,
          yearStart,
          yearEnd,
          yearStart,
          yearEnd,
        ]
      : [...householdIds, ...householdIds, yearStart, yearEnd, yearStart, yearEnd];

    const [shiftsRes, swapsRow] = await Promise.all([
      this.db
        .prepare(shiftSql)
        .bind(...shiftBindings)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(swapSql)
        .bind(...swapBindings)
        .first<Record<string, unknown>>(),
    ]);

    const binCounts = new Map<string, { label: string; count: number }>();
    const monthCounts = new Map<number, number>();
    let totalShifts = 0;
    let completedShifts = 0;

    for (const s of shiftsRes.results ?? []) {
      totalShifts++;
      if (String(s.status) === "completed") completedShifts++;

      const rawBin = String(s.bin_name ?? "").trim();
      if (rawBin) {
        const key = rawBin
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase();
        const titleLabel = rawBin.charAt(0).toUpperCase() + rawBin.slice(1);
        const existing = binCounts.get(key);
        if (existing) {
          existing.count++;
        } else {
          binCounts.set(key, { label: titleLabel, count: 1 });
        }
      }

      const dateStr = String(s.shift_date ?? "");
      const monthNum = Number.parseInt(dateStr.slice(5, 7), 10);
      if (monthNum >= 1 && monthNum <= 12) {
        const idx = monthNum - 1;
        monthCounts.set(idx, (monthCounts.get(idx) ?? 0) + 1);
      }
    }

    const topBins = Array.from(binCounts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 3)
      .map((entry) => ({ binName: entry.label, count: entry.count }));

    let busiestMonth: { monthIndex: number; count: number } | null = null;
    for (const [monthIndex, count] of monthCounts.entries()) {
      if (!busiestMonth || count > busiestMonth.count) {
        busiestMonth = { monthIndex, count };
      }
    }

    return {
      displayName,
      totalShifts,
      completedShifts,
      topBins,
      busiestMonth,
      swapsAccepted: Number(swapsRow?.cnt ?? 0),
    };
  }

  async listPendingYearEndRecapUsers(
    year: number,
    limit: number
  ): Promise<Array<{ channel: string; externalUserId: string }>> {
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT g.channel, m.external_user_id
         FROM members m
         JOIN groups g ON g.id = m.group_id
         LEFT JOIN year_end_recaps_sent r
           ON r.channel = g.channel
          AND r.external_user_id = m.external_user_id
          AND r.recap_year = ?
         WHERE r.external_user_id IS NULL
           AND g.onboarding_state = 'active'
           AND g.reminders_muted = 0
         ORDER BY g.channel ASC, m.external_user_id ASC
         LIMIT ?`
      )
      .bind(year, limit)
      .all<Record<string, unknown>>();

    return (results ?? []).map((r) => ({
      channel: String(r.channel),
      externalUserId: String(r.external_user_id),
    }));
  }

  async getLatestYearEndRecapDeliveryStats(): Promise<{
    year: number;
    sent: number;
    skipped: number;
    unreachable: number;
  } | null> {
    const row = await this.db
      .prepare(
        `SELECT recap_year,
                SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
                SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
                SUM(CASE WHEN status = 'unreachable' THEN 1 ELSE 0 END) AS unreachable
         FROM year_end_recaps_sent
         WHERE recap_year = (SELECT MAX(recap_year) FROM year_end_recaps_sent)
         GROUP BY recap_year`
      )
      .first<Record<string, unknown>>();
    if (!row || row.recap_year === null || row.recap_year === undefined) return null;
    return {
      year: Number(row.recap_year),
      sent: Number(row.sent ?? 0),
      skipped: Number(row.skipped ?? 0),
      unreachable: Number(row.unreachable ?? 0),
    };
  }

  async markYearEndRecapStatus(params: {
    channel: string;
    externalUserId: string;
    year: number;
    status: "sent" | "unreachable" | "skipped";
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO year_end_recaps_sent (channel, external_user_id, recap_year, status, sent_at)
         VALUES (?, ?, ?, ?, datetime('now'))`
      )
      .bind(params.channel, params.externalUserId, params.year, params.status)
      .run();
  }

  // --- PERSONAL DM PREFERENCES (strictly isolated from groups) ---

  async getUserDmMunicipality(
    channel: string,
    externalUserId: string
  ): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT municipality
         FROM user_dm_preferences
         WHERE channel = ? AND external_user_id = ?`
      )
      .bind(channel, externalUserId)
      .first<Record<string, unknown>>();
    const val = row?.municipality ? String(row.municipality).trim() : "";
    return val || null;
  }

  async setUserDmMunicipality(
    channel: string,
    externalUserId: string,
    municipality: string | null
  ): Promise<void> {
    const clean = municipality?.trim() || "";
    if (!clean) {
      await this.db
        .prepare(
          `DELETE FROM user_dm_preferences
           WHERE channel = ? AND external_user_id = ?`
        )
        .bind(channel, externalUserId)
        .run();
      return;
    }

    await this.db
      .prepare(
        `INSERT INTO user_dm_preferences (channel, external_user_id, municipality, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(channel, external_user_id)
         DO UPDATE SET municipality = excluded.municipality, updated_at = datetime('now')`
      )
      .bind(channel, externalUserId, clean)
      .run();
  }

  // --- PUBLIC MUNICIPAL WASTE REGULATIONS (zero group data or PII) ---

  async upsertMunicipalRegulation(params: {
    municipalityName: string;
    wasteRulesText: string;
    wasteRulesSummary?: string | null;
    verified?: boolean;
  }): Promise<boolean> {
    const cleanName = params.municipalityName.trim();
    const cleanRules = params.wasteRulesText.trim();
    if (
      !cleanName ||
      !cleanRules ||
      /^(non specificato|comune|sconosciuto)$/i.test(cleanName)
    ) {
      return false;
    }

    const normalizedKey = normalizeMunicipalityKey(cleanName);
    if (!normalizedKey) return false;

    const verifiedFlag = params.verified ? 1 : 0;
    const cleanSummary = params.wasteRulesSummary?.trim() || null;

    // Never allow unverified writes to overwrite curated/verified official regulations
    const res = await this.db
      .prepare(
        `INSERT INTO municipal_regulations (normalized_key, municipality_name, waste_rules_text, waste_rules_summary, is_verified, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(normalized_key)
         DO UPDATE SET
           municipality_name = excluded.municipality_name,
           waste_rules_text = excluded.waste_rules_text,
           waste_rules_summary = excluded.waste_rules_summary,
           is_verified = MAX(municipal_regulations.is_verified, excluded.is_verified),
           updated_at = datetime('now')
         WHERE excluded.is_verified = 1 OR municipal_regulations.is_verified = 0`
      )
      .bind(normalizedKey, cleanName, cleanRules, cleanSummary, verifiedFlag)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async findMunicipalRegulation(
    municipalityQuery: string
  ): Promise<MunicipalRegulationRecord | null> {
    const trimmed = municipalityQuery.trim();
    if (!trimmed) return null;

    const normalizedKey = normalizeMunicipalityKey(trimmed);
    if (!normalizedKey) return null;

    const mapRow = (row: Record<string, unknown>): MunicipalRegulationRecord => ({
      normalizedKey: String(row.normalized_key),
      municipalityName: String(row.municipality_name),
      wasteRulesText: String(row.waste_rules_text),
      wasteRulesSummary: row.waste_rules_summary
        ? String(row.waste_rules_summary)
        : null,
    });

    const direct = await this.db
      .prepare(
        `SELECT normalized_key, municipality_name, waste_rules_text, waste_rules_summary
         FROM municipal_regulations
         WHERE normalized_key = ? OR LOWER(TRIM(municipality_name)) = LOWER(?)
         LIMIT 1`
      )
      .bind(normalizedKey, trimmed)
      .first<Record<string, unknown>>();
    if (direct) return mapRow(direct);

    // Two-step scan: only fetch lightweight keys/names first, then fetch the winning blob
    const { results } = await this.db
      .prepare(
        `SELECT normalized_key, municipality_name
         FROM municipal_regulations
         ORDER BY is_verified DESC, updated_at DESC
         LIMIT 200`
      )
      .all<Record<string, unknown>>();

    for (const row of results ?? []) {
      const name = String(row.municipality_name ?? "");
      if (municipalitiesMatch(trimmed, name)) {
        const key = String(row.normalized_key);
        const full = await this.db
          .prepare(
            `SELECT normalized_key, municipality_name, waste_rules_text, waste_rules_summary
             FROM municipal_regulations
             WHERE normalized_key = ?
             LIMIT 1`
          )
          .bind(key)
          .first<Record<string, unknown>>();
        return full ? mapRow(full) : null;
      }
    }

    return null;
  }

  async updateMunicipalRegulationSummary(
    municipalityQuery: string,
    summary: string
  ): Promise<void> {
    const cleanSummary = summary.trim();
    if (!cleanSummary) return;

    const existing = await this.findMunicipalRegulation(municipalityQuery);
    if (!existing) return;

    await this.db
      .prepare(
        `UPDATE municipal_regulations
         SET waste_rules_summary = ?, updated_at = datetime('now')
         WHERE normalized_key = ?`
      )
      .bind(cleanSummary, existing.normalizedKey)
      .run();
  }

  // --- PUBLIC MUNICIPAL STREET SCHEDULES (zero group data or PII) ---

  async upsertMunicipalStreetSchedule(params: {
    id?: string;
    municipalityKey: string;
    streetName: string;
    district: string;
    zoneName: string;
    scheduleSummary: string;
    notes?: string | null;
    sourceUrl?: string | null;
  }): Promise<void> {
    const muniTokens = municipalityTokens(params.municipalityKey);
    const municipalityKey = muniTokens[0] ?? normalizeMunicipalityKey(params.municipalityKey);
    const streetName = params.streetName.trim();
    const streetNormalized = normalizeStreetName(streetName);
    if (!municipalityKey || !streetName || !streetNormalized) return;

    const id =
      params.id?.trim() ||
      `${municipalityKey}:${streetNormalized}:${normalizeMunicipalityKey(params.district)}:${normalizeMunicipalityKey(params.zoneName)}`.slice(
        0,
        180
      );

    await this.db
      .prepare(
        `INSERT INTO municipal_street_schedules (
           id, municipality_key, street_name, street_normalized, district, zone_name, schedule_summary, notes, source_url, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(id)
         DO UPDATE SET
           street_name = excluded.street_name,
           street_normalized = excluded.street_normalized,
           district = excluded.district,
           zone_name = excluded.zone_name,
           schedule_summary = excluded.schedule_summary,
           notes = excluded.notes,
           source_url = excluded.source_url,
           updated_at = datetime('now')`
      )
      .bind(
        id,
        municipalityKey,
        streetName,
        streetNormalized,
        params.district.trim(),
        params.zoneName.trim(),
        params.scheduleSummary.trim(),
        params.notes?.trim() || null,
        params.sourceUrl?.trim() || null
      )
      .run();
  }

  async findMunicipalStreetSchedules(
    municipalityQuery: string,
    queryText: string,
    limit = 6
  ): Promise<MunicipalStreetScheduleRecord[]> {
    const muniTokens = municipalityTokens(municipalityQuery);
    if (muniTokens.length === 0) return [];
    const candidateMuniKeys = muniTokens.slice(0, 3);

    const terms = extractStreetSearchTerms(queryText);
    const muniPlaceholders = candidateMuniKeys.map(() => "?").join(", ");
    let results: Record<string, unknown>[] = [];

    if (terms.length > 0) {
      const exactTerms = terms.filter((t) => t.includes(" ")).slice(0, 4);

      // Phase 1: exact or suffix/prefix matches (avoids unordered LIMIT dropping exact hits)
      if (exactTerms.length > 0) {
        const exactWhere = exactTerms
          .map(() => "(street_normalized = ? OR street_normalized LIKE ?)")
          .join(" OR ");
        const exactBinds: unknown[] = [...candidateMuniKeys];
        for (const t of exactTerms) {
          exactBinds.push(t, `%${t}%`);
        }
        const exactRes = await this.db
          .prepare(
            `SELECT id, municipality_key, street_name, street_normalized, district, zone_name, schedule_summary, notes, source_url
             FROM municipal_street_schedules
             WHERE municipality_key IN (${muniPlaceholders}) AND (${exactWhere})
             LIMIT 30`
          )
          .bind(...exactBinds)
          .all<Record<string, unknown>>();
        results = exactRes.results ?? [];
      }

      // Phase 2: fallback to broad token LIKE only if exact phase found fewer than limit rows
      if (results.length < limit) {
        const queryTerms = terms.slice(0, 4);
        const whereOr = queryTerms.map(() => "street_normalized LIKE ?").join(" OR ");
        const binds = [...candidateMuniKeys, ...queryTerms.map((t) => `%${t}%`)];
        const broadRes = await this.db
          .prepare(
            `SELECT id, municipality_key, street_name, street_normalized, district, zone_name, schedule_summary, notes, source_url
             FROM municipal_street_schedules
             WHERE municipality_key IN (${muniPlaceholders}) AND (${whereOr})
             LIMIT 50`
          )
          .bind(...binds)
          .all<Record<string, unknown>>();
        const seenIds = new Set(results.map((r) => String(r.id)));
        for (const row of broadRes.results ?? []) {
          const rid = String(row.id);
          if (!seenIds.has(rid)) {
            seenIds.add(rid);
            results.push(row);
          }
        }
      }
    }

    // Phase 3: indexed exact-match locality / frazione / quartiere fallback (only if Phases 1–2 found 0 rows)
    if (results.length === 0) {
      const locTerms = extractLocalitySearchTerms(queryText);
      if (locTerms.length === 0) return [];
      const locPlaceholders = locTerms.map(() => "?").join(", ");
      const locRes = await this.db
        .prepare(
          `SELECT id, municipality_key, street_name, street_normalized, district, zone_name, schedule_summary, notes, source_url
           FROM municipal_street_schedules
           WHERE municipality_key IN (${muniPlaceholders})
             AND street_normalized IN (${locPlaceholders})
           LIMIT ?`
        )
        .bind(...candidateMuniKeys, ...locTerms, Math.max(limit * 2, 12))
        .all<Record<string, unknown>>();
      const locRows = locRes.results ?? [];
      if (locRows.length === 0) return [];
      // Prefer longer exact locality matches first (e.g. "zai montorio" over "zai", "basse san michele" over "san michele").
      const ranked = locRows
        .map((row) => ({
          id: String(row.id),
          municipalityKey: String(row.municipality_key),
          streetName: String(row.street_name),
          streetNormalized: String(row.street_normalized ?? ""),
          district: String(row.district),
          zoneName: String(row.zone_name),
          scheduleSummary: String(row.schedule_summary),
          notes: row.notes ? String(row.notes) : null,
          sourceUrl: row.source_url ? String(row.source_url) : null,
        } satisfies MunicipalStreetScheduleRecord))
        .sort((a, b) => b.streetNormalized.length - a.streetNormalized.length);
      return ranked.slice(0, limit);
    }

    const scoreRow = (streetNorm: string): number => {
      const rowTokens = new Set(streetNorm.split(" ").filter(Boolean));
      let best = 0;

      for (const term of terms) {
        const termTokens = term.split(" ").filter(Boolean);
        if (streetNorm === term) {
          best = Math.max(best, 100);
          continue;
        }
        const core =
          termTokens.length >= 2 && STREET_PREFIX_SET.has(termTokens[0]!)
            ? termTokens.slice(1).join(" ")
            : term;
        if (streetNorm === core || streetNorm.endsWith(` ${core}`)) {
          best = Math.max(best, 70);
          continue;
        }
        const coreTokens = core.split(" ").filter(Boolean);
        if (
          coreTokens.length >= 2 &&
          coreTokens.every((t) => rowTokens.has(t))
        ) {
          best = Math.max(best, 50);
          continue;
        }
        if (
          termTokens.length === 1 &&
          termTokens[0]!.length >= 4 &&
          rowTokens.has(termTokens[0]!)
        ) {
          best = Math.max(best, 25);
          continue;
        }
        if (streetNorm.includes(term)) {
          best = Math.max(best, 5);
        }
      }

      return best;
    };

    const scored = results
      .map((row) => {
        const streetNormalized = String(row.street_normalized ?? "");
        return {
          score: scoreRow(streetNormalized),
          record: {
            id: String(row.id),
            municipalityKey: String(row.municipality_key),
            streetName: String(row.street_name),
            streetNormalized,
            district: String(row.district),
            zoneName: String(row.zone_name),
            scheduleSummary: String(row.schedule_summary),
            notes: row.notes ? String(row.notes) : null,
            sourceUrl: row.source_url ? String(row.source_url) : null,
          } satisfies MunicipalStreetScheduleRecord,
        };
      })
      .sort((a, b) => b.score - a.score);

    const topScore = scored[0]?.score ?? 0;
    const minScore = topScore >= 50 ? 50 : 25;
    const seen = new Set<string>();
    const out: MunicipalStreetScheduleRecord[] = [];
    for (const item of scored) {
      if (item.score < minScore) continue;
      if (seen.has(item.record.id)) continue;
      seen.add(item.record.id);
      out.push(item.record);
      if (out.length >= limit) break;
    }
    return out;
  }

  // --- WEBHOOK IDEMPOTENCY / DEDUPLICATION ---

  /** Returns true if this (channel, eventId) is new and claimed; false if already processed. */
  async claimProcessedEvent(channel: string, eventId: string): Promise<boolean> {
    const cleanChannel = channel.trim().slice(0, 32);
    const cleanEventId = eventId.trim().slice(0, 180);
    if (!cleanChannel || !cleanEventId) return true;
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_events (channel, event_id, created_at)
         VALUES (?, ?, datetime('now'))`
      )
      .bind(cleanChannel, cleanEventId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async pruneProcessedEvents(retentionDays = 7): Promise<number> {
    const days = Math.max(1, Math.floor(retentionDays));
    const res = await this.db
      .prepare("DELETE FROM processed_events WHERE created_at < datetime('now', ?)")
      .bind(`-${days} days`)
      .run();
    return res.meta?.changes ?? 0;
  }

  // --- ADMIN SILENT STAGING ---

  private mapAdminSilentStagingRow(row: Record<string, unknown>): AdminSilentStaging {
    return {
      channel: String(row.channel),
      adminUserId: String(row.admin_user_id),
      targetGroupId: row.target_group_id ? String(row.target_group_id) : null,
      armedSilentJoin: Number(row.armed_silent_join) === 1,
      expiresAt: String(row.expires_at),
      expiryWarningSentAt: row.expiry_warning_sent_at
        ? String(row.expiry_warning_sent_at)
        : null,
      expiredNotifiedAt: row.expired_notified_at ? String(row.expired_notified_at) : null,
    };
  }

  async upsertAdminSilentStaging(params: {
    channel: string;
    adminUserId: string;
    targetGroupId: string | null;
    armedSilentJoin: boolean;
    expiresAtIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO admin_silent_staging (channel, admin_user_id, target_group_id, armed_silent_join, expires_at, expiry_warning_sent_at, expired_notified_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, datetime('now'))
         ON CONFLICT(channel, admin_user_id) DO UPDATE SET
           target_group_id = excluded.target_group_id,
           armed_silent_join = excluded.armed_silent_join,
           expires_at = excluded.expires_at,
           expiry_warning_sent_at = NULL,
           expired_notified_at = NULL,
           updated_at = datetime('now')`
      )
      .bind(
        params.channel,
        params.adminUserId,
        params.targetGroupId,
        params.armedSilentJoin ? 1 : 0,
        params.expiresAtIso
      )
      .run();
  }

  async getActiveAdminSilentStaging(
    channel: string,
    adminUserId: string,
    nowIso: string
  ): Promise<AdminSilentStaging | null> {
    const row = await this.db
      .prepare(
        `SELECT channel, admin_user_id, target_group_id, armed_silent_join, expires_at, expiry_warning_sent_at, expired_notified_at
         FROM admin_silent_staging
         WHERE channel = ? AND admin_user_id = ? AND expires_at > ?`
      )
      .bind(channel, adminUserId, nowIso)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return this.mapAdminSilentStagingRow(row);
  }

  async getLastAdminSilentStaging(
    channel: string,
    adminUserId: string
  ): Promise<AdminSilentStaging | null> {
    const row = await this.db
      .prepare(
        `SELECT channel, admin_user_id, target_group_id, armed_silent_join, expires_at, expiry_warning_sent_at, expired_notified_at
         FROM admin_silent_staging
         WHERE channel = ? AND admin_user_id = ?`
      )
      .bind(channel, adminUserId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return this.mapAdminSilentStagingRow(row);
  }

  async findArmedSilentJoinStaging(
    channel: string,
    candidateUserIds: string[],
    nowIso: string
  ): Promise<AdminSilentStaging | null> {
    const { results } = await this.db
      .prepare(
        `SELECT channel, admin_user_id, target_group_id, armed_silent_join, expires_at, expiry_warning_sent_at, expired_notified_at
         FROM admin_silent_staging
         WHERE channel = ? AND armed_silent_join = 1 AND expires_at > ?
         ORDER BY updated_at DESC`
      )
      .bind(channel, nowIso)
      .all<Record<string, unknown>>();
    const rows = results ?? [];
    if (rows.length === 0) return null;

    const candidateSet = new Set(candidateUserIds);
    const matched =
      rows.find((r) => candidateSet.has(String(r.admin_user_id))) ?? rows[0]!;
    return this.mapAdminSilentStagingRow(matched);
  }

  async listAdminSilentStagingsPendingExpiryCheck(): Promise<AdminSilentStaging[]> {
    const { results } = await this.db
      .prepare(
        `SELECT channel, admin_user_id, target_group_id, armed_silent_join, expires_at, expiry_warning_sent_at, expired_notified_at
         FROM admin_silent_staging
         WHERE expired_notified_at IS NULL`
      )
      .all<Record<string, unknown>>();
    return (results ?? []).map((row) => this.mapAdminSilentStagingRow(row));
  }

  async markAdminSilentStagingWarningSent(
    channel: string,
    adminUserId: string,
    sentAtIso: string
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE admin_silent_staging
         SET expiry_warning_sent_at = ?, updated_at = datetime('now')
         WHERE channel = ? AND admin_user_id = ?`
      )
      .bind(sentAtIso, channel, adminUserId)
      .run();
  }

  async markAdminSilentStagingExpiredNotified(
    channel: string,
    adminUserId: string,
    notifiedAtIso: string,
    disarmSilentJoin: boolean
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE admin_silent_staging
         SET expired_notified_at = ?,
             armed_silent_join = CASE WHEN ? = 1 THEN 0 ELSE armed_silent_join END,
             updated_at = datetime('now')
         WHERE channel = ? AND admin_user_id = ?`
      )
      .bind(notifiedAtIso, disarmSilentJoin ? 1 : 0, channel, adminUserId)
      .run();
  }

  async clearAdminSilentStaging(channel: string, adminUserId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM admin_silent_staging WHERE channel = ? AND admin_user_id = ?")
      .bind(channel, adminUserId)
      .run();
  }

  async getBotProfileName(channel: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT display_name FROM bot_profiles WHERE channel = ?")
      .bind(channel)
      .first<{ display_name?: unknown }>();
    const raw = typeof row?.display_name === "string" ? row.display_name.trim() : "";
    return raw || null;
  }

  async upsertBotProfileName(channel: string, displayName: string): Promise<void> {
    const cleaned = displayName
      .replace(/[*_`[\]()]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80)
      .trim();
    if (!cleaned) return;
    await this.db
      .prepare(
        `INSERT INTO bot_profiles (channel, display_name, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(channel) DO UPDATE SET
           display_name = excluded.display_name,
           updated_at = datetime('now')
         WHERE display_name != excluded.display_name`
      )
      .bind(channel, cleaned)
      .run();
  }
}
