/**
 * Core domain models for EcoTurni Bot.
 */

export type OnboardingState =
  | "census_in_progress"
  | "awaiting_schedule"
  | "awaiting_schedule_confirm"
  | "active";

export type CensusStatus = "pending" | "dm_sent" | "dm_failed" | "confirmed" | "exempt";
export type CollectionFrequency = "weekly" | "biweekly_even" | "biweekly_odd";
export type ShiftStatus = "scheduled" | "completed" | "skipped";
export type SwapStatus = "pending" | "accepted" | "rejected" | "expired";

export interface ImportCalendarMemberLink {
  householdLabel: string;
  memberId: string;
  displayName: string;
  isPrimaryContact: boolean;
}

export interface StagingPendingMeta {
  channel: string;
  adminUserId: string;
  warningSentAt?: string;
}

export type PendingAction =
  | {
      type: "update_regulation";
      municipality: string | null;
      wasteRulesText: string;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "update_municipality";
      municipality: string;
      previousMunicipality: string | null;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "restart_census";
      previousState: OnboardingState;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "census_update";
      memberId: string;
      externalUserId: string;
      displayName: string;
      parsed: {
        participates: boolean;
        householdLabel: string | null;
        sharedWithNames: string[];
        isPrimaryContact: boolean;
        notifyAllMembers: boolean;
      };
      mentionedUserIds: string[];
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "manage_household";
      action: "add" | "remove";
      label: string;
      householdId: string | null;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "import_calendar";
      calendar: ExtractedExistingCalendar;
      memberLinks?: ImportCalendarMemberLink[];
      stagingMeta?: StagingPendingMeta;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "modify_shift";
      mode: "swap" | "reassign_week";
      requesterHouseholdId: string;
      requesterHouseholdLabel: string;
      requesterWeekStart: string | null;
      targetHouseholdId: string;
      targetHouseholdLabel: string;
      targetWeekStart: string;
      shiftSummary: string;
      linkMember?: {
        memberId: string;
        displayName: string;
        householdId: string;
        householdLabel: string;
      } | null;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    }
  | {
      type: "admin_staging_commands";
      operations: ResolvedAdminStagingOp[];
      stagingMeta?: StagingPendingMeta;
      requestedBy: string;
      requestedByUserId?: string;
      createdAtIso: string;
    };

export type ResolvedAdminStagingOp =
  | {
      kind: "create_household";
      label: string;
      participates: boolean;
    }
  | {
      kind: "link_member";
      memberId: string;
      memberDisplay: string;
      householdId: string | null;
      householdLabel: string;
      isPrimaryContact: boolean;
      upgradeDisplayName?: string;
    }
  | {
      kind: "exempt_member";
      memberId: string;
      memberDisplay: string;
    }
  | {
      kind: "unlink_member";
      memberId: string;
      memberDisplay: string;
    }
  | {
      kind: "remove_member";
      memberId: string;
      memberDisplay: string;
    }
  | {
      kind: "set_municipality";
      municipality: string;
      previousMunicipality: string | null;
    }
  | { kind: "mute_group" }
  | { kind: "unmute_group" }
  | { kind: "send_group_welcome"; messageText: string };

export interface CondoGroup {
  id: string;
  channel: string;
  externalChatId: string;
  name: string;
  publicToken: string;
  municipality: string | null;
  timezone: string;
  reminderTime: string;
  onboardingState: OnboardingState;
  pendingScheduleJson: string | null;
  pendingActionJson: string | null;
  wasteRulesText: string | null;
  wasteRulesSummary: string | null;
  lastReminderDate: string | null;
  remindersMuted?: boolean;
}

export interface AdminSilentStaging {
  channel: string;
  adminUserId: string;
  targetGroupId: string | null;
  armedSilentJoin: boolean;
  expiresAt: string;
  expiryWarningSentAt?: string | null;
  expiredNotifiedAt?: string | null;
}

export interface Household {
  id: string;
  groupId: string;
  label: string;
  participates: boolean;
  rotationOrder: number;
  notifyAllMembers: boolean;
}

export interface GroupMember {
  id: string;
  groupId: string;
  externalUserId: string;
  displayName: string;
  phoneOrHandle: string | null;
  householdId: string | null;
  isPrimaryContact: boolean;
  participates: boolean | null;
  censusStatus: CensusStatus;
  dmSentAt: string | null;
  confirmedAt: string | null;
}

export interface CollectionRule {
  id: string;
  groupId: string;
  /** 0 = Monday .. 6 = Sunday */
  weekday: number;
  binName: string;
  frequency: CollectionFrequency;
  notes: string | null;
}

export interface HolidayOverride {
  id: string;
  groupId: string;
  /** YYYY-MM-DD */
  originalDate: string;
  /** YYYY-MM-DD or null if cancelled */
  movedToDate: string | null;
  binName: string | null;
  note: string;
}

export interface Shift {
  id: string;
  groupId: string;
  /** YYYY-MM-DD */
  shiftDate: string;
  binName: string;
  householdId: string;
  status: ShiftStatus;
  note: string | null;
}

export interface ShiftWithHousehold extends Shift {
  householdLabel: string;
}

export interface ShiftSwap {
  id: string;
  groupId: string;
  requesterHouseholdId: string;
  targetHouseholdId: string;
  requesterWeekStart: string;
  targetWeekStart: string;
  status: SwapStatus;
}

export interface ExtractedMunicipalSchedule {
  municipality: string;
  rules: Array<{
    weekday: number;
    binName: string;
    frequency: CollectionFrequency;
    notes?: string | null;
  }>;
  holidays: Array<{
    originalDate: string;
    movedToDate: string | null;
    binName?: string | null;
    note: string;
  }>;
  wasteRulesSummary: string;
}

export interface ExtractedExistingCalendar {
  municipality: string | null;
  households: string[];
  rules: Array<{
    weekday: number;
    binName: string;
    frequency: CollectionFrequency;
    notes?: string | null;
  }>;
  holidays: Array<{
    originalDate: string;
    movedToDate: string | null;
    binName?: string | null;
    note: string;
  }>;
  explicitShifts: Array<{
    shiftDate: string;
    binName: string;
    householdLabel: string;
    note?: string | null;
  }>;
  weeklyAssignments: Array<{
    weekStartDate: string;
    householdLabel: string;
    note?: string | null;
  }>;
}
