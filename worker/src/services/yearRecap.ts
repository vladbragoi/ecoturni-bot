/**
 * Personal Year-End Recap Service ("Com'è andato il tuo YYYY con EcoTurni").
 *
 * Strictly privacy-safe:
 * - Aggregates only the requesting user's own shifts, swaps, and anonymous bot interactions.
 * - Never mentions group/condominium names, other residents, or calendar URLs.
 * - Dispatched automatically once per user per year on December 31 (starting at 18:00 local time)
 *   and also available on demand via `/riepilogo [anno]` / `/wrapped [anno]` or natural language.
 */

import type { CondoRepository } from "../db/repository.js";
import { sanitizeBotDisplayName, type ChannelAdapter } from "../types/channel.js";
import type { AnalyticsService } from "./analytics.js";

export const RECAP_SCHEMA_VERSION = 1;

const ITALIAN_MONTHS = [
  "Gennaio",
  "Febbraio",
  "Marzo",
  "Aprile",
  "Maggio",
  "Giugno",
  "Luglio",
  "Agosto",
  "Settembre",
  "Ottobre",
  "Novembre",
  "Dicembre",
] as const;

export interface UserYearRecapStats {
  year: number;
  displayName: string;
  totalShifts: number;
  completedShifts: number;
  topBins: Array<{ binName: string; count: number }>;
  busiestMonth: { monthIndex: number; count: number } | null;
  swapsAccepted: number;
  totalInteractions: number;
  wasteQuestions: number;
  hasActivity: boolean;
}

export function pickEcoTitle(stats: UserYearRecapStats): string {
  if (
    stats.completedShifts >= 10 &&
    stats.totalShifts > 0 &&
    stats.completedShifts / stats.totalShifts >= 0.7
  ) {
    return "🏆 Campione della Differenziata";
  }
  if (stats.swapsAccepted >= 3) {
    return "🤝 Maestro degli Scambi";
  }
  if (stats.wasteQuestions >= 10) {
    return "🔍 Esperto del Riciclo";
  }
  if (stats.totalShifts >= 8) {
    return "🌟 Colonna della Turnazione";
  }
  if (stats.totalShifts >= 1) {
    return "🌱 Eco-Cittadino Attivo";
  }
  return "♻️ Amico della Differenziata";
}

