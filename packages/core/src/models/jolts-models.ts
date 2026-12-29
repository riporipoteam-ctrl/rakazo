/**
 * The jolts model lineup: display names and free-plan limits for the two
 * built-in tiers. Internal provider and model ids stay the real upstream ids
 * (`groq`, `openai/gpt-oss-120b`, `qwen/…`); only what people see is renamed.
 *
 * - Jolts S1: GPT-OSS models. The default model for new bots and users.
 * - Jolts S2: Qwen models. A small free allowance, then earn/upgrade.
 */

export const JOLTS_PROVIDER_ID = "groq";
export const JOLTS_S1_MODEL_ID = "openai/gpt-oss-120b";
export const JOLTS_S1_LABEL = "Jolts S1";
export const JOLTS_S2_LABEL = "Jolts S2";

export type JoltsModelTier = "s1" | "s2";

/** Which jolts tier a model belongs to, by its real model id; null for any other model. */
export function joltsModelTier(modelId: string): JoltsModelTier | null {
  const id = modelId.toLowerCase();
  if (id.includes("gpt-oss")) return "s1";
  if (id.includes("qwen")) return "s2";
  return null;
}

/** The provider name people see. The upstream id (`groq`) never reaches the screen. */
export function joltsProviderDisplayName(provider: string, fallback: string): string {
  return provider.toLowerCase() === JOLTS_PROVIDER_ID ? "Jolts" : fallback;
}

/**
 * The model name people see. S1 keeps one name (the smaller 20B build is
 * "Jolts S1 Mini" so the picker can tell them apart); S2 keeps a meaningful
 * variant word from the upstream label ("Qwen3 Coder" → "Jolts S2 Coder").
 */
export function joltsModelDisplayName(modelId: string, fallbackLabel: string): string {
  const tier = joltsModelTier(modelId);
  if (tier === "s1") {
    return /\b20b\b/i.test(modelId) ? `${JOLTS_S1_LABEL} Mini` : JOLTS_S1_LABEL;
  }
  if (tier === "s2") {
    const variant = fallbackLabel
      .replace(/^[^:]+:\s*/, "")
      .replace(/^qwen[\d.]*\s*/i, "")
      // Size and snapshot tokens ("235B-A22B", "32B", "2507") name the build, not the variant.
      .replace(/\b[\w-]*\d[\w-]*[bmk]\b/gi, "")
      .replace(/\b\d{3,}\b/g, "")
      .replace(/\s+/g, " ")
      .replace(/^[\s-]+|[\s-]+$/g, "")
      .trim();
    return variant && !/^[\d.\s-]+$/.test(variant)
      ? `${JOLTS_S2_LABEL} ${variant}`
      : JOLTS_S2_LABEL;
  }
  return fallbackLabel;
}

export type JoltsLimitPeriod = "day" | "week" | "month";

/**
 * Free-plan message limits per tier, counted per user in UTC calendar
 * windows (day, Monday-start week, month). S2 is 20 messages a month with a
 * weekly cap inside it; S1 is generous but bounded so one account cannot
 * drain the shared free upstream quota for everyone.
 */
export const JOLTS_FREE_LIMITS: Readonly<
  Record<JoltsModelTier, Readonly<Record<JoltsLimitPeriod, number>>>
> = {
  s1: { day: 200, week: 1000, month: 3000 },
  s2: { day: 5, week: 10, month: 20 },
};

export type JoltsUsageCounts = Readonly<Record<JoltsLimitPeriod, number>>;

/** Start of the current UTC day, Monday-start week, and month containing `now`. */
export function joltsWindowStarts(now: Date): Record<JoltsLimitPeriod, Date> {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const week = new Date(day);
  week.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { day, week, month };
}

export type JoltsLimitBlock = {
  period: JoltsLimitPeriod;
  limit: number;
  used: number;
};

/**
 * The first window (month, then week, then day) whose free limit `counts`
 * has reached, or null while the tier may still run. Counts are messages
 * already sent in each window, so reaching the limit blocks the next one.
 */
export function joltsLimitBlock(
  tier: JoltsModelTier,
  counts: JoltsUsageCounts,
): JoltsLimitBlock | null {
  for (const period of ["month", "week", "day"] as const) {
    const limit = JOLTS_FREE_LIMITS[tier][period];
    if (counts[period] >= limit) return { period, limit, used: counts[period] };
  }
  return null;
}

const PERIOD_WORD: Record<JoltsLimitPeriod, string> = {
  day: "today",
  week: "this week",
  month: "this month",
};

/** The honest refusal a blocked free run shows. No checkout: invites and credits are the route. */
export function joltsLimitMessage(tier: JoltsModelTier, block: JoltsLimitBlock): string {
  const name = tier === "s1" ? JOLTS_S1_LABEL : JOLTS_S2_LABEL;
  const base = `You've used your ${block.limit} free ${name} messages ${PERIOD_WORD[block.period]}.`;
  return tier === "s2"
    ? `${base} Switch this bot to ${JOLTS_S1_LABEL} to keep chatting, or earn more ${JOLTS_S2_LABEL} messages by inviting friends or redeeming a credit code in Settings.`
    : `${base} It resets ${block.period === "day" ? "tomorrow" : block.period === "week" ? "on Monday" : "next month"}; inviting friends or redeeming a credit code in Settings earns more.`;
}

/**
 * The composer's Effort slider stops — Low, Medium, High, Max — mapped onto
 * the thinking levels a model actually supports. Max is the highest level
 * the model runs (so a model topping out at `high` still gets a Max stop),
 * and a level below Low (`off`, `minimal`) or between High and Max
 * (`xhigh`) is not a stop of its own.
 */
export type JoltsEffortStop = {
  label: "Low" | "Medium" | "High" | "Max";
  level: string;
};

const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function joltsEffortStops(levels: readonly string[]): JoltsEffortStop[] {
  const supported = EFFORT_ORDER.filter((level) => levels.includes(level) && level !== "off");
  if (supported.length === 0) return [];
  const stops: JoltsEffortStop[] = [];
  const add = (label: JoltsEffortStop["label"], level: string | undefined) => {
    if (level && !stops.some((stop) => stop.level === level)) stops.push({ label, level });
  };
  add(
    "Low",
    supported.find((level) => level === "low") ?? supported.find((level) => level === "minimal"),
  );
  add(
    "Medium",
    supported.find((level) => level === "medium"),
  );
  // High is its own stop only when something above it can be Max.
  const highest = supported[supported.length - 1];
  if (highest && highest !== "high")
    add(
      "High",
      supported.find((level) => level === "high"),
    );
  add("Max", highest);
  return stops;
}

/** Index of the slider stop nearest a saved level, for showing the current effort. */
export function joltsEffortStopIndex(stops: readonly JoltsEffortStop[], level: string): number {
  const exact = stops.findIndex((stop) => stop.level === level);
  if (exact >= 0) return exact;
  const rank = EFFORT_ORDER.indexOf(level as (typeof EFFORT_ORDER)[number]);
  let best = 0;
  for (const [index, stop] of stops.entries()) {
    const stopRank = EFFORT_ORDER.indexOf(stop.level as (typeof EFFORT_ORDER)[number]);
    if (stopRank <= rank) best = index;
  }
  return best;
}
