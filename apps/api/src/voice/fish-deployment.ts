import type { DeploymentVoice } from "./deployment-config.js";
import { deploymentVoiceFromEnv } from "./deployment-config.js";

/**
 * The included voice a deployment gets from `FISH_API_KEY` alone, without hand-writing the
 * `DEPLOYMENT_VOICE` pricing JSON. `FISH_VOICE_ID` picks the default voice; unset speaks with
 * Fish Audio's own default voice. `FISH_TTS_MODEL` overrides the speech model, as it does for
 * a member's own Fish connection. An explicit `DEPLOYMENT_VOICE` always wins over this.
 *
 * The operator's Fish account pays; members are bounded by the free voice message limits
 * instead of credits, so the recorded price is a nominal reservation that only keeps the
 * cost ledger's shape. Set a spend limit on the Fish account itself as well.
 */
export function fishDeploymentVoiceFromEnv(source: {
  FISH_API_KEY?: string;
  FISH_VOICE_ID?: string;
  FISH_TTS_MODEL?: string;
  FISH_ASR_MODEL?: string;
}): DeploymentVoice | undefined {
  const apiKey = source.FISH_API_KEY?.trim();
  if (!apiKey) return undefined;
  if (apiKey.length < 8) throw new Error("FISH_API_KEY is too short to be a Fish Audio API key");
  const nominal = {
    unit: "characters",
    microsPerUnit: 0,
    maxRequestMicros: 1,
    source: "https://fish.audio",
    version: "fish-env-v1",
  };
  return deploymentVoiceFromEnv(
    JSON.stringify({
      provider: "fish-audio",
      allowUnmeteredUsage: true,
      connection: { plaintext: apiKey },
      // The Fish adapter omits the reference for this id, so Fish picks its default voice.
      voiceId: source.FISH_VOICE_ID?.trim() || "default",
      pricing: {
        synthesize: { ...nominal, model: source.FISH_TTS_MODEL?.trim() || "s2.1-pro" },
        transcribe: {
          ...nominal,
          unit: "seconds",
          model: source.FISH_ASR_MODEL?.trim() || "transcribe-1-pro",
        },
      },
    }),
  );
}
