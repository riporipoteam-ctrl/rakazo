import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";

/**
 * Jolts Computer (Hugging Face): a free Docker Space running
 * infra/huggingface/jolts-computer. One pooled host; each bot gets its own
 * Chromium profile + workspace directory there. Off until HF_COMPUTER_URL and
 * COMPUTER_SERVICE_SECRET are set. See infra/huggingface/README.md to create
 * the Space (free CPU tier, no card).
 */
export const huggingfaceComputer: ComputerProviderDefinition = {
  capabilities: {
    terminal: false,
    inPlaceUpdate: false,
    forceRestart: true,
    nativeShell: false,
    runsOnUserMachine: false,
    screen: DEFAULT_COMPUTER_SCREEN,
    serverHomeMount: "never",
    // The Space filesystem is not persistent storage, so the server's stored
    // home is authoritative and the host copy is a working cache.
    serverOwnsStoredTeamHome: true,
    storedHomeIsBackup: false,
    refNamesLatestDisk: false,
    remoteDiskMount: "none",
    maxFileBytes: 25 * 1024 * 1024,
  },
  env: {
    huggingfaceComputerUrl: { name: "HF_COMPUTER_URL", required: true },
    huggingfaceComputerSecret: { name: "COMPUTER_SERVICE_SECRET", required: true },
  },
  settings: {
    displayName: "Jolts Computer (Hugging Face)",
    fields: [
      { key: "url", option: "huggingfaceComputerUrl", label: "Space URL", kind: "url" },
      {
        key: "secret",
        option: "huggingfaceComputerSecret",
        label: "Service secret",
        kind: "secret",
        destination: "url",
      },
    ],
    async verifyConnection(values, signal) {
      const { HuggingFaceSandboxProvider } = await import("./huggingface-sandbox.js");
      const provider = new HuggingFaceSandboxProvider({
        url: values.url!,
        secret: values.secret!,
      });
      await provider.verifyConnection(signal);
    },
  },
  async create(opts) {
    const { HuggingFaceSandboxProvider } = await import("./huggingface-sandbox.js");
    return new HuggingFaceSandboxProvider({
      url: opts.huggingfaceComputerUrl!,
      secret: opts.huggingfaceComputerSecret!,
    });
  },
};
