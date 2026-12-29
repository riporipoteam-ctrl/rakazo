import { describe, expect, it } from "vitest";
import {
  buildIntegrationCatalogue,
  filterCatalogueEntries,
  MANAGED_CATALOGUE_PROVIDERS,
  presetCatalogueEntry,
  resolveIntegrationInstallScope,
} from "./integration-catalogue.js";
import { MCP_SOURCE_PRESETS } from "./mcp-source-presets.js";

describe("integration catalogue", () => {
  it("covers the headline apps with auth type and scopes summary", () => {
    const byId = new Map(
      MCP_SOURCE_PRESETS.map((preset) => [preset.id, presetCatalogueEntry(preset)]),
    );
    for (const id of [
      "github",
      "gmail",
      "google-drive",
      "google-calendar",
      "slack",
      "notion",
      "linear",
    ])
      expect(byId.get(id), id).toMatchObject({ featured: true });
    expect(byId.get("github")).toMatchObject({ authType: "device_flow" });
    expect(byId.get("github")?.scopesSummary).toContain("repo");
    expect(byId.get("gmail")?.scopesSummary).toContain("Google OAuth client");
    expect(byId.get("notion")).toMatchObject({ authType: "oauth", initial: "N" });
    for (const entry of byId.values()) {
      expect(entry.description.length, entry.id).toBeGreaterThan(0);
      expect(entry.scopesSummary.length, entry.id).toBeGreaterThan(0);
      expect(entry.initial.length, entry.id).toBe(1);
    }
  });

  it("never renders blank: custom routes exist and managed providers name their env vars", () => {
    const catalogue = buildIntegrationCatalogue({ presets: [], managedCatalogAvailable: false });
    expect(catalogue.customEntries.map((entry) => entry.id)).toEqual([
      "custom-mcp",
      "openapi",
      "graphql",
    ]);
    expect(catalogue.managedProviders.every((provider) => !provider.available)).toBe(true);
    expect(MANAGED_CATALOGUE_PROVIDERS.find((p) => p.id === "composio")?.envVars).toEqual([
      "COMPOSIO_API_KEY",
    ]);
    expect(MANAGED_CATALOGUE_PROVIDERS.find((p) => p.id === "pipedream")?.envVars).toContain(
      "PIPEDREAM_CLIENT_SECRET",
    );
  });

  it("searches by name, description and auth label", () => {
    const { entries } = buildIntegrationCatalogue({
      presets: MCP_SOURCE_PRESETS,
      managedCatalogAvailable: true,
    });
    expect(filterCatalogueEntries(entries, "gmail").map((e) => e.id)).toContain("gmail");
    expect(filterCatalogueEntries(entries, "device sign-in").map((e) => e.id)).toContain("github");
    expect(filterCatalogueEntries(entries, "no-such-app-xyz")).toEqual([]);
  });
});

describe("integration install scope", () => {
  const base = { requesterBotId: "main", authType: "oauth" as const, targetBots: [] };

  it("any bot can install for itself, with approval for account access", () => {
    expect(
      resolveIntegrationInstallScope({ ...base, requesterIsPrimary: false, requested: "self" }),
    ).toEqual({
      allowed: true,
      scope: { kind: "self", botIds: [], botNames: [], requiresApproval: true },
    });
  });

  it("only the main bot can install for everybody or other bots", () => {
    for (const requested of ["all_bots", "bots"] as const) {
      const result = resolveIntegrationInstallScope({
        ...base,
        requesterIsPrimary: false,
        requested,
        targetBots: [{ id: "other", name: "Helper" }],
      });
      expect(result.allowed).toBe(false);
    }
    expect(
      resolveIntegrationInstallScope({ ...base, requesterIsPrimary: true, requested: "all_bots" }),
    ).toMatchObject({ allowed: true, scope: { kind: "all_bots", requiresApproval: true } });
  });

  it("main bot installs for named bots, keeping its own access, deduped", () => {
    const result = resolveIntegrationInstallScope({
      ...base,
      requesterIsPrimary: true,
      requested: "bots",
      targetBots: [
        { id: "other", name: "Helper" },
        { id: "other", name: "Helper" },
      ],
    });
    expect(result).toEqual({
      allowed: true,
      scope: {
        kind: "bots",
        botIds: ["other", "main"],
        botNames: ["Helper"],
        requiresApproval: true,
      },
    });
  });

  it("rejects a bots install naming nobody else; no-auth needs no approval", () => {
    expect(
      resolveIntegrationInstallScope({ ...base, requesterIsPrimary: true, requested: "bots" })
        .allowed,
    ).toBe(false);
    expect(
      resolveIntegrationInstallScope({
        ...base,
        authType: "none",
        requesterIsPrimary: true,
        requested: "all_bots",
      }),
    ).toMatchObject({ allowed: true, scope: { requiresApproval: false } });
  });
});
