import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  assertEditableBotInSpace,
  assertMcpConnectionAllowed,
  IsolationError,
  mcpServerIn,
} from "@rakazo/db";

export async function assignMcpServer(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId: string; serverId: string },
) {
  const [bot, server] = await Promise.all([
    assertEditableBotInSpace(tx, actor, input.botId, { ignorePrivateMode: true }),
    tx.mcpServer.findFirst({
      where: {
        id: input.serverId,
        ...mcpServerIn(actor),
        enabled: true,
      },
      select: { id: true, installId: true, organizationId: true },
    }),
  ]);
  if (!server) throw new IsolationError();
  await assertMcpConnectionAllowed(tx, actor, server);
  const owner = { botId: bot.id, serverId: server.id, userId: actor.userId };
  return tx.botMcpServer.upsert({
    where: { botId_serverId_userId: owner },
    create: { ...owner, spaceId: actor.spaceId },
    update: {},
  });
}

export class AppCardChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "This account or connection card changed. Ask for a new connection card.");
  }
}

/** Chat access suffices to use an existing grant. Only a new assignment edits the bot. */
export async function ensureAppServerAccess(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId: string; serverId: string; revision: number },
) {
  const server = await tx.mcpServer.findFirst({
    where: {
      id: input.serverId,
      revision: input.revision,
      ...mcpServerIn(actor),
      enabled: true,
    },
    select: {
      id: true,
      installId: true,
      organizationId: true,
      allBots: true,
      assignments: {
        where: { botId: input.botId, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!server) throw new AppCardChangedError();
  await assertMcpConnectionAllowed(tx, actor, server);
  if (!server.allBots && !server.assignments.length) await assignMcpServer(tx, actor, input);
}

/**
 * Apply a connect card's install scope after the user approved it by signing in: `all_bots`
 * opens the server to every bot in the space, `bots` assigns the named bots (ones archived or
 * removed since the card was shown gain nothing), `self`/absent keeps the requesting bot only.
 * Organization servers keep organization access rules and are never widened here.
 */
export async function applyAppInstallScope(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: {
    botId: string;
    serverId: string;
    revision: number;
    scope?: { kind: "self" | "bots" | "all_bots"; botIds?: string[] } | null;
  },
) {
  await ensureAppServerAccess(tx, actor, input);
  const scope = input.scope;
  if (!scope || scope.kind === "self") return;
  const server = await tx.mcpServer.findFirst({
    where: { id: input.serverId, ...mcpServerIn(actor), enabled: true },
    select: { id: true, organizationId: true, allBots: true },
  });
  if (!server || server.organizationId) return;
  if (scope.kind === "all_bots") {
    if (!server.allBots)
      await tx.mcpServer.update({ where: { id: server.id }, data: { allBots: true } });
    return;
  }
  const wanted = [...new Set(scope.botIds ?? [])].filter((id) => id !== input.botId);
  if (!wanted.length) return;
  const bots = await tx.bot.findMany({
    where: { id: { in: wanted }, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  for (const bot of bots) {
    try {
      await assignMcpServer(tx, actor, { botId: bot.id, serverId: server.id });
    } catch (error) {
      // A bot the user cannot edit gains nothing; the connection itself still stands.
      if (!(error instanceof IsolationError)) throw error;
    }
  }
}
