import type { JoltsLimitPeriod, JoltsModelTier, JoltsUsageCounts } from "@rakazo/core";
import {
  JOLTS_FREE_LIMITS,
  joltsLimitBlock,
  joltsLimitMessage,
  joltsModelTier,
  joltsWindowStarts,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

/** A free jolts tier's message limit refused this run. Terminal: retrying cannot help. */
export class JoltsLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JoltsLimitError";
  }
}

const TIER_MODEL_MATCH: Record<JoltsModelTier, string> = {
  s1: "gpt-oss",
  s2: "qwen",
};

/**
 * Messages this user has sent on a jolts tier in the current UTC day, week,
 * and month, counting only hosted usage (deployment- or credit-funded rows):
 * a personal API key never burns the free allowance. One run is one message,
 * however many model calls it made.
 */
export async function countJoltsMessages(
  prisma: Pick<PrismaClient, "usageRecord">,
  userId: string,
  tier: JoltsModelTier,
  now = new Date(),
): Promise<JoltsUsageCounts> {
  const starts = joltsWindowStarts(now);
  const rows = await prisma.usageRecord.findMany({
    where: {
      userId,
      createdAt: { gte: starts.month },
      model: { contains: TIER_MODEL_MATCH[tier], mode: "insensitive" },
      billing: { in: ["deployment", "credits"] },
    },
    select: { runId: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: 10_000,
  });
  const counts: Record<JoltsLimitPeriod, number> = { day: 0, week: 0, month: 0 };
  const seenRuns = new Set<string>();
  for (const row of rows) {
    if (row.runId) {
      if (seenRuns.has(row.runId)) continue;
      seenRuns.add(row.runId);
    }
    counts.month += 1;
    if (row.createdAt >= starts.week) counts.week += 1;
    if (row.createdAt >= starts.day) counts.day += 1;
  }
  return counts;
}

/**
 * Refuse a hosted run on a jolts tier whose free limit is used up. Other
 * models, and runs on a personal connection (the caller checks), pass.
 */
export async function assertJoltsFreeLimit(
  prisma: Pick<PrismaClient, "usageRecord">,
  userId: string,
  modelId: string,
  now = new Date(),
): Promise<void> {
  const tier = joltsModelTier(modelId);
  if (!tier) return;
  const counts = await countJoltsMessages(prisma, userId, tier, now);
  const block = joltsLimitBlock(tier, counts);
  if (block) throw new JoltsLimitError(joltsLimitMessage(tier, block));
}

export type JoltsTierUsage = {
  tier: JoltsModelTier;
  label: string;
  windows: Array<{ period: JoltsLimitPeriod; used: number; limit: number }>;
};

/** Both tiers' usage against the free limits, for Settings. */
export async function readJoltsUsage(
  prisma: Pick<PrismaClient, "usageRecord">,
  userId: string,
  now = new Date(),
): Promise<JoltsTierUsage[]> {
  const tiers: Array<{ tier: JoltsModelTier; label: string }> = [
    { tier: "s1", label: "Jolts S1" },
    { tier: "s2", label: "Jolts S2" },
  ];
  return Promise.all(
    tiers.map(async ({ tier, label }) => {
      const counts = await countJoltsMessages(prisma, userId, tier, now);
      return {
        tier,
        label,
        windows: (["day", "week", "month"] as const).map((period) => ({
          period,
          used: counts[period],
          limit: JOLTS_FREE_LIMITS[tier][period],
        })),
      };
    }),
  );
}