function sanitizeInlineLabel(value: string): string {
  return value.replace(/[*_`[\]()]/g, "").trim() || "utente";
}

export function formatYearEndRecapMessage(
  stats: UserYearRecapStats,
  options?: { isAutomaticYearEnd?: boolean; botName?: string }
): string {
  const brand = sanitizeBotDisplayName(options?.botName);
  if (!stats.hasActivity) {
    return (
      `📊 Non risultano ancora attività registrate per il tuo *${stats.year}* su ${brand}.\n\n` +
      `Continua a usare il bot per i turni e la raccolta differenziata: troverai qui il tuo riepilogo appena avrai turni o interazioni!`
    );
  }

  const safeName = sanitizeInlineLabel(stats.displayName);
  const bullets: string[] = [];

  if (stats.totalShifts > 0) {
    const completedNote =
      stats.completedShifts > 0
        ? ` (di cui *${stats.completedShifts}* confermati con \`/fatto\`)`
        : "";
    bullets.push(`• 🗑️ *Turni di esposizione:* *${stats.totalShifts}*${completedNote}`);
  }

  if (stats.topBins.length > 0) {
    const primary = stats.topBins[0]!;
    const primaryUnit = primary.count === 1 ? "volta" : "volte";
    const extras = stats.topBins
      .slice(1)
      .map((b) => `${b.binName} (${b.count})`)
      .join(" · ");
    const extrasSuffix = extras ? ` · ${extras}` : "";
    bullets.push(
      `• 🏆 *Frazione più esposta:* *${primary.binName}* (${primary.count} ${primaryUnit})${extrasSuffix}`
    );
  }

  if (stats.busiestMonth) {
    const monthName = ITALIAN_MONTHS[stats.busiestMonth.monthIndex] ?? "—";
    const unit = stats.busiestMonth.count === 1 ? "turno" : "turni";
    bullets.push(`• 📅 *Mese più attivo:* *${monthName}* (${stats.busiestMonth.count} ${unit})`);
  }

  if (stats.swapsAccepted > 0) {
    bullets.push(`• 🔄 *Scambi turno conclusi:* *${stats.swapsAccepted}*`);
  }

  if (stats.totalInteractions > 0) {
    const wasteNote =
      stats.wasteQuestions > 0
        ? ` (*${stats.wasteQuestions}* dubbi differenziata risolti)`
        : "";
    bullets.push(`• 💬 *Interazioni con ${brand}:* *${stats.totalInteractions}*${wasteNote}`);
  }

  const title = pickEcoTitle(stats);
  const closing = options?.isAutomaticYearEnd
    ? `Grazie per il tuo contributo nel ${stats.year}! Buon ${stats.year + 1} 🥂♻️`
    : `Grazie per il tuo contributo nel ${stats.year}! ♻️`;

  return (
    `🎉 *Com'è andato il tuo ${stats.year} con ${brand}*\n\n` +
    `Ciao *${safeName}*, ecco il riepilogo personale del tuo ${stats.year}:\n\n` +
    `${bullets.join("\n")}\n\n` +
    `🎖️ *Il tuo titolo ${stats.year}:* *${title}*\n\n` +
    closing
  );
}

function buildZeroPiiSnapshotMetrics(stats: UserYearRecapStats): Record<string, unknown> {
  return {
    totalShifts: stats.totalShifts,
    completedShifts: stats.completedShifts,
    swapsAccepted: stats.swapsAccepted,
    totalInteractions: stats.totalInteractions,
    wasteQuestions: stats.wasteQuestions,
    topBin: stats.topBins[0]?.binName ?? null,
    topBinCount: stats.topBins[0]?.count ?? 0,
    topBins: stats.topBins,
    busiestMonthIndex: stats.busiestMonth?.monthIndex ?? null,
    busiestMonthCount: stats.busiestMonth?.count ?? 0,
    ecoTitle: pickEcoTitle(stats),
  };
}

export class YearRecapService {
  constructor(
    private readonly repo: CondoRepository,
    private readonly analytics?: AnalyticsService
  ) {}

  async buildUserRecap(params: {
    channel: string;
    externalUserId: string;
    year: number;
    cutoffDateIso: string;
    groupId?: string;
    isAutomaticYearEnd?: boolean;
    botName?: string;
  }): Promise<{ stats: UserYearRecapStats | null; message: string }> {
    const brand = sanitizeBotDisplayName(params.botName);
    const [activity, interactions] = await Promise.all([
      this.repo.getUserYearActivityStats({
        channel: params.channel,
        externalUserId: params.externalUserId,
        year: params.year,
        cutoffDateIso: params.cutoffDateIso,
        groupId: params.groupId,
        onlyLiveGroups: params.isAutomaticYearEnd === true,
      }),
      this.analytics
        ? this.analytics.getUserYearInteractionCounts({
            channel: params.channel,
            rawUserId: params.externalUserId,
            year: params.year,
            rawGroupId: params.groupId,
          })
        : Promise.resolve({ totalInteractions: 0, wasteQuestions: 0 }),
    ]);

    if (!activity && interactions.totalInteractions === 0) {
      return {
        stats: null,
        message:
          `📊 Non risultano ancora attività registrate per il tuo *${params.year}* su ${brand}.\n\n` +
          `Continua a usare il bot per i turni e la raccolta differenziata: troverai qui il tuo riepilogo appena avrai turni o interazioni!`,
      };
    }

    const totalShifts = activity?.totalShifts ?? 0;
    const completedShifts = activity?.completedShifts ?? 0;
    const swapsAccepted = activity?.swapsAccepted ?? 0;
    const hasActivity =
      totalShifts > 0 ||
      swapsAccepted > 0 ||
      interactions.totalInteractions > 0;

    const stats: UserYearRecapStats = {
      year: params.year,
      displayName: activity?.displayName ?? "Utente",
      totalShifts,
      completedShifts,
      topBins: activity?.topBins ?? [],
      busiestMonth: activity?.busiestMonth ?? null,
      swapsAccepted,
      totalInteractions: interactions.totalInteractions,
      wasteQuestions: interactions.wasteQuestions,
      hasActivity,
    };

    if (!params.groupId && !params.isAutomaticYearEnd && stats.hasActivity) {
      await this.analytics?.recordAnnualRecapSnapshot({
        channel: params.channel,
        rawUserId: params.externalUserId,
        year: params.year,
        schemaVersion: RECAP_SCHEMA_VERSION,
        deliveryStatus: "on_demand",
        metrics: buildZeroPiiSnapshotMetrics(stats),
      });
    }

    return {
      stats,
      message: formatYearEndRecapMessage(stats, {
        isAutomaticYearEnd: params.isAutomaticYearEnd,
        botName: brand,
      }),
    };
  }

  async dispatchYearEndRecaps(params: {
    adapterResolver: (channel: string) => ChannelAdapter | null;
    botNameResolver?: (channel: string) => Promise<string>;
    year: number;
    cutoffDateIso: string;
    maxPerTick: number;
  }): Promise<number> {
    const maxPerTick = Math.max(1, Math.floor(params.maxPerTick));
    const pending = await this.repo.listPendingYearEndRecapUsers(
      params.year,
      Math.max(50, maxPerTick * 10)
    );

    const botNameByChannel = new Map<string, string>();
    let sent = 0;
    for (const user of pending) {
      if (sent >= maxPerTick) break;
      const adapter = params.adapterResolver(user.channel);
      if (!adapter) continue;
      let botName = botNameByChannel.get(user.channel);
      if (botName === undefined) {
        botName = params.botNameResolver
          ? await params.botNameResolver(user.channel)
          : "EcoTurni";
        botNameByChannel.set(user.channel, botName);
      }

      const { stats, message } = await this.buildUserRecap({
        channel: user.channel,
        externalUserId: user.externalUserId,
        year: params.year,
        cutoffDateIso: params.cutoffDateIso,
        isAutomaticYearEnd: true,
        botName,
      });

      if (!stats || !stats.hasActivity) {
        await this.repo.markYearEndRecapStatus({
          channel: user.channel,
          externalUserId: user.externalUserId,
          year: params.year,
          status: "skipped",
        });
        await this.analytics?.recordAnnualRecapSnapshot({
          channel: user.channel,
          rawUserId: user.externalUserId,
          year: params.year,
          schemaVersion: RECAP_SCHEMA_VERSION,
          deliveryStatus: "skipped",
          metrics: { hasActivity: false },
        });
        continue;
      }

      const ok = await adapter.sendDirectMessage(user.externalUserId, message);
      await this.repo.markYearEndRecapStatus({
        channel: user.channel,
        externalUserId: user.externalUserId,
        year: params.year,
        status: ok ? "sent" : "unreachable",
      });

      await this.analytics?.recordAnnualRecapSnapshot({
        channel: user.channel,
        rawUserId: user.externalUserId,
        year: params.year,
        schemaVersion: RECAP_SCHEMA_VERSION,
        deliveryStatus: ok ? "sent" : "unreachable",
        metrics: buildZeroPiiSnapshotMetrics(stats),
      });

      await this.analytics?.record({
        eventType: "year_end_recap",
        channel: user.channel,
        chatScope: "dm",
        rawUserId: user.externalUserId,
        action: ok ? "recap_sent" : "recap_unreachable",
        status: ok ? "ok" : "error",
        metadata: {
          recap_year: params.year,
          schema_version: RECAP_SCHEMA_VERSION,
          total_shifts: stats.totalShifts,
          completed_shifts: stats.completedShifts,
          swaps_accepted: stats.swapsAccepted,
          total_interactions: stats.totalInteractions,
        },
      });

      if (ok) {
        sent++;
      }
    }

    return sent;
  }
}
