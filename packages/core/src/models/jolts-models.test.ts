import { describe, expect, it } from "vitest";
import {
  joltsEffortStopIndex,
  joltsEffortStops,
  joltsLimitBlock,
  joltsLimitMessage,
  joltsModelDisplayName,
  joltsModelTier,
  joltsProviderDisplayName,
  joltsWindowStarts,
} from "./jolts-models.js";

describe("jolts model names", () => {
  it("classifies GPT-OSS as S1 and Qwen as S2 by real model id", () => {
    expect(joltsModelTier("openai/gpt-oss-120b")).toBe("s1");
    expect(joltsModelTier("@cf/openai/gpt-oss-20b")).toBe("s1");
    expect(joltsModelTier("qwen/qwen3-32b")).toBe("s2");
    expect(joltsModelTier("Qwen/Qwen3-Coder-480B")).toBe("s2");
    expect(joltsModelTier("claude-haiku-5-5")).toBeNull();
    expect(joltsModelTier("deepseek-v4.1-flash")).toBeNull();
  });

  it("renames the provider display only for the jolts provider", () => {
    expect(joltsProviderDisplayName("groq", "Groq")).toBe("Jolts");
    expect(joltsProviderDisplayName("openrouter", "OpenRouter")).toBe("OpenRouter");
  });

  it("shows Jolts S1 / S2 instead of upstream model names", () => {
    expect(joltsModelDisplayName("openai/gpt-oss-120b", "GPT-OSS 120B")).toBe("Jolts S1");
    expect(joltsModelDisplayName("openai/gpt-oss-20b", "GPT-OSS 20B")).toBe("Jolts S1 Mini");
    expect(joltsModelDisplayName("qwen/qwen3-32b", "Qwen3 32B")).toBe("Jolts S2");
    expect(joltsModelDisplayName("qwen/qwen3-coder", "Qwen3 Coder 480B")).toBe("Jolts S2 Coder");
    expect(joltsModelDisplayName("qwen/qwen3-max", "Alibaba: Qwen3 Max")).toBe("Jolts S2 Max");
    expect(
      joltsModelDisplayName("qwen.qwen3-235b-a22b-2507-v1:0", "Qwen3 235B-A22B Instruct 2507"),
    ).toBe("Jolts S2 Instruct");
    expect(joltsModelDisplayName("claude-haiku-5-5", "Claude Haiku 5.5")).toBe("Claude Haiku 5.5");
  });
});

describe("jolts free limits", () => {
  it("blocks S2 at 20 a month, 10 a week, 5 a day", () => {
    expect(joltsLimitBlock("s2", { day: 0, week: 0, month: 19 })).toBeNull();
    expect(joltsLimitBlock("s2", { day: 0, week: 0, month: 20 })).toEqual({
      period: "month",
      limit: 20,
      used: 20,
    });
    expect(joltsLimitBlock("s2", { day: 0, week: 10, month: 12 })?.period).toBe("week");
    expect(joltsLimitBlock("s2", { day: 5, week: 5, month: 5 })?.period).toBe("day");
  });

  it("keeps S1 generous", () => {
    expect(joltsLimitBlock("s1", { day: 199, week: 999, month: 2999 })).toBeNull();
    expect(joltsLimitBlock("s1", { day: 200, week: 200, month: 200 })?.period).toBe("day");
  });

  it("starts windows at UTC day, Monday, and month", () => {
    // 2026-12-29 is a Tuesday.
    const starts = joltsWindowStarts(new Date("2026-12-29T15:57:00Z"));
    expect(starts.day.toISOString()).toBe("2026-12-29T00:00:00.000Z");
    expect(starts.week.toISOString()).toBe("2026-12-28T00:00:00.000Z");
    expect(starts.month.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("refuses honestly, pointing at S1 and invites/credits, never a checkout", () => {
    const message = joltsLimitMessage("s2", { period: "month", limit: 20, used: 20 });
    expect(message).toContain("20 free Jolts S2 messages this month");
    expect(message).toContain("Jolts S1");
    expect(message).toContain("inviting friends");
    expect(message.toLowerCase()).not.toContain("pay");
    expect(message.toLowerCase()).not.toContain("card");
  });
});

describe("jolts effort stops", () => {
  it("maps a low/medium/high model to Low, Medium, Max", () => {
    expect(joltsEffortStops(["low", "medium", "high"])).toEqual([
      { label: "Low", level: "low" },
      { label: "Medium", level: "medium" },
      { label: "Max", level: "high" },
    ]);
  });

  it("maps a full-range model to Low, Medium, High, Max", () => {
    expect(joltsEffortStops(["off", "minimal", "low", "medium", "high", "xhigh", "max"])).toEqual([
      { label: "Low", level: "low" },
      { label: "Medium", level: "medium" },
      { label: "High", level: "high" },
      { label: "Max", level: "max" },
    ]);
  });

  it("offers nothing for a model without thinking levels", () => {
    expect(joltsEffortStops([])).toEqual([]);
    expect(joltsEffortStops(["off"])).toEqual([]);
  });

  it("places a saved level on the nearest stop at or below it", () => {
    const stops = joltsEffortStops(["low", "medium", "high", "max"]);
    expect(joltsEffortStopIndex(stops, "medium")).toBe(1);
    expect(joltsEffortStopIndex(stops, "xhigh")).toBe(2);
    expect(joltsEffortStopIndex(stops, "off")).toBe(0);
  });
});
