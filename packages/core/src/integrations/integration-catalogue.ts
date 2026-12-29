import type { McpSourcePreset } from "@rakazo/contracts";

/**
 * The integrations catalogue as product data: every connectable entry a client can show, how it
 * signs in, and what access it asks for. Entries are derived from the MCP source presets the
 * server actually offers (so a row never promises a route the server cannot run), plus the
 * custom-source routes and the managed catalog providers a server may or may not have configured.
 */

export type IntegrationAuthType = "oauth" | "device_flow" | "api_key" | "none";

export const INTEGRATION_AUTH_LABELS: Record<IntegrationAuthType, string> = {
  oauth: "OAuth sign-in",
  device_flow: "Device sign-in",
  api_key: "API key",
  none: "No sign-in",
};

export type IntegrationCatalogueEntry = {
  id: string;
  name: string;
  description: string;
  /** First letter, for tiles without a logo. */
  initial: string;
  logo?: string;
  site?: string;
  authType: IntegrationAuthType;
  authLabel: string;
  /** Plain-language access summary. Exact scopes are always shown by the provider at sign-in. */
  scopesSummary: string;
  connectKind: "mcp_preset" | "custom_mcp" | "openapi" | "graphql";
  featured: boolean;
};

/** Providers whose sign-in needs an OAuth client the person (or the server admin) registers. */
const OWN_OAUTH_CLIENT_NOTES: Record<string, string> = {
  gmail:
    "Needs a Google OAuth client (yours, or one the server admin set as default); the setup form shows the redirect URI to register.",
  "google-calendar":
    "Needs a Google OAuth client (yours, or one the server admin set as default); the setup form shows the redirect URI to register.",
  "google-drive":
    "Needs a Google OAuth client (yours, or one the server admin set as default); the setup form shows the redirect URI to register.",
  slack:
    "Needs a Slack app OAuth client for your workspace; the setup form shows the redirect URI to register.",
  hubspot:
    "Needs a HubSpot MCP connector client; the setup form shows the redirect URI to register.",
  asana:
    "Needs an Asana MCP app client for your workspace; the setup form shows the redirect URI to register.",
};

export function presetAuthType(
  preset: Pick<McpSourcePreset, "kind" | "signIn" | "noAuth" | "deviceFlow">,
): IntegrationAuthType {
  if (preset.deviceFlow) return "device_flow";
  if (preset.noAuth) return "none";
  if (preset.kind === "api") return "api_key";
  return preset.signIn ? "oauth" : "api_key";
}

export function presetScopesSummary(preset: McpSourcePreset): string {
  if (preset.deviceFlow?.scope)
    return `Sign-in asks for: ${preset.deviceFlow.scope.split(/\s+/).join(", ")}.`;
  const ownClient = OWN_OAUTH_CLIENT_NOTES[preset.id];
  if (ownClient) return ownClient;
  switch (presetAuthType(preset)) {
    case "oauth":
      return "The provider shows the exact scopes at sign-in, before you approve.";
    case "api_key":
      return "Uses a key or token you create; its access is whatever that key allows.";
    case "none":
      return "Public service; no account access is granted.";
    case "device_flow":
      return "The provider shows the exact scopes at sign-in, before you approve.";
  }
}

export function presetCatalogueEntry(preset: McpSourcePreset): IntegrationCatalogueEntry {
  const authType = presetAuthType(preset);
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description ?? "",
    initial: Array.from(preset.name)[0]?.toUpperCase() ?? "?",
    ...(preset.logo ? { logo: preset.logo } : {}),
    ...(preset.site ? { site: preset.site } : {}),
    authType,
    authLabel: INTEGRATION_AUTH_LABELS[authType],
    scopesSummary: presetScopesSummary(preset),
    connectKind: "mcp_preset",
    featured: Boolean(preset.featured),
  };
}

/** Routes that work on any server, with no operator configuration. */
export const CUSTOM_INTEGRATION_ENTRIES: readonly IntegrationCatalogueEntry[] = [
  {
    id: "custom-mcp",
    name: "Custom MCP server",
    description: "Any remote MCP server at an HTTPS address",
    initial: "M",
    authType: "oauth",
    authLabel: "OAuth, API key, or none",
    scopesSummary: "You choose how it signs in; the server shows its scopes at sign-in.",
    connectKind: "custom_mcp",
    featured: false,
  },
  {
    id: "openapi",
    name: "OpenAPI",
    description: "Point at an API description and bots can call it",
    initial: "O",
    authType: "api_key",
    authLabel: INTEGRATION_AUTH_LABELS.api_key,
    scopesSummary: "Uses a key or token you create; its access is whatever that key allows.",
    connectKind: "openapi",
    featured: false,
  },
  {
    id: "graphql",
    name: "GraphQL",
    description: "Point at a GraphQL endpoint and bots can query it",
    initial: "G",
    authType: "api_key",
    authLabel: INTEGRATION_AUTH_LABELS.api_key,
    scopesSummary: "Uses a key or token you create; its access is whatever that key allows.",
    connectKind: "graphql",
    featured: false,
  },
];

export type ManagedCatalogueProvider = {
  id: "composio" | "pipedream" | "digitalocean";
  name: string;
  description: string;
  /** Server environment variables an operator sets (on API and worker) to enable this provider. */
  envVars: readonly string[];
};

