import { createHash } from "node:crypto";
import type { ProductAnalytics } from "@rakazo/adapter-kit";
import type { Actor, Bot } from "@rakazo/contracts";
import { BOT_COLOR_LIST, FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { BotCreationLockedError, personalOrganizationSlug, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { MAIN_BOT_DESCRIPTION, MAIN_BOT_INSTRUCTIONS, MAIN_BOT_NAME } from "./main-bot.prompt.js";

// A deletion keeps the bot id even after a rename, so a later login cannot
// resurrect it. The hash seed predates the Main name and must not change, or
// a deleted main bot would come back under a fresh id.
function mainBotId(actor: Actor) {
  return createHash("sha256")
    .update(JSON.stringify(["rakazo", actor.spaceId, actor.userId]))
    .digest("hex")
    .slice(0, 32);
}

function mainBotInput(actor: Actor) {
  return {
    id: mainBotId(actor),
    name: MAIN_BOT_NAME,
    description: MAIN_BOT_DESCRIPTION,
    instructions: MAIN_BOT_INSTRUCTIONS,
    notifyOnFinish: true,
    dailyCheckIns: false,
    fleetManagement: true,
    computerMode: "dedicated",
    conversationMode: "private",
    color: BOT_COLOR_LIST.find((color) => color.id === "orange")!.hex,
    spawnKey: FIRST_BOT_SPAWN_KEY,
  } as const;
}

async function personalSpace(prisma: PrismaClient, actor: Actor) {
  return prisma.space.findFirst({
    where: {
      id: actor.spaceId,
      isDefault: true,
      createdByUserId: actor.userId,
      organization: { slug: personalOrganizationSlug(actor.userId) },
      pausedAt: null,
      deletingAt: null,
      memberships: { some: { userId: actor.userId } },
    },
    select: { id: true },
  });
}

type BotCreate = ReturnType<typeof mainBotInput>;

export type FirstBotDeps = {
  analytics?: ProductAnalytics;
  prisma: PrismaClient;
  /** Idempotent on spawnKey: a concurrent create of the same key returns the bot that won. */
  createBot: (actor: Actor, input: BotCreate) => Promise<Bot>;
  /** Posts the welcome and tour once, only into an empty thread. */
  greet: (actor: Actor, botId: string) => Promise<boolean>;
  /** Posts the focus choice while the thread is still idle and no tour asks instead. */
  promptFocus: (actor: Actor, botId: string) => Promise<void>;
};

/**
 * Every account has a main bot in its personal space, from signup on. Called
 * on sign-in (so accounts made before the main bot existed, or whose signup
 * hook failed, get one on their next sign-in) and from the client's first
 * load as a fallback. Idempotent: an existing main bot is returned as it is,
 * and one the user archived or deleted is never brought back.
 */
export async function ensureFirstBot(
  deps: FirstBotDeps,
  actor: Actor,
): Promise<{ botId: string | null }> {
  const existing = await existingFirstBot(deps.prisma, actor);
  if (existing === "retired") return { botId: null };
  const botId = existing ?? (await createFirstBot(deps, actor));
  if (!botId) return { botId: null };
  // Greet in the personal space only, and only into an empty thread, so a
  // found bot the user already talks to is left alone while a main bot whose
  // welcome failed last time still gets it. The focus card is the fallback
  // when the tour could not post; it checks for the tour's choice itself.
  if (await personalSpace(deps.prisma, actor)) {
    await bestEffort("main bot welcome tour", deps.greet(actor, botId));
    await bestEffort("main bot focus prompt", deps.promptFocus(actor, botId));
  }
  return { botId };
}

/** The main bot's id, "retired" when the user archived or deleted it, else null. */
async function existingFirstBot(
  prisma: PrismaClient,
  actor: Actor,
): Promise<string | "retired" | null> {
  const candidates = await prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      OR: [{ spawnKey: FIRST_BOT_SPAWN_KEY }, { name: "Chief", archivedAt: null }],
    },
    select: { id: true, spawnKey: true, archivedAt: true },
    orderBy: { createdAt: "asc" },
  });
  const keyed = candidates.find((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY);
  if (keyed) return keyed.archivedAt ? "retired" : keyed.id;
  // A Chief made before the spawn key existed is matched by name.
  const legacy = candidates.at(0);
  if (legacy) return legacy.id;
  const deletion = await prisma.botDeletion.findFirst({
    where: { spaceId: actor.spaceId, id: mainBotId(actor) },
    select: { id: true },
  });
  return deletion ? "retired" : null;
}

async function createFirstBot(deps: FirstBotDeps, actor: Actor): Promise<string | null> {
  if (!(await personalSpace(deps.prisma, actor))) return null;
  let bot: Bot;
  try {
    bot = await deps.createBot(actor, mainBotInput(actor));
  } catch (error) {
    // The owner bars members from creating bots, so the invitee opens the Space as it is.
    if (error instanceof BotCreationLockedError) return null;
    throw error;
  }
  deps.analytics?.capture(
    actor.userId,
    { name: "primary_bot_created" },
    { id: bot.id, at: new Date() },
  );
  return bot.id;
}

/**
 * Sign-in hook: resolve the account's personal space and make sure its main
 * bot exists before the session reaches the home screen. Runs as system
 * because a sign-in has no request actor yet; it only ever touches the
 * signing-in user's own personal space.
 */
export async function ensureMainBotForUser(
  deps: FirstBotDeps,
  userId: string,
): Promise<{ botId: string | null }> {
  return runAsSystem("ensure the main bot at sign-in", async () => {
    const [user, space] = await Promise.all([
      deps.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, deactivatedAt: true },
      }),
      deps.prisma.space.findFirst({
        where: {
          isDefault: true,
          createdByUserId: userId,
          organization: { slug: personalOrganizationSlug(userId) },
          pausedAt: null,
          deletingAt: null,
          memberships: { some: { userId } },
        },
        select: { id: true },
      }),
    ]);
    if (!user || user.deactivatedAt || !space) return { botId: null };
    return ensureFirstBot(deps, {
      userId,
      spaceId: space.id,
      email: user.email,
      isDeploymentOwner: false,
    });
  });
}

/**
 * Whether the person has chatted before, in any Space they made. A request
 * sees only its own Space, so this one read looks past it, and only at
 * whether the person's own Spaces hold anything: ids, never content.
 */
export function hasChatHistory(prisma: PrismaClient, actor: Actor): Promise<boolean> {
  return runAsSystem("check the person's own Spaces for chats", async () => {
    const created = await prisma.space.findMany({
      // Still a member: a Space handed over when they left an organization is no longer theirs to
      // look into, even as a yes or no.
      where: { createdByUserId: actor.userId, memberships: { some: { userId: actor.userId } } },
      select: { id: true },
    });
    const where = {
      spaceId: { in: [actor.spaceId, ...created.map((space) => space.id)] },
    };
    const select = { id: true } as const;
    const found = await Promise.all([
      prisma.bot.findFirst({ where, select }),
      prisma.chatGroup.findFirst({ where, select }),
      prisma.botDeletion.findFirst({ where, select }),
    ]);
    return found.some(Boolean);
  });
}
