import { describe, expect, it } from "vitest";
import {
  expandWeeklyAssignmentsToShifts,
  generateDeterministicShifts,
  getIsoWeekNumber,
  parseIsoDate,
} from "../src/calendar/engine.js";
import { generateIcalFeed } from "../src/calendar/ical.js";
import type {
  CollectionRule,
  CondoGroup,
  HolidayOverride,
  Household,
} from "../src/types/domain.js";

describe("Deterministic Calendar Engine", () => {
  const households: Household[] = [
    {
      id: "hh-1",
      groupId: "g-1",
      label: "Famiglia Rossi (Int. 1)",
      participates: true,
      rotationOrder: 0,
      notifyAllMembers: false,
    },
    {
      id: "hh-exempt",
      groupId: "g-1",
      label: "Proprietario Esterno",
      participates: false,
      rotationOrder: 1,
      notifyAllMembers: false,
    },
    {
      id: "hh-2",
      groupId: "g-1",
      label: "Marco & Giulia (Int. 4)",
      participates: true,
      rotationOrder: 2,
      notifyAllMembers: false,
    },
  ];

  const rules: CollectionRule[] = [
    { id: "r1", groupId: "g-1", weekday: 0, binName: "Plastica", frequency: "weekly", notes: null },
    { id: "r2", groupId: "g-1", weekday: 3, binName: "Umido", frequency: "weekly", notes: null },
    { id: "r3", groupId: "g-1", weekday: 4, binName: "Vetro", frequency: "biweekly_even", notes: null },
  ];

  it("rotates strictly across participating households, skipping exempt ones, and honors biweekly ISO parity", () => {
    // 2026-01-05 is Monday of ISO week 2 (even!)
    expect(getIsoWeekNumber(parseIsoDate("2026-01-05"))).toBe(2);

    const shifts = generateDeterministicShifts({
      groupId: "g-1",
      households,
      rules,
      startMondayIso: "2026-01-05",
      weeksCount: 2,
    });

    // Week 2 (even): Plastica (Mon), Umido (Thu), Vetro (Fri) -> hh-1
    // Week 3 (odd):  Plastica (Mon), Umido (Thu) only -> hh-2
    expect(shifts).toHaveLength(5);
    expect(shifts.every((s) => s.householdId !== "hh-exempt")).toBe(true);

    expect(shifts[0]).toMatchObject({
      shiftDate: "2026-01-05",
      binName: "Plastica",
      householdId: "hh-1",
    });
    expect(shifts[2]).toMatchObject({
      shiftDate: "2026-01-09",
      binName: "Vetro",
      householdId: "hh-1",
    });
    expect(shifts[3]).toMatchObject({
      shiftDate: "2026-01-12",
      binName: "Plastica",
      householdId: "hh-2",
    });
    expect(shifts.some((s) => s.shiftDate === "2026-01-16" && s.binName === "Vetro")).toBe(false);
  });

  it("applies municipal holiday rescheduling and cancellations deterministically", () => {
    const holidays: HolidayOverride[] = [
      {
        id: "hol-1",
        groupId: "g-1",
        originalDate: "2026-01-05",
        movedToDate: "2026-01-06",
        binName: "Plastica",
        note: "Epifania - posticipato al 06/01",
      },
      {
        id: "hol-2",
        groupId: "g-1",
        originalDate: "2026-01-08",
        movedToDate: null,
        binName: null,
        note: "Sciopero raccolta - sospeso",
      },
    ];

    const shifts = generateDeterministicShifts({
      groupId: "g-1",
      households,
      rules,
      holidays,
      startMondayIso: "2026-01-05",
      weeksCount: 1,
    });

    const moved = shifts.find((s) => s.binName === "Plastica");
    expect(moved?.shiftDate).toBe("2026-01-06");
    expect(moved?.status).toBe("scheduled");
    expect(moved?.note).toContain("Epifania");

    const skipped = shifts.find((s) => s.binName === "Umido");
    expect(skipped?.shiftDate).toBe("2026-01-08");
    expect(skipped?.status).toBe("skipped");
  });

  it("generates a valid RFC 5545 iCal feed excluding skipped shifts", () => {
    const group: CondoGroup = {
      id: "g-1",
      channel: "whatsapp",
      externalChatId: "120363@g.us",
      name: "Condominio Verde",
      publicToken: "tok123",
      municipality: "Milano",
      timezone: "Europe/Rome",
      reminderTime: "09:00",
      onboardingState: "active",
      pendingScheduleJson: null,
      pendingActionJson: null,
      wasteRulesText: null,
      wasteRulesSummary: null,
      lastReminderDate: null,
    };

    const ics = generateIcalFeed(group, [
      {
        id: "s-1",
        groupId: "g-1",
        shiftDate: "2026-01-05",
        binName: "Plastica",
        householdId: "hh-1",
        householdLabel: "Famiglia Rossi",
        status: "scheduled",
        note: null,
      },
      {
        id: "s-2",
        groupId: "g-1",
        shiftDate: "2026-01-08",
        binName: "Umido",
        householdId: "hh-1",
        householdLabel: "Famiglia Rossi",
        status: "skipped",
        note: "Sospeso",
      },
    ]);

    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("SUMMARY:Plastica - Famiglia Rossi");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260105");
    expect(ics).not.toContain("20260108");
    expect(ics).toContain("END:VCALENDAR");
  });

  it("expands weekly assignments using rules, biweekly parity, holidays, and empty-rule fallback", () => {
    const holidays: HolidayOverride[] = [
      {
        id: "hol-1",
        groupId: "g-1",
        originalDate: "2026-01-05",
        movedToDate: "2026-01-06",
        binName: "Plastica",
        note: "Epifania",
      },
    ];

    // Week 2 (even, Mon 2026-01-05) assigned to hh-2, Week 3 (odd, Wed 2026-01-14 normalized to Mon 2026-01-12) to hh-1
    // Duplicate entry for Week 2 should keep the first household (hh-2)
    const expanded = expandWeeklyAssignmentsToShifts({
      groupId: "g-1",
      weeklyAssignments: [
        { weekStartDate: "2026-01-05", householdId: "hh-2" },
        { weekStartDate: "2026-01-07", householdId: "hh-1" },
        { weekStartDate: "2026-01-14", householdId: "hh-1", note: "Nota manuale" },
      ],
      rules,
      holidays,
    });

    expect(expanded).toHaveLength(5);
    expect(
      expanded.find((s) => s.shiftDate === "2026-01-06" && s.binName === "Plastica")
    ).toMatchObject({ householdId: "hh-2", note: "Epifania" });
    expect(
      expanded.find((s) => s.shiftDate === "2026-01-09" && s.binName === "Vetro")
    ).toMatchObject({ householdId: "hh-2" });
    expect(
      expanded.find((s) => s.shiftDate === "2026-01-12" && s.binName === "Plastica")
    ).toMatchObject({ householdId: "hh-1", note: "Nota manuale" });

    // Empty rules fallback -> 1 "Turno settimanale" on each Monday
    const fallback = expandWeeklyAssignmentsToShifts({
      groupId: "g-1",
      weeklyAssignments: [{ weekStartDate: "2026-01-08", householdId: "hh-1" }],
      rules: [],
    });
    expect(fallback).toEqual([
      {
        groupId: "g-1",
        shiftDate: "2026-01-05",
        binName: "Turno settimanale",
        householdId: "hh-1",
        status: "scheduled",
        note: null,
      },
    ]);
  });
});
