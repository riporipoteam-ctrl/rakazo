import type { Actor, Bot } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import { BotCreationLockedError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { FirstBotDeps } from "./first-bot.js";
import { ensureFirstBot } from "./first-bot.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
};

function fixture(
  options: {
    candidates?: { id: string; spawnKey: string | null; archivedAt?: Date | null }[];
    deletion?: { id: string };
    created?: string;
    personal?: boolean;
  } = {},
) {
  const deps = {
    analytics: { capture: vi.fn() },
    prisma: {
      bot: {
        findMany: vi.fn(async () =>
          (options.candidates ?? []).map((bot) => ({ archivedAt: null, ...bot })),
        ),
        findFirst: vi.fn(async () => null),
      },
      chatGroup: { findFirst: vi.fn(async () => null) },
      space: {
        findFirst: vi.fn(async () => (options.personal === false ? null : { id: actor.spaceId })),
        findMany: vi.fn(async () => []),
      },
      botDeletion: {
        findFirst: vi.fn(async () => options.deletion ?? null),
      },
      user: { findUnique: vi.fn(async () => ({ email: actor.email, deactivatedAt: null })) },
    },
    createBot: vi.fn(
      async (_actor: Actor, _input: { spawnKey?: string }) =>
        ({ id: options.created ?? "main-new" }) as Bot,
    ),
    greet: vi.fn(async () => true),
    promptFocus: vi.fn(async () => undefined),
  };
  return { deps, run: (owner = actor) => ensureFirstBot(deps as unknown as FirstBotDeps, owner) };
}

describe("ensureFirstBot", () => {
  it("creates Main, the chief of staff, and greets with the tour", async () => {
    const { deps, run } = fixture();
    await expect(run()).resolves.toEqual({ botId: "main-new" });
    expect(deps.createBot).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({
        name: "Main",
        description: expect.stringContaining("chief of staff"),
        instructions: expect.stringContaining("spawn_bot"),
        dailyCheckIns: false,
        fleetManagement: true,
        color: "#FF781C",
        conversationMode: "private",
        spawnKey: FIRST_BOT_SPAWN_KEY,
      }),
    );
    expect(deps.analytics.capture).toHaveBeenCalledWith(
      actor.userId,
      { name: "primary_bot_created" },
      { id: "main-new", at: expect.any(Date) },
    );
    expect(deps.greet).toHaveBeenCalledWith(actor, "main-new");
    expect(deps.promptFocus).toHaveBeenCalledWith(actor, "main-new");
    expect(deps.greet.mock.invocationCallOrder[0]).toBeLessThan(
      deps.promptFocus.mock.invocationCallOrder[0]!,
    );
  });

  it("leaves the main bot's reply mode and avatar set to the account defaults", async () => {
    const { deps, run } = fixture();
    await run();
    const input = deps.createBot.mock.calls[0]?.[1];
    expect(input).not.toHaveProperty("replyMode");
    expect(input).not.toHaveProperty("avatarSet");
    expect(input).not.toHaveProperty("avatarSetPinned");
  });

  it("gives an existing account without a main bot one on its next sign-in", async () => {
    // No chat-history gate: other bots in the space do not block the main bot.
    const { deps, run } = fixture();
    await expect(run()).resolves.toEqual({ botId: "main-new" });
    expect(deps.createBot).toHaveBeenCalledOnce();
  });

  it("reuses the bot with the first-run key before a legacy Chief", async () => {
    const { deps, run } = fixture({
      candidates: [
        { id: "legacy", spawnKey: null },
        { id: "keyed", spawnKey: FIRST_BOT_SPAWN_KEY },
      ],
    });
    await expect(run()).resolves.toEqual({ botId: "keyed" });
    expect(deps.createBot).not.toHaveBeenCalled();
    // The tour only posts into an empty thread, so greeting a found bot is safe.
    expect(deps.greet).toHaveBeenCalledWith(actor, "keyed");
  });

  it("reuses a Chief made before the first-run key existed", async () => {
    const { deps, run } = fixture({ candidates: [{ id: "legacy", spawnKey: null }] });
    await expect(run()).resolves.toEqual({ botId: "legacy" });
    expect(deps.createBot).not.toHaveBeenCalled();
    expect(deps.prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "space-1",
          OR: [{ spawnKey: FIRST_BOT_SPAWN_KEY }, { name: "Chief", archivedAt: null }],
        },
      }),
    );
  });

  it("never brings back a main bot the user archived", async () => {
    const { deps, run } = fixture({
      candidates: [{ id: "gone", spawnKey: FIRST_BOT_SPAWN_KEY, archivedAt: new Date() }],
    });
    await expect(run()).resolves.toEqual({ botId: null });
    expect(deps.createBot).not.toHaveBeenCalled();
    expect(deps.greet).not.toHaveBeenCalled();
  });

  it("never brings back a main bot the user deleted", async () => {
    const { deps, run } = fixture({ deletion: { id: "deleted-main" } });
    await expect(run()).resolves.toEqual({ botId: null });
    expect(deps.createBot).not.toHaveBeenCalled();
    expect(deps.greet).not.toHaveBeenCalled();
  });

  it("does not create a main bot outside the personal space", async () => {
    const { deps, run } = fixture({ personal: false });
    await expect(run()).resolves.toEqual({ botId: null });
    expect(deps.createBot).not.toHaveBeenCalled();
  });

  it("returns the bot a concurrent first load created", async () => {
    // The repository answers a lost (spaceId, spawnKey) race with the winner.
    const { deps, run } = fixture({ created: "winner" });
    const [first, second] = await Promise.all([run(), run()]);
    expect(first).toEqual({ botId: "winner" });
    expect(second).toEqual({ botId: "winner" });
    expect(
      deps.createBot.mock.calls.every(([, input]) => input.spawnKey === FIRST_BOT_SPAWN_KEY),
    ).toBe(true);
  });

  it("opens the Space without Main when its owner bars members from creating bots", async () => {
    const { deps, run } = fixture();
    deps.createBot.mockRejectedValueOnce(new BotCreationLockedError());
    await expect(run()).resolves.toEqual({ botId: null });
    expect(deps.greet).not.toHaveBeenCalled();
  });

  it("still opens Main when greeting it fails", async () => {
    const { deps, run } = fixture();
    deps.greet.mockRejectedValue(new Error("db down"));
    deps.promptFocus.mockRejectedValue(new Error("db down"));
    await expect(run()).resolves.toEqual({ botId: "main-new" });
  });
});
