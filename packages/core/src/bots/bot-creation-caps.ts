/**
 * Caps on bots creating bots. The main bot commands the team, and a specialist
 * may create a helper, but a bot-created bot never starts an unbounded chain:
 * depth, daily volume, and the size of the whole team are all bounded in code,
 * not left to the model.
 */

/** Active bots one space may hold, however they were created. */
export const MAX_ACTIVE_BOTS_PER_SPACE = 100;
/** Bots created by other bots in one space per rolling 24 hours. */
export const MAX_BOT_CREATED_BOTS_PER_DAY = 20;
/** Bots one bot may create per rolling 24 hours. */
export const MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY = 10;
/**
 * Deepest bot-created generation. The main bot (and any bot a person made) is
 * depth 0, its children depth 1, their children depth 2. A depth 2 bot may
 * message and command the team, but may not create more bots.
 */
export const MAX_BOT_CREATION_DEPTH = 2;

export type BotCreationCounts = {
  /** Depth of the bot asking to create another bot. */
  spawnerDepth: number;
  /** Active (not archived) bots already in the space. */
  activeBots: number;
  /** Bots created by bots in the space in the last 24 hours. */
  botCreatedLast24h: number;
  /** Bots this spawner created in the last 24 hours. */
  createdBySpawnerLast24h: number;
};

export type BotCreationDecision = { ok: true } | { ok: false; error: string };

export function evaluateBotCreationCaps(counts: BotCreationCounts): BotCreationDecision {
  if (counts.spawnerDepth >= MAX_BOT_CREATION_DEPTH) {
    return {
      ok: false,
      error:
        "Bots created by bots can only go two levels deep, and this bot is at that limit. Ask the main bot or the user to create the new bot instead.",
    };
  }
  if (counts.activeBots >= MAX_ACTIVE_BOTS_PER_SPACE) {
    return {
      ok: false,
      error: `This space already has ${MAX_ACTIVE_BOTS_PER_SPACE} active bots, the most it can hold. Archive a bot that is no longer needed before creating another.`,
    };
  }
  if (counts.botCreatedLast24h >= MAX_BOT_CREATED_BOTS_PER_DAY) {
    return {
      ok: false,
      error: `Bots have already created ${MAX_BOT_CREATED_BOTS_PER_DAY} bots in this space in the last 24 hours, the daily limit. The user can still create a bot themselves.`,
    };
  }
  if (counts.createdBySpawnerLast24h >= MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY) {
    return {
      ok: false,
      error: `This bot has already created ${MAX_BOTS_CREATED_BY_ONE_BOT_PER_DAY} bots in the last 24 hours, its daily limit.`,
    };
  }
  return { ok: true };
}
