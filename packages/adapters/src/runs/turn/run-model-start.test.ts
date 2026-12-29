import { expect, it, vi } from "vitest";
import { aiRecipient } from "../../models/ai-consent.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { runModelBackups, siblingFallbackChoices, startRunModel } from "./run-model-start.js";

it("starts on the authorized organization key without hosted model access", async () => {
  const load = vi.fn(async () => "fixture-organization-key");
  const deps = {
    prisma: {
      organizationModelConnection: {
        findFirst: async () => ({ secretId: "fixture", ciphertext: "sealed" }),
      },
      spaceMember: {
        findUnique: async () => ({
          member: { role: "member", organization: { modelCredits: null, billing: null } },
        }),
      },
    },
    secretStore: { load },
    billingEnabled: true,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = runModelBackups(deps, run, {}, false, vi.fn(), true);
  const result = await startRunModel(
    deps,
    run,
    {
      provider: "openai",
      id: "fixture-model",
      credential: null,
      thinkingLevel: null,
      connectionId: "organization:shared",
    },
    undefined,
    backups,
    vi.fn(),
  );
  expect(result.start?.resolved).toMatchObject({
    apiKey: "fixture-organization-key",
    billing: "organization",
  });
  await expect(backups.load()).resolves.toEqual([]);
});

it("fails a removed organization selection before reading saved personal backups", async () => {
  const findPersonalChoices = vi
    .fn()
    .mockResolvedValue([{ provider: "openai", modelId: "fixture-backup", position: 1 }]);
  const deps = {
    prisma: {
      organizationModelConnection: { findFirst: async () => null },
      userModelRoleChoice: { findMany: findPersonalChoices },
      spaceSettingOverride: { findUnique: async () => null },
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = runModelBackups(deps, run, {}, false, vi.fn(), true);
  const result = await startRunModel(
    deps,
    run,
    {
      provider: "openai",
      id: "fixture-model",
      credential: null,
      thinkingLevel: null,
      connectionId: "organization:removed",
    },
    undefined,
    backups,
    vi.fn(),
  );
  expect(result.failure?.message).toBe(
    "Choose an available organization model or switch to your saved model.",
  );
  expect(findPersonalChoices).not.toHaveBeenCalled();
});

it("leaves out a backup whose provider the member declined in the Space", async () => {
  const declined = aiRecipient({ provider: "openai", use: "model" })!;
  const deps = {
    prisma: {
      userModelRoleChoice: {
        findMany: async () => [
          { provider: "anthropic", modelId: "fixture-primary", position: 0 },
          { provider: "openai", modelId: "fixture-declined", position: 1 },
          { provider: "google", modelId: "fixture-kept", position: 2 },
        ],
      },
      spaceSettingOverride: { findUnique: async () => null },
      aiDataDecision: { findMany: async () => [{ recipientKey: declined.key }] },
      userModelPreference: { findMany: async () => [] },
      userModelCredential: { findMany: async () => [] },
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = await runModelBackups(deps, run, {}, false, vi.fn()).load();
  expect(backups.map((choice) => choice.modelId)).toEqual(["fixture-kept"]);
});

it("uses the turn's backup snapshot and still checks the member's declined providers", async () => {
  const declined = aiRecipient({ provider: "openai", use: "model" })!;
  const read = vi.fn();
  const deps = {
    prisma: {
      spaceSettingOverride: { findUnique: read },
      aiDataDecision: { findMany: async () => [{ recipientKey: declined.key }] },
      userModelPreference: { findMany: async () => [] },
      userModelCredential: { findMany: async () => [] },
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const kept = { provider: "google", modelId: "fixture-kept" };
  const choices = runModelBackups(deps, run, {}, false, vi.fn(), false, {
    primary: { provider: "anthropic", modelId: "fixture-primary" },
    backups: [{ provider: "openai", modelId: "fixture-declined" }, kept],
  });
  expect(await choices.load()).toEqual([kept]);
  expect(read).not.toHaveBeenCalled();
});

it("offers same-connection siblings after chosen backups, without repeating either", async () => {
  const deps = {
    prisma: { aiDataDecision: { findMany: async () => [] } },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const primary = {
    provider: "groq",
    modelId: "openai/gpt-oss-20b",
    credentialId: "connection-1",
    allowSiblings: true,
  };
  expect(siblingFallbackChoices(primary).map((choice) => choice.modelId)).toEqual([
    "openai/gpt-oss-120b",
    "qwen/qwen3-32b",
  ]);
  expect(
    siblingFallbackChoices({ ...primary, modelId: "qwen/qwen3-32b" }).map(
      (choice) => choice.modelId,
    ),
  ).toEqual(["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
  expect(siblingFallbackChoices({ ...primary, allowSiblings: false })).toEqual([]);
  expect(
    siblingFallbackChoices({ provider: "anthropic", modelId: "fixture", allowSiblings: true }),
  ).toEqual([]);

  // Chosen backups lead; a sibling already chosen is not repeated.
  const withChosen = runModelBackups(
    deps,
    run,
    {},
    false,
    vi.fn(),
    false,
    {
      primary: { provider: "groq", modelId: "openai/gpt-oss-20b", credentialId: "connection-1" },
      backups: [
        { provider: "google", modelId: "fixture-chosen" },
        { provider: "groq", modelId: "openai/gpt-oss-120b", credentialId: "connection-1" },
      ],
    },
    primary,
  );
  expect((await withChosen.load()).map((choice) => choice.modelId)).toEqual([
    "fixture-chosen",
    "openai/gpt-oss-120b",
    "qwen/qwen3-32b",
  ]);

  // A composer-picked primary blocks account backups, not same-connection siblings.
  const fixed = runModelBackups(deps, run, {}, false, vi.fn(), true, undefined, primary);
  expect(await fixed.load()).toEqual([
    { provider: "groq", modelId: "openai/gpt-oss-120b", credentialId: "connection-1" },
    { provider: "groq", modelId: "qwen/qwen3-32b", credentialId: "connection-1" },
  ]);
});
