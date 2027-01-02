/**
 * Pending confirmation lifecycle helpers: parsing, TTL expiration, human descriptions,
 * and requester authorization checks for sensitive actions.
 */

import type {
  CondoGroup,
  ImportCalendarMemberLink,
  PendingAction,
  ResolvedAdminStagingOp,
  StagingPendingMeta,
} from "../types/domain.js";
import { validateExistingCalendar } from "../types/validators.js";

/** Default 30-minute expiration window so stale destructive actions never linger forever. */
export const PENDING_ACTION_TTL_MS = 30 * 60 * 1000;

function parseStagingPendingMeta(raw: unknown): StagingPendingMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const channel = typeof rec.channel === "string" ? rec.channel.trim() : "";
  const adminUserId = typeof rec.adminUserId === "string" ? rec.adminUserId.trim() : "";
  if (!channel || !adminUserId) return undefined;
  const warningSentAt =
    typeof rec.warningSentAt === "string" && rec.warningSentAt.trim()
      ? rec.warningSentAt.trim()
      : undefined;
  return {
    channel,
    adminUserId,
    ...(warningSentAt ? { warningSentAt } : {}),
  };
}

export function parsePendingAction(raw: string | null): PendingAction | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (
      parsed.type === "update_regulation" &&
      typeof parsed.wasteRulesText === "string" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      return {
        type: "update_regulation",
        municipality: typeof parsed.municipality === "string" ? parsed.municipality : null,
        wasteRulesText: parsed.wasteRulesText,
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "update_municipality" &&
      typeof parsed.municipality === "string" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      return {
        type: "update_municipality",
        municipality: parsed.municipality,
        previousMunicipality:
          typeof parsed.previousMunicipality === "string"
            ? parsed.previousMunicipality
            : null,
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "restart_census" &&
      typeof parsed.previousState === "string" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      return {
        type: "restart_census",
        previousState: parsed.previousState as CondoGroup["onboardingState"],
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "census_update" &&
      typeof parsed.memberId === "string" &&
      typeof parsed.externalUserId === "string" &&
      typeof parsed.displayName === "string" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string" &&
      parsed.parsed &&
      typeof parsed.parsed === "object"
    ) {
      const p = parsed.parsed as Record<string, unknown>;
      if (typeof p.participates === "boolean") {
        return {
          type: "census_update",
          memberId: parsed.memberId,
          externalUserId: parsed.externalUserId,
          displayName: parsed.displayName,
          parsed: {
            participates: p.participates,
            householdLabel:
              typeof p.householdLabel === "string" ? p.householdLabel : null,
            sharedWithNames: Array.isArray(p.sharedWithNames)
              ? p.sharedWithNames.filter((x): x is string => typeof x === "string")
              : [],
            isPrimaryContact:
              typeof p.isPrimaryContact === "boolean" ? p.isPrimaryContact : true,
            notifyAllMembers:
              typeof p.notifyAllMembers === "boolean" ? p.notifyAllMembers : false,
          },
          mentionedUserIds: Array.isArray(parsed.mentionedUserIds)
            ? parsed.mentionedUserIds.filter((x): x is string => typeof x === "string")
            : [],
          requestedBy: parsed.requestedBy,
          requestedByUserId:
            typeof parsed.requestedByUserId === "string"
              ? parsed.requestedByUserId
              : undefined,
          createdAtIso: parsed.createdAtIso,
        };
      }
    }
    if (
      parsed.type === "manage_household" &&
      (parsed.action === "add" || parsed.action === "remove") &&
      typeof parsed.label === "string" &&
      parsed.label.trim() &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      return {
        type: "manage_household",
        action: parsed.action,
        label: parsed.label.trim(),
        householdId: typeof parsed.householdId === "string" ? parsed.householdId : null,
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "import_calendar" &&
      parsed.calendar &&
      typeof parsed.calendar === "object" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      const memberLinks: ImportCalendarMemberLink[] = [];
      if (Array.isArray(parsed.memberLinks)) {
        for (const item of parsed.memberLinks.slice(0, 200)) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const ml = item as Record<string, unknown>;
          const householdLabel =
            typeof ml.householdLabel === "string" ? ml.householdLabel.trim() : "";
          const memberId = typeof ml.memberId === "string" ? ml.memberId.trim() : "";
          const displayName =
            typeof ml.displayName === "string" ? ml.displayName.trim() : "";
          if (!householdLabel || !memberId || !displayName) continue;
          memberLinks.push({
            householdLabel,
            memberId,
            displayName,
            isPrimaryContact:
              typeof ml.isPrimaryContact === "boolean" ? ml.isPrimaryContact : true,
          });
        }
      }
      const stagingMeta = parseStagingPendingMeta(parsed.stagingMeta);
      return {
        type: "import_calendar",
        calendar: validateExistingCalendar(parsed.calendar),
        ...(memberLinks.length > 0 ? { memberLinks } : {}),
        ...(stagingMeta ? { stagingMeta } : {}),
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "modify_shift" &&
      (parsed.mode === "swap" || parsed.mode === "reassign_week") &&
      typeof parsed.requesterHouseholdId === "string" &&
      typeof parsed.requesterHouseholdLabel === "string" &&
      typeof parsed.targetHouseholdId === "string" &&
      typeof parsed.targetHouseholdLabel === "string" &&
      typeof parsed.targetWeekStart === "string" &&
      typeof parsed.shiftSummary === "string" &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      const lm = parsed.linkMember as Record<string, unknown> | null | undefined;
      const linkMember =
        lm &&
        typeof lm === "object" &&
        typeof lm.memberId === "string" &&
        typeof lm.displayName === "string" &&
        typeof lm.householdId === "string" &&
        typeof lm.householdLabel === "string"
          ? {
              memberId: lm.memberId,
              displayName: lm.displayName,
              householdId: lm.householdId,
              householdLabel: lm.householdLabel,
            }
          : null;
      return {
        type: "modify_shift",
        mode: parsed.mode,
        requesterHouseholdId: parsed.requesterHouseholdId,
        requesterHouseholdLabel: parsed.requesterHouseholdLabel,
        requesterWeekStart:
          typeof parsed.requesterWeekStart === "string"
            ? parsed.requesterWeekStart
            : null,
        targetHouseholdId: parsed.targetHouseholdId,
        targetHouseholdLabel: parsed.targetHouseholdLabel,
        targetWeekStart: parsed.targetWeekStart,
        shiftSummary: parsed.shiftSummary,
        linkMember,
        requestedBy: parsed.requestedBy,
        requestedByUserId:
          typeof parsed.requestedByUserId === "string"
            ? parsed.requestedByUserId
            : undefined,
        createdAtIso: parsed.createdAtIso,
      };
    }
    if (
      parsed.type === "admin_staging_commands" &&
      Array.isArray(parsed.operations) &&
      typeof parsed.requestedBy === "string" &&
      typeof parsed.createdAtIso === "string"
    ) {
      const operations: ResolvedAdminStagingOp[] = [];
      for (const rawOp of parsed.operations.slice(0, 15)) {
        if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) continue;
        const op = rawOp as Record<string, unknown>;
        if (
          op.kind === "create_household" &&
          typeof op.label === "string" &&
          op.label.trim() &&
          typeof op.participates === "boolean"
        ) {
          operations.push({
            kind: "create_household",
            label: op.label.trim(),
            participates: op.participates,
          });
        } else if (
          op.kind === "link_member" &&
          typeof op.memberId === "string" &&
          op.memberId &&
          typeof op.memberDisplay === "string" &&
          op.memberDisplay &&
          (op.householdId === null || (typeof op.householdId === "string" && op.householdId.length > 0)) &&
          typeof op.householdLabel === "string" &&
          op.householdLabel &&
          typeof op.isPrimaryContact === "boolean"
        ) {
          operations.push({
            kind: "link_member",
            memberId: op.memberId,
            memberDisplay: op.memberDisplay,
            householdId: typeof op.householdId === "string" && op.householdId ? op.householdId : null,
            householdLabel: op.householdLabel,
            isPrimaryContact: op.isPrimaryContact,
            ...(typeof op.upgradeDisplayName === "string" && op.upgradeDisplayName.trim()
              ? { upgradeDisplayName: op.upgradeDisplayName.trim() }
              : {}),
          });
        } else if (
          op.kind === "exempt_member" &&
          typeof op.memberId === "string" &&
          op.memberId &&
          typeof op.memberDisplay === "string" &&
          op.memberDisplay
        ) {
          operations.push({
            kind: "exempt_member",
            memberId: op.memberId,
            memberDisplay: op.memberDisplay,
          });
        } else if (
          op.kind === "unlink_member" &&
          typeof op.memberId === "string" &&
          op.memberId &&
          typeof op.memberDisplay === "string" &&
          op.memberDisplay
        ) {
          operations.push({
            kind: "unlink_member",
            memberId: op.memberId,
            memberDisplay: op.memberDisplay,
          });
        } else if (
          op.kind === "remove_member" &&
          typeof op.memberId === "string" &&
          op.memberId &&
          typeof op.memberDisplay === "string" &&
          op.memberDisplay
        ) {
          operations.push({
            kind: "remove_member",
            memberId: op.memberId,
            memberDisplay: op.memberDisplay,
          });
        } else if (
          op.kind === "set_municipality" &&
          typeof op.municipality === "string" &&
          op.municipality.trim()
        ) {
          operations.push({
            kind: "set_municipality",
            municipality: op.municipality.trim(),
            previousMunicipality:
              typeof op.previousMunicipality === "string"
                ? op.previousMunicipality
                : null,
          });
        } else if (op.kind === "mute_group") {
          operations.push({ kind: "mute_group" });
        } else if (op.kind === "unmute_group") {
          operations.push({ kind: "unmute_group" });
        } else if (
          op.kind === "send_group_welcome" &&
          typeof op.messageText === "string" &&
          op.messageText.trim()
        ) {
          operations.push({
            kind: "send_group_welcome",
            messageText: op.messageText.trim().slice(0, 3000),
          });
        }
      }
      if (operations.length > 0) {
        const stagingMeta = parseStagingPendingMeta(parsed.stagingMeta);
        return {
          type: "admin_staging_commands",
          operations,
          ...(stagingMeta ? { stagingMeta } : {}),
          requestedBy: parsed.requestedBy,
          requestedByUserId:
            typeof parsed.requestedByUserId === "string"
              ? parsed.requestedByUserId
              : undefined,
          createdAtIso: parsed.createdAtIso,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function getPendingActionRemainingMs(
  action: PendingAction,
  now: Date,
  ttlMs: number = PENDING_ACTION_TTL_MS
): number | null {
  const createdMs = Date.parse(action.createdAtIso);
  if (!Number.isFinite(createdMs)) return null;
  return createdMs + ttlMs - now.getTime();
}

export function isPendingActionExpired(
  action: PendingAction,
  now: Date,
  ttlMs: number = PENDING_ACTION_TTL_MS
): boolean {
  const createdMs = Date.parse(action.createdAtIso);
  if (!Number.isFinite(createdMs)) return false;
  return now.getTime() - createdMs > ttlMs;
}

/**
 * Sensitive personal actions (`census_update`, `modify_shift`, `admin_staging_commands`)
 * can only be confirmed/cancelled by their original requester when `requestedByUserId` is recorded.
 */
export function isAuthorizedToResolvePendingAction(
  action: PendingAction,
  senderId?: string
): boolean {
  if (
    action.type !== "census_update" &&
    action.type !== "modify_shift" &&
    action.type !== "admin_staging_commands"
  ) {
    return true;
  }
  if (!action.requestedByUserId || !senderId) {
    return true;
  }
  return action.requestedByUserId === senderId;
}

export function describePendingAction(group: CondoGroup): string | null {
  const action = parsePendingAction(group.pendingActionJson);
  if (action) {
    if (action.type === "update_regulation") {
      return `aggiornamento regolamento rifiuti (${action.wasteRulesText.length} caratteri${action.municipality ? `, comune ${action.municipality}` : ""})`;
    }
    if (action.type === "update_municipality") {
      return `cambio comune da "${action.previousMunicipality ?? "Non specificato"}" a "${action.municipality}"`;
    }
    if (action.type === "restart_census") {
      return "riavvio del censimento condominiale";
    }
    if (action.type === "census_update") {
      return action.parsed.participates
        ? `aggiunta/aggiornamento partecipazione di ${action.displayName} al calendario`
        : `rimozione di ${action.displayName} dal calendario/turni`;
    }
    if (action.type === "manage_household") {
      return action.action === "add"
        ? `aggiunta del nucleo esterno "${action.label}" al calendario`
        : `rimozione del nucleo "${action.label}" dal calendario`;
    }
    if (action.type === "import_calendar") {
      return `importazione calendario esistente (${action.calendar.households.length} nuclei, ${action.calendar.explicitShifts.length} turni esatti, ${action.calendar.weeklyAssignments.length} settimane)`;
    }
    if (action.type === "modify_shift") {
      return action.mode === "swap"
        ? `scambio turno tra ${action.requesterHouseholdLabel} e ${action.targetHouseholdLabel} (${action.shiftSummary})`
        : `sostituzione turno: ${action.requesterHouseholdLabel} al posto di ${action.targetHouseholdLabel} (${action.shiftSummary})`;
    }
    if (action.type === "admin_staging_commands") {
      if (
        action.operations.length === 1 &&
        action.operations[0]?.kind === "send_group_welcome"
      ) {
        return "invio del messaggio di benvenuto nel gruppo";
      }
      const n = action.operations.length;
      return `esecuzione di ${n} ${n === 1 ? "modifica" : "modifiche"} in staging`;
    }
  }
  if (group.pendingScheduleJson) {
    try {
      const parsed = JSON.parse(group.pendingScheduleJson) as { municipality?: unknown };
      const muni =
        typeof parsed.municipality === "string" && parsed.municipality.trim()
          ? parsed.municipality.trim()
          : "Comune";
      return `riconfigurazione/attivazione calendario comunale (${muni})`;
    } catch {
      return "riconfigurazione/attivazione calendario comunale";
    }
  }
  return null;
}
