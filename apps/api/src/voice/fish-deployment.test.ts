import { describe, expect, it } from "vitest";
import { fishDeploymentVoiceFromEnv } from "./fish-deployment.js";

describe("fishDeploymentVoiceFromEnv", () => {
  it("is off without a key", () => {
    expect(fishDeploymentVoiceFromEnv({})).toBeUndefined();
    expect(fishDeploymentVoiceFromEnv({ FISH_API_KEY: "  " })).toBeUndefined();
  });

  it("builds included Fish voice from the key alone", () => {
    const deployment = fishDeploymentVoiceFromEnv({ FISH_API_KEY: "fake-fish-key" });
    expect(deployment?.provider).toBe("fish-audio");
    expect(deployment?.voiceId).toBe("default");
    expect(deployment?.pricing.synthesize.model).toBe("s2.1-pro");
    expect(deployment?.pricing.transcribe.model).toBe("transcribe-1-pro");
    expect(deployment?.allowUnmeteredUsage).toBe(true);
  });

  it("honors the configured voice and models", () => {
    const deployment = fishDeploymentVoiceFromEnv({
      FISH_API_KEY: "fake-fish-key",
      FISH_VOICE_ID: "voice-123",
      FISH_TTS_MODEL: "s2.1-pro-free",
      FISH_ASR_MODEL: "transcribe-1",
    });
    expect(deployment?.voiceId).toBe("voice-123");
    expect(deployment?.pricing.synthesize.model).toBe("s2.1-pro-free");
    expect(deployment?.connection.ttsModel).toBe("s2.1-pro-free");
    expect(deployment?.pricing.transcribe.model).toBe("transcribe-1");
  });

  it("rejects a key too short to be one, without naming it", () => {
    expect(() => fishDeploymentVoiceFromEnv({ FISH_API_KEY: "short" })).toThrow(
      "FISH_API_KEY is too short",
    );
  });
});
