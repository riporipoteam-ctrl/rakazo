import { describe, expect, it } from "vitest";
import {
  evaluateBotCreationCaps,
  MAX_ACTIVE_BOTS_PER_SPACE,
  MAX_BOT_CREATED_BOTS_PER_DAY,
  MAX_BOT_CREATION_DEPTH,
  MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY,
} from "./bot-creation-caps.js";

const under = {
  spawnerDepth: 0,
  activeBots: 1,
  botCreatedLast24h: 0,
  createdBySpawnerLast24h: 0,
};

describe("evaluateBotCreationCaps", () => {
  it("allows the main bot and a specialist to create bots", () => {
    expect(evaluateBotCreationCaps(under)).toEqual({ ok: true });
    expect(evaluateBotCreationCaps({ ...under, spawnerDepth: 1 })).toEqual({ ok: true });
  });

  it("stops a bot-created chain at the depth limit", () => {
    const decision = evaluateBotCreationCaps({ ...under, spawnerDepth: MAX_BOT_CREATION_DEPTH });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.error).toContain("two levels deep");
  });

  it("caps the size of the team", () => {
    expect(
      evaluateBotCreationCaps({ ...under, activeBots: MAX_ACTIVE_BOTS_PER_SPACE - 1 }),
    ).toEqual({ ok: true });
    expect(evaluateBotCreationCaps({ ...under, activeBots: MAX_ACTIVE_BOTS_PER_SPACE }).ok).toBe(
      false,
    );
  });

  it("caps how many bots bots create per day, overall and per spawner", () => {
    expect(
      evaluateBotCreationCaps({ ...under, botCreatedLast24h: MAX_BOT_CREATED_BOTS_PER_DAY }).ok,
    ).toBe(false);
    expect(
      evaluateBotCreationCaps({
        ...under,
        createdBySpawnerLast24h: MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY,
      }).ok,
    ).toBe(false);
    expect(
      evaluateBotCreationCaps({
        ...under,
        botCreatedLast24h: MAX_BOT_CREATED_BOTS_PER_DAY - 1,
        createdBySpawnerLast24h: MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY - 1,
      }),
    ).toEqual({ ok: true });
  });
});
