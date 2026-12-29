import { ClientError, spendingPeriodStart } from "@rakazo/core";
import type { VoiceUsageRow } from "@rakazo/db";

/** Free included voice: spoken bot replies per account, reset at local midnight and Monday. */
export const FREE_VOICE_MESSAGES_PER_DAY = 50;
export const FREE_VOICE_MESSAGES_PER_WEEK = 150;
export const VOICE_LIMIT_CODE = "VOICE_LIMIT_REACHED";

/**
 * Utterances sharing a voice message id belong to one spoken reply while they keep arriving.
 * A later reuse of the same id is a new reply, so a client cannot stretch one id forever.
 */
const MESSAGE_GAP_MS = 10 * 60_000;

export interface VoiceAllowance {
  dayUsed: number;
  dayLimit: number;
  weekUsed: number;
  weekLimit: number;
  dayResetsAt: string;
  weekResetsAt: string;
}

interface VoiceMessage {
  startedAt: number;
  firstRowId: string;
  rowIds: Set<string>;
}

/** Groups utterance rows into spoken replies, oldest first. Rows arrive oldest first. */
export function voiceMessages(rows: readonly VoiceUsageRow[]): VoiceMessage[] {
  const open = new Map<string, { message: VoiceMessage; lastAt: number }>();
  const messages: VoiceMessage[] = [];
  for (const row of rows) {
    const at = row.createdAt.getTime();
    const key = row.voiceMessageId ?? row.id;
    const current = open.get(key);
    if (current && at - current.lastAt <= MESSAGE_GAP_MS) {
      current.message.rowIds.add(row.id);
      current.lastAt = at;
      continue;
    }
    const message: VoiceMessage = { startedAt: at, firstRowId: row.id, rowIds: new Set([row.id]) };
    messages.push(message);
    open.set(key, { message, lastAt: at });
  }
  return messages.sort(
    (a, b) => a.startedAt - b.startedAt || (a.firstRowId < b.firstRowId ? -1 : 1),
  );
}

function windowStarts(now: Date, timezone: string | null | undefined) {
  const dayStart = spendingPeriodStart("day", now, timezone, now);
  const weekStart = spendingPeriodStart("week", now, timezone, now);
  return {
    dayStart,
    weekStart,
    // The next period's start, found from an instant safely inside it across DST shifts.
    dayResetsAt: spendingPeriodStart(
      "day",
      now,
      timezone,
      new Date(dayStart.getTime() + 36 * 3_600_000),
    ),
    weekResetsAt: spendingPeriodStart(
      "week",
      now,
      timezone,
      new Date(weekStart.getTime() + 8 * 24 * 3_600_000),
    ),
  };
}

/** How far back usage rows must be read to group and count both windows. */
export function voiceAllowanceSince(now: Date, timezone: string | null | undefined): Date {
  const { weekStart } = windowStarts(now, timezone);
  return new Date(weekStart.getTime() - MESSAGE_GAP_MS);
}

export function voiceAllowance(
  rows: readonly VoiceUsageRow[],
  now: Date,
  timezone: string | null | undefined,
): VoiceAllowance {
  const { dayStart, weekStart, dayResetsAt, weekResetsAt } = windowStarts(now, timezone);
  const messages = voiceMessages(rows);
  return {
    dayUsed: messages.filter((message) => message.startedAt >= dayStart.getTime()).length,
    dayLimit: FREE_VOICE_MESSAGES_PER_DAY,
    weekUsed: messages.filter((message) => message.startedAt >= weekStart.getTime()).length,
    weekLimit: FREE_VOICE_MESSAGES_PER_WEEK,
    dayResetsAt: dayResetsAt.toISOString(),
    weekResetsAt: weekResetsAt.toISOString(),
  };
}

/**
 * Whether the reply the just-admitted row `ownRowId` belongs to is inside the free allowance.
 * The row is recorded before this runs, so parallel requests rank against each other by when
 * their reply started instead of each seeing room for the last free reply. A continuation of
 * a reply that started inside the allowance stays allowed.
 */
export function voiceMessageAllowed(
  rows: readonly VoiceUsageRow[],
  ownRowId: string,
  now: Date,
  timezone: string | null | undefined,
): { allowed: boolean; usage: VoiceAllowance; spent?: "day" | "week" } {
  const usage = voiceAllowance(rows, now, timezone);
  const { dayStart, weekStart } = windowStarts(now, timezone);
  const messages = voiceMessages(rows);
  const own = messages.find((message) => message.rowIds.has(ownRowId));
  if (!own) return { allowed: false, usage, spent: "day" };
  const rank = (start: Date) =>
    messages.filter(
      (message) =>
        message.startedAt >= start.getTime() &&
        (message.startedAt < own.startedAt ||
          (message.startedAt === own.startedAt && message.firstRowId <= own.firstRowId)),
    ).length;
  if (own.startedAt >= dayStart.getTime() && rank(dayStart) > FREE_VOICE_MESSAGES_PER_DAY)
    return { allowed: false, usage, spent: "day" };
  if (own.startedAt >= weekStart.getTime() && rank(weekStart) > FREE_VOICE_MESSAGES_PER_WEEK)
    return { allowed: false, usage, spent: "week" };
  return { allowed: true, usage };
}

function resetTime(iso: string, timezone: string | null | undefined, weekday: boolean): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone || "UTC",
      ...(weekday ? { weekday: "long" as const } : {}),
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

/** The refusal a caller reads in the call caption when the free allowance is spent. */
export function voiceLimitError(
  spent: "day" | "week",
  usage: VoiceAllowance,
  timezone: string | null | undefined,
): ClientError {
  const message =
    spent === "day"
      ? `You've used all ${usage.dayLimit} free voice messages for today. More unlock at ${resetTime(usage.dayResetsAt, timezone, false)}. You can keep chatting by text.`
      : `You've used all ${usage.weekLimit} free voice messages for this week. More unlock on ${resetTime(usage.weekResetsAt, timezone, true)}. You can keep chatting by text.`;
  return new ClientError("TOO_MANY_REQUESTS", message, VOICE_LIMIT_CODE, {
    details: { usage: { ...usage } },
  });
}
