import { describe, expect, it } from "vitest";
import { generateIcalFeed } from "../src/calendar/ical.js";
import {
  CondoRepository,
  extractStreetSearchTerms,
  municipalitiesMatch,
} from "../src/db/repository.js";
import {
  isAuthorizedToResolvePendingAction,
  isPendingActionExpired,
  PENDING_ACTION_TTL_MS,
} from "../src/services/pendingActions.js";
import {
  isValidIsoDate,
  parseStrictFrequency,
  parseWeekdayInt,
  validateUserIntent,
} from "../src/types/validators.js";
import { createTestD1 } from "./helpers/d1.js";

describe("Unit Edge Cases (iCal, Validators, Streets, Pending Actions)", () => {
  it("folds long iCal lines to <=75 octets, strips CRLF from timezone, and emits evening-before VALARM", () => {
    const ics = generateIcalFeed(
      {
        id: "g-1",
        channel: "telegram",
        externalChatId: "-1001",
        name: "Condominio con Nome Estremamente Lungo Per Testare Il Line Folding RFC 5545",
        publicToken: "abcdef123456",
        onboardingState: "active",
        municipality: "Verona",
        timezone: "Europe/Rome\r\nX-INJECTED:true",
        reminderTime: "09:00",
        wasteRulesText: null,
        wasteRulesSummary: null,
        pendingScheduleJson: null,
        pendingActionJson: null,
        lastReminderDate: null,
      },
      [
        {
          id: "s-1",
          groupId: "g-1",
          shiftDate: "2027-01-12",
          binName: "Plastica e Metalli",
          householdId: "h-1",
          householdLabel: "Famiglia Rossi Interno Dodici Scala Principale",
          status: "scheduled",
          note: "Esporre entro le ore 21:00",
        },
      ],
      new Date("2026-12-29T10:00:00.000Z")
    );

    expect(ics).not.toContain("\r\nX-INJECTED:true");
    expect(ics).toContain("TRIGGER:-PT12H");
    expect(ics).toContain("UID:g-1-2027-01-12-plastica-e-metalli@ecoturni.local");

    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).byteLength).toBeLessThanOrEqual(75);
    }
  });

  it("validates ISO dates, weekdays, frequencies, and rejects invalid intents", () => {
    expect(isValidIsoDate("2026-12-29")).toBe(true);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("not-a-date")).toBe(false);

    expect(parseWeekdayInt(0)).toBe(0);
    expect(parseWeekdayInt("6")).toBe(6);
    expect(parseWeekdayInt(7)).toBeNull();
    expect(parseWeekdayInt(-1)).toBeNull();

    expect(parseStrictFrequency("weekly", "rule")).toBe("weekly");
    expect(parseStrictFrequency("biweekly_even", "rule")).toBe("biweekly_even");
    expect(parseStrictFrequency("biweekly_odd", "rule")).toBe("biweekly_odd");
    expect(() => parseStrictFrequency("monthly", "rule")).toThrow();

    expect(() => validateUserIntent({ intent: "hallucinated_intent" })).toThrow();
  });

  it("prevents municipality subset collisions and prioritizes exact street matches", async () => {
    expect(municipalitiesMatch("Verona", "Verona (AMIA)")).toBe(true);
    expect(municipalitiesMatch("Verona", "Villafranca di Verona")).toBe(false);
    expect(municipalitiesMatch("Verona", "San Bonifacio")).toBe(false);

    expect(extractStreetSearchTerms("v.le delle Nazioni 12")).toContain("nazioni");
    expect(extractStreetSearchTerms("c.so Porta Nuova")).toContain("porta nuova");
    expect(extractStreetSearchTerms("l.go Don Bosco")).toContain("don bosco");
    expect(extractStreetSearchTerms("Borgo Trento")).toContain("borgo trento");

    const { db } = createTestD1();
    const repo = new CondoRepository(db);
    await repo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via Roma",
      district: "4a",
      zoneName: "Zona A",
      scheduleSummary: "Lunedì Umido",
    });
    await repo.upsertMunicipalStreetSchedule({
      municipalityKey: "verona",
      streetName: "Via Romagna",
      district: "5a",
      zoneName: "Zona B",
      scheduleSummary: "Martedì Carta",
    });
    const exact = await repo.findMunicipalStreetSchedules("Verona (AMIA)", "Via Roma");
    expect(exact[0]?.streetName).toBe("Via Roma");
  });

  it("enforces 30-minute pending action TTL and requester authorization", () => {
    const baseMs = Date.UTC(2026, 11, 29, 10, 0, 0);
    const createdIso = new Date(baseMs).toISOString();
    const collabAction = {
      type: "update_municipality" as const,
      municipality: "Milano",
      previousMunicipality: "Verona",
      requestedBy: "Marco",
      requestedByUserId: "u-1",
      createdAtIso: createdIso,
    };

    expect(isPendingActionExpired(collabAction, new Date(baseMs + PENDING_ACTION_TTL_MS - 1000))).toBe(false);
    expect(isPendingActionExpired(collabAction, new Date(baseMs + PENDING_ACTION_TTL_MS + 1000))).toBe(true);

    // Collaborative group-wide actions allow any member to confirm
    expect(isAuthorizedToResolvePendingAction(collabAction, "u-2")).toBe(true);

    // Personal/shift mutations are restricted to the requester
    const restrictedAction = {
      type: "census_update" as const,
      memberId: "m-1",
      externalUserId: "u-1",
      displayName: "Marco",
      parsed: {
        participates: false,
        householdLabel: null,
        sharedWithNames: [],
        isPrimaryContact: true,
        notifyAllMembers: false,
      },
      mentionedUserIds: [],
      requestedBy: "Marco",
      requestedByUserId: "u-1",
      createdAtIso: createdIso,
    };
    expect(isAuthorizedToResolvePendingAction(restrictedAction, "u-1")).toBe(true);
    expect(isAuthorizedToResolvePendingAction(restrictedAction, "u-2")).toBe(false);
    expect(isAuthorizedToResolvePendingAction({ ...restrictedAction, requestedByUserId: undefined }, "u-2")).toBe(true);
  });
});
