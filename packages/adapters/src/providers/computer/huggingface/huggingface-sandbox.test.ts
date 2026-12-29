import type { ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { HuggingFaceSandboxProvider } from "./huggingface-sandbox.js";

const ctx = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const computer: ComputerRef = {
  id: "bot-1",
  botId: "bot-1",
  kind: "huggingface",
  providerRef: "hf-abc",
};

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function providerWith(handler: Handler, seen: Array<{ url: string; init: RequestInit }> = []) {
  return new HuggingFaceSandboxProvider({
    url: "https://example-jolts-computer.hf.space/",
    secret: "test-secret",
    wakeTimeoutMs: 50,
    fetchImpl: (async (url: string | URL, init: RequestInit = {}) => {
      seen.push({ url: String(url), init });
      return handler(String(url), init);
    }) as typeof fetch,
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("huggingface computers", () => {
  it("provisions with the bearer secret and reports the pooled-host reference", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const provider = providerWith(
      () => json({ providerRef: "hf-abc", fresh: true, running: false }),
      seen,
    );
    const ref = await provider.provision({ botId: "bot-1", homePath: "/unused" }, ctx);
    expect(ref).toMatchObject({ kind: "huggingface", providerRef: "hf-abc", fresh: true });
    expect(seen[0]?.url).toBe(
      "https://example-jolts-computer.hf.space/v1/bots/bot-1/provision",
    );
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe(
      "Bearer test-secret",
    );
    expect(provider.describe().id).toBe("huggingface");
    expect(provider.ownsReference(ref)).toBe(true);
  });

  it("maps a full browser pool to the rate-limit error and a wrong secret to a fix-it message", async () => {
    const full = providerWith(() => json({ error: "all browser slots in use" }, 429));
    await expect(full.observe(computer, ctx)).rejects.toBeInstanceOf(SandboxRateLimitError);

    const wrongSecret = providerWith(() => json({ error: "unauthorized" }, 401));
    await expect(wrongSecret.prepare(computer, ctx)).rejects.toThrow(
      /COMPUTER_SERVICE_SECRET/,
    );
  });

  it("streams shell output events and exports/imports workspace files", async () => {
    const provider = providerWith((url, init) => {
      if (url.endsWith("/exec")) {
        return new Response(
          '{"type":"stdout","data":"hi\\n"}\n{"type":"exit","code":0}\n',
          { headers: { "content-type": "application/x-ndjson" } },
        );
      }
      if (url.endsWith("/export")) {
        return new Response(
          `${JSON.stringify({
            path: "notes/a.txt",
            contentBase64: Buffer.from("hello").toString("base64"),
            executable: false,
          })}\n`,
        );
      }
      if (url.endsWith("/import")) {
        expect(String(init.body)).toContain("notes/a.txt");
        return json({ ok: true, imported: 1 });
      }
      throw new Error(`unexpected ${url}`);
    });

    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(computer, { argv: ["echo", "hi"] }, ctx)) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: "stdout", data: "hi\n" },
      { type: "exit", code: 0 },
    ]);

    const files = [];
    for await (const file of provider.exportWorkspace(computer, ctx)) files.push(file);
    expect(files).toHaveLength(1);
    expect(Buffer.from(files[0]!.content).toString()).toBe("hello");

    async function* replay() {
      yield* files;
    }
    await provider.importWorkspace(computer, replay(), ctx);
  });

  it("builds a view-only screen URL from the minted viewer token", async () => {
    const provider = providerWith(() => json({ path: "/viewer?token=abc.def" }));
    const session = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(session.url).toBe(
      "https://example-jolts-computer.hf.space/viewer?token=abc.def&view_only=true",
    );
    expect(session.mimeType).toBe("text/html");
  });

  it("verifies health plus secret, and refuses to construct unconfigured", async () => {
    const provider = providerWith((url) =>
      url.endsWith("/healthz") ? json({ ok: true }) : json({ error: "not found" }, 404),
    );
    await provider.verifyConnection(new AbortController().signal);

    const badSecret = providerWith((url) =>
      url.endsWith("/healthz") ? json({ ok: true }) : json({ error: "unauthorized" }, 401),
    );
    await expect(badSecret.verifyConnection(new AbortController().signal)).rejects.toThrow(
      /COMPUTER_SERVICE_SECRET/,
    );

    expect(() => new HuggingFaceSandboxProvider({ url: "", secret: "x" })).toThrow(
      /HF_COMPUTER_URL/,
    );
    expect(
      () => new HuggingFaceSandboxProvider({ url: "https://x.example", secret: "" }),
    ).toThrow(/COMPUTER_SERVICE_SECRET/);
  });
});
