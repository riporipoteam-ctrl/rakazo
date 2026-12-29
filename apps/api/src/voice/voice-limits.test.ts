import type { VoiceUsageRow } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import {
  FREE_VOICE_MESSAGES_PER_DAY,
  FREE_VOICE_MESSAGES_PER_WEEK,
  voiceAllowance,
  voiceLimitError,
  voiceMessageAllowed,
  voiceMessages,
} from "./voice-limits.js";

// A Wednesday; the week began Monday 2026-12-28 in UTC.
const now = new Date("2026-12-30T15:00:00Z");

function row(id: string, at: string, voiceMessageId: string | null = null): VoiceUsageRow {
  return { id, voiceMessageId, createdAt: new Date(at) };
}

/** `count` separate replies today, the last one the just-admitted row. */
function repliesToday(count: number): VoiceUsageRow[] {
  return Array.from({ length: count }, (_, index) =>
    row(
      `row-${index}`,
      new Date(now.getTime() - (count - index) * 60_000).toISOString(),
      `reply-${index}`,
    ),
  );
}

describe("voiceMessages", () => {
  it("groups the utterances of one reply and splits a reused id after a gap", () => {
    const messages = voiceMessages([
      row("a", "2026-12-30T10:00:00Z", "reply-1"),
      row("b", "2026-12-30T10:00:20Z", "reply-1"),
      row("c", "2026-12-30T10:20:00Z", "reply-1"),
      row("d", "2026-12-30T10:21:00Z"),
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[0]?.rowIds).toEqual(new Set(["a", "b"]));
  });
});

describe("voiceAllowance", () => {
  it("counts today and this week and names the resets", () => {
    const usage = voiceAllowance(
      [
        row("mon", "2026-12-28T10:00:00Z", "reply-mon"),
        row("today", "2026-12-30T10:00:00Z", "reply-today"),
        row("today-2", "2026-12-30T10:00:30Z", "reply-today"),
        row("last-week", "2026-12-27T10:00:00Z", "reply-old"),
      ],
      now,
      "UTC",
    );
    expect(usage.dayUsed).toBe(1);
    expect(usage.weekUsed).toBe(2);
    expect(usage.dayResetsAt).toBe("2026-12-31T00:00:00.000Z");
    expect(usage.weekResetsAt).toBe("2027-01-04T00:00:00.000Z");
  });

  it("resets at the account's local midnight", () => {
    const usage = voiceAllowance([], new Date("2026-12-30T23:30:00Z"), "Europe/Sarajevo");
    // Already Dec 31 locally; the next local midnight is Jan 1 00:00 CET.
    expect(usage.dayResetsAt).toBe("2026-12-31T23:00:00.000Z");
  });
});

describe("voiceMessageAllowed", () => {
  it("allows the fiftieth reply today and refuses the fifty-first", () => {
    const fifty = repliesToday(FREE_VOICE_MESSAGES_PER_DAY);
    expect(voiceMessageAllowed(fifty, "row-49", now, "UTC").allowed).toBe(true);
    const fiftyOne = repliesToday(FREE_VOICE_MESSAGES_PER_DAY + 1);
    const verdict = voiceMessageAllowed(fiftyOne, "row-50", now, "UTC");
    expect(verdict.allowed).toBe(false);
    expect(verdict.spent).toBe("day");
  });

  it("lets a reply that started inside the allowance finish its sentences", () => {
    const rows = repliesToday(FREE_VOICE_MESSAGES_PER_DAY);
    rows.push(row("extra-sentence", now.toISOString(), "reply-49"));
    expect(voiceMessageAllowed(rows, "extra-sentence", now, "UTC").allowed).toBe(true);
  });

  it("refuses past the weekly allowance even on a fresh day", () => {
    const rows = Array.from({ length: FREE_VOICE_MESSAGES_PER_WEEK + 1 }, (_, index) =>
      row(
        `row-${index}`,
        new Date(Date.parse("2026-12-28T01:00:00Z") + index * 600_000).toISOString(),
        `reply-${index}`,
      ),
    );
    const verdict = voiceMessageAllowed(rows, `row-${FREE_VOICE_MESSAGES_PER_WEEK}`, now, "UTC");
    expect(verdict.allowed).toBe(false);
    expect(verdict.spent).toBe("week");
  });

  it("counts utterances without a reply id one by one", () => {
    const rows = Array.from({ length: FREE_VOICE_MESSAGES_PER_DAY + 1 }, (_, index) =>
      row(`row-${index}`, new Date(now.getTime() - (50 - index) * 1000).toISOString()),
    );
    expect(voiceMessageAllowed(rows, "row-50", now, "UTC").allowed).toBe(false);
  });
});

describe("voiceLimitError", () => {
  it("says what is spent and when more unlocks", () => {
    const usage = voiceAllowance(repliesToday(50), now, "UTC");
    const error = voiceLimitError("day", usage, "UTC");
    expect(error.code).toBe("VOICE_LIMIT_REACHED");
    expect(error.message).toContain("50 free voice messages for today");
    expect(error.message).toContain("12:00 AM");
  });
});