/**
 * Managed app catalogs are off until the operator configures one. Clients show these as
 * "not available on this server" with the exact env names instead of a dead Connect button.
 * Per-user accounts are still authorized by each person; no one's tokens are embedded.
 */
export const MANAGED_CATALOGUE_PROVIDERS: readonly ManagedCatalogueProvider[] = [
  {
    id: "composio",
    name: "Composio managed catalog",
    description:
      "Hundreds of apps (Gmail, Drive, Calendar, Slack, Notion, GitHub, X, and more) with one-click per-user OAuth",
    envVars: ["COMPOSIO_API_KEY"],
  },
  {
    id: "pipedream",
    name: "Pipedream managed catalog",
    description: "Managed app connections with per-user OAuth",
    envVars: [
      "PIPEDREAM_CLIENT_ID",
      "PIPEDREAM_CLIENT_SECRET",
      "PIPEDREAM_PROJECT_ID",
      "PIPEDREAM_ENVIRONMENT",
    ],
  },
  {
    id: "digitalocean",
    name: "DigitalOcean Action Gateway",
    description:
      "Managed app connections; apps needing your own OAuth app appear once registered there",
    envVars: ["DIGITALOCEAN_TOKEN", "DIGITALOCEAN_ACTION_GATEWAY_TOKEN"],
  },
];

export type IntegrationCatalogue = {
  entries: IntegrationCatalogueEntry[];
  customEntries: readonly IntegrationCatalogueEntry[];
  /** Managed providers with whether a managed catalog answered on this server. */
  managedProviders: Array<ManagedCatalogueProvider & { available: boolean }>;
};

export function buildIntegrationCatalogue({
  presets,
  managedCatalogAvailable,
}: {
  presets: readonly McpSourcePreset[];
  /** True when the server's managed catalog returned apps; false shows the not-configured state. */
  managedCatalogAvailable: boolean;
}): IntegrationCatalogue {
  return {
    entries: presets.map(presetCatalogueEntry),
    customEntries: CUSTOM_INTEGRATION_ENTRIES,
    managedProviders: MANAGED_CATALOGUE_PROVIDERS.map((provider) => ({
      ...provider,
      available: managedCatalogAvailable,
    })),
  };
}

export function filterCatalogueEntries(
  entries: readonly IntegrationCatalogueEntry[],
  query: string,
): IntegrationCatalogueEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) =>
    `${entry.name} ${entry.description} ${entry.authLabel}`.toLowerCase().includes(needle),
  );
}

/**
 * Who an integration install is for. The requesting bot always keeps access so it can verify the
 * connection; granting other bots (or every bot) is reserved for the user's main (primary) bot,
 * and every new account grant still needs the user's approval card before it takes effect.
 */
export type IntegrationInstallScopeKind = "self" | "bots" | "all_bots";

export type IntegrationInstallScope = {
  kind: IntegrationInstallScopeKind;
  /** Resolved bot ids for `bots` (requesting bot included); empty for `self`/`all_bots`. */
  botIds: string[];
  botNames: string[];
  requiresApproval: boolean;
};

export type IntegrationInstallScopeResult =
  | { allowed: true; scope: IntegrationInstallScope }
  | { allowed: false; reason: string };

export function resolveIntegrationInstallScope({
  requesterBotId,
  requesterIsPrimary,
  requested,
  targetBots,
  authType,
}: {
  requesterBotId: string;
  requesterIsPrimary: boolean;
  requested: IntegrationInstallScopeKind;
  /** Bots the request named, already resolved inside the user's space. */
  targetBots: readonly { id: string; name: string }[];
  authType: IntegrationAuthType;
}): IntegrationInstallScopeResult {
  const requiresApproval = authType !== "none";
  if (requested === "self")
    return { allowed: true, scope: { kind: "self", botIds: [], botNames: [], requiresApproval } };
  if (!requesterIsPrimary)
    return {
      allowed: false,
      reason:
        "Only the main bot can install an integration for other bots or for everybody. Install it for yourself, or ask the main bot or the user to share it.",
    };
  if (requested === "all_bots")
    return {
      allowed: true,
      scope: { kind: "all_bots", botIds: [], botNames: [], requiresApproval },
    };
  const byId = new Map(targetBots.map((bot) => [bot.id, bot]));
  if (!byId.has(requesterBotId)) byId.set(requesterBotId, { id: requesterBotId, name: "" });
  const bots = [...byId.values()];
  if (bots.length <= 1)
    return {
      allowed: false,
      reason:
        "Name at least one other bot to install this integration for, or install it for yourself.",
    };
  return {
    allowed: true,
    scope: {
      kind: "bots",
      botIds: bots.map((bot) => bot.id),
      botNames: bots.map((bot) => bot.name).filter(Boolean),
      requiresApproval,
    },
  };
}

export function installScopeLabel(scope: {
  kind: IntegrationInstallScopeKind;
  botNames?: readonly string[];
}): string {
  if (scope.kind === "all_bots") return "For all your bots";
  if (scope.kind === "bots")
    return scope.botNames?.length ? `For ${scope.botNames.join(", ")}` : "For selected bots";
  return "For this bot";
}
