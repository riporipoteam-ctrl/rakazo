import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerActionResult,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  SnapshotRef,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxRateLimitError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";

/**
 * Jolts Computer on a Hugging Face Docker Space (infra/huggingface/jolts-computer).
 *
 * One pooled free host: every bot gets its own Chromium process, browser profile
 * directory and workspace directory on that host - isolated by profile/workspace,
 * not by separate machines. The Space sleeps when idle, so idempotent calls retry
 * through the wake-up; its filesystem is not persistent storage, so the server's
 * stored home stays authoritative and syncs through export/import.
 *
 * Off until configured: the descriptor requires HF_COMPUTER_URL and
 * COMPUTER_SERVICE_SECRET, and every call carries the secret as a bearer token.
 */

export interface HuggingFaceComputerOptions {
  url: string;
  secret: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** How long idempotent calls wait out a sleeping Space. */
  wakeTimeoutMs?: number;
}

interface ProvisionReply {
  providerRef: string;
  fresh: boolean;
  running: boolean;
}

interface ObserveReply {
  imageBase64: string;
  mimeType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  url: string;
  title: string;
}

const WAKE_RETRY_STATUSES = new Set([502, 503, 504]);

export class HuggingFaceSandboxProvider implements SandboxProvider {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly wakeTimeoutMs: number;

  constructor(options: HuggingFaceComputerOptions) {
    if (!options.url) throw new Error("HF_COMPUTER_URL is not set");
    if (!options.secret) throw new Error("COMPUTER_SERVICE_SECRET is not set");
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.secret = options.secret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wakeTimeoutMs = options.wakeTimeoutMs ?? 180_000;
  }

  describe() {
    return {
      id: "huggingface",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: false,
        snapshots: true,
        takeover: true,
        // The Space filesystem can be wiped by a restart/rebuild; the server home
        // is the durable copy.
        persistentHome: false,
        multiScreen: true,
      },
    };
  }

  ownsReference(computer: Pick<ComputerRef, "kind" | "providerRef">): boolean {
    return computer.kind === "huggingface" && computer.providerRef.startsWith("hf-");
  }

  async provision(
    request: { botId: string; homePath: string; providerRef?: string },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const reply = await this.call<ProvisionReply>(
      request.botId,
      "POST",
      "/provision",
      {},
      context.signal,
      { idempotent: true },
    );
    return {
      id: request.botId,
      botId: request.botId,
      kind: "huggingface",
      providerRef: reply.providerRef,
      fresh: reply.fresh,
      started: !reply.running,
    };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    try {
      const status = await this.call<{ running: boolean }>(
        computer.botId,
        "GET",
        "/status",
        undefined,
        context.signal,
      );
      return status.running;
    } catch (error) {
      if (error instanceof Error && /not found/i.test(error.message)) return false;
      throw error;
    }
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.call(computer.botId, "POST", "/prepare", {}, context.signal, {
      idempotent: true,
    });
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const response = await this.raw(computer.botId, "POST", "/exec", context.signal, {
      body: JSON.stringify({
        argv: request.argv,
        cwd: request.cwd,
        env: request.env,
        unsetEnv: request.unsetEnv,
        timeoutMs: request.timeoutMs,
      }),
      headers: { "content-type": "application/json" },
    });
    if (!response.body) throw new SandboxUnresponsiveError("computer returned no output stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as ProcessEvent;
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) yield JSON.parse(buffer.trim()) as ProcessEvent;
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.call<PageBrowserResult>(
      computer.botId,
      "POST",
      "/browser",
      request,
      context.signal,
    );
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    const reply = await this.call<{ path: string }>(
      computer.botId,
      "POST",
      "/screen-token",
      { interactive: request.interactive === true },
      context.signal,
      { idempotent: true },
    );
    // The viewer token in the path is scoped to this bot, view-or-control, and
    // expires; the screen proxy seals the URL before any client sees it.
    const separator = reply.path.includes("?") ? "&" : "?";
    return {
      url: `${this.baseUrl}${reply.path}${separator}view_only=${request.interactive ? "false" : "true"}`,
      mimeType: "text/html",
      close: async () => undefined,
    };
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ): Promise<void> {
    await this.call(
      computer.botId,
      "POST",
      "/control",
      { interactive, controlToken },
      context.signal,
      { idempotent: true },
    );
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await this.call(
      computer.botId,
      "POST",
      "/input",
      { input, fromUser: lease.holder === "user" },
      context.signal,
    );
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const shot = await this.call<ObserveReply>(
      computer.botId,
      "POST",
      "/observe",
      {},
      context.signal,
      { idempotent: true },
    );
    return {
      frameId: `${Date.now()}`,
      capturedAt: new Date().toISOString(),
      mimeType: shot.mimeType,
      image: Uint8Array.from(Buffer.from(shot.imageBase64, "base64")),
      width: shot.width,
      height: shot.height,
      activeWindow: { id: "browser", title: shot.title || shot.url },
    };
  }

  async act(
    computer: ComputerRef,
    request: ComputerActionRequest,
    context: AdapterContext,
  ): Promise<ComputerActionResult> {
    const reply = await this.call<{ completed: number; observation?: ObserveReply }>(
      computer.botId,
      "POST",
      "/act",
      {
        actions: request.actions,
        observe: request.observe,
        settleMs: request.settleMs,
      },
      context.signal,
    );
    return {
      completed: reply.completed,
      ...(reply.observation && {
        observation: {
          frameId: `${Date.now()}`,
          capturedAt: new Date().toISOString(),
          mimeType: reply.observation.mimeType,
          image: Uint8Array.from(Buffer.from(reply.observation.imageBase64, "base64")),
          width: reply.observation.width,
          height: reply.observation.height,
          activeWindow: {
            id: "browser",
            title: reply.observation.title || reply.observation.url,
          },
        } satisfies ComputerObservation,
      }),
    };
  }

  async listFiles(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const reply = await this.call<{ entries: ComputerFileEntry[] }>(
      computer.botId,
      "GET",
      `/files?path=${encodeURIComponent(path)}`,
      undefined,
      context.signal,
      { idempotent: true },
    );
    return reply.entries;
  }

  async readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    const query = new URLSearchParams({ path });
    if (options?.maxBytes !== undefined) query.set("maxBytes", String(options.maxBytes));
    const response = await this.raw(
      computer.botId,
      "GET",
      `/file?${query}`,
      context.signal,
      {},
      { idempotent: true },
    );
    return new Uint8Array(await response.arrayBuffer());
  }

  async writeFile(
    computer: ComputerRef,
    file: PortableFile,
    context: AdapterContext,
  ): Promise<void> {
    const query = new URLSearchParams({ path: file.path });
    if (file.executable) query.set("executable", "1");
    await this.raw(computer.botId, "PUT", `/file?${query}`, context.signal, {
      body: file.content as BodyInit,
      headers: { "content-type": "application/octet-stream" },
    });
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    _limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile> {
    const response = await this.raw(computer.botId, "GET", "/export", context.signal, {}, {
      idempotent: true,
    });
    const text = await response.text();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const file = JSON.parse(line) as {
        path: string;
        contentBase64: string;
        executable?: boolean;
      };
      yield {
        path: file.path,
        content: Uint8Array.from(Buffer.from(file.contentBase64, "base64")),
        executable: file.executable === true,
      };
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    const lines: string[] = [];
    for await (const file of files) {
      lines.push(
        JSON.stringify({
          path: file.path,
          contentBase64: Buffer.from(file.content).toString("base64"),
          executable: file.executable === true,
        }),
      );
    }
    await this.raw(computer.botId, "POST", "/import", context.signal, {
      body: lines.join("\n"),
      headers: { "content-type": "application/x-ndjson" },
    });
  }

  async snapshot(computer: ComputerRef, context: AdapterContext): Promise<SnapshotRef> {
    return this.call<SnapshotRef>(computer.botId, "POST", "/snapshot", {}, context.signal);
  }

  async keepAlive(computer: ComputerRef): Promise<void> {
    await this.call(computer.botId, "POST", "/keepalive", {}, undefined, {
      idempotent: true,
    }).catch(() => undefined);
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    // Browser closes, profile/workspace stay on the host for the next wake.
    await this.call(computer.botId, "POST", "/stop", {}, context.signal, {
      idempotent: true,
    }).catch((error: unknown) => {
      if (error instanceof Error && /not found/i.test(error.message)) return;
      throw error;
    });
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.call(computer.botId, "POST", "/destroy", {}, context.signal, {
      idempotent: true,
    }).catch((error: unknown) => {
      if (error instanceof Error && /not found/i.test(error.message)) return;
      throw error;
    });
  }

  /** Health + secret check for Settings "verify connection". */
  async verifyConnection(signal: AbortSignal): Promise<void> {
    const health = await this.fetchImpl(`${this.baseUrl}/healthz`, { signal });
    if (!health.ok) {
      throw new Error(
        `computer service at ${this.baseUrl} answered ${health.status}; ` +
          "is the Space running (not sleeping or building)?",
      );
    }
    // Any authenticated route proves the secret; status for a probe bot 404s when
    // the secret is right and 401s when it is wrong.
    const probe = await this.fetchImpl(`${this.baseUrl}/v1/bots/__verify__/status`, {
      headers: { authorization: `Bearer ${this.secret}` },
      signal,
    });
    if (probe.status === 401) {
      throw new Error(
        "the computer service rejected COMPUTER_SERVICE_SECRET; " +
          "set the same secret on the Space and here",
      );
    }
    if (probe.status !== 404 && !probe.ok) {
      throw new Error(`computer service answered ${probe.status} to the secret check`);
    }
  }

  private async call<T>(
    botId: string,
    method: string,
    action: string,
    body: unknown,
    signal: AbortSignal | undefined,
    options: { idempotent?: boolean } = {},
  ): Promise<T> {
    const response = await this.raw(
      botId,
      method,
      action,
      signal,
      body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } },
      options,
    );
    return (await response.json()) as T;
  }

  private async raw(
    botId: string,
    method: string,
    action: string,
    signal: AbortSignal | undefined,
    init: { body?: BodyInit; headers?: Record<string, string> },
    options: { idempotent?: boolean } = {},
  ): Promise<Response> {
    const url = `${this.baseUrl}/v1/bots/${encodeURIComponent(botId)}${action}`;
    const deadline = Date.now() + (options.idempotent ? this.wakeTimeoutMs : 0);
    let delayMs = 2_000;
    for (;;) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          signal,
          body: init.body,
          headers: { authorization: `Bearer ${this.secret}`, ...init.headers },
        });
      } catch (error) {
        // A sleeping Space drops/refuses the first connections while it wakes.
        if (options.idempotent && Date.now() + delayMs < deadline && !signal?.aborted) {
          await sleep(delayMs, signal);
          delayMs = Math.min(delayMs * 2, 15_000);
          continue;
        }
        throw new SandboxUnresponsiveError(
          `could not reach the Hugging Face computer at ${this.baseUrl} ` +
            "(the Space may be sleeping, building, or stopped)",
          { cause: error },
        );
      }
      if (response.ok) return response;
      const detail = await response
        .json()
        .then((value: { error?: string }) => value.error)
        .catch(() => undefined);
      if (
        options.idempotent &&
        WAKE_RETRY_STATUSES.has(response.status) &&
        Date.now() + delayMs < deadline &&
        !signal?.aborted
      ) {
        await sleep(delayMs, signal);
        delayMs = Math.min(delayMs * 2, 15_000);
        continue;
      }
      if (response.status === 429) {
        throw new SandboxRateLimitError({
          cause: new Error(detail ?? "computer host capacity reached"),
        });
      }
      if (response.status === 401) {
        throw new Error(
          "the Hugging Face computer rejected COMPUTER_SERVICE_SECRET; " +
            "set the same secret on the Space and in the API environment",
        );
      }
      throw new Error(detail ?? `computer service answered ${response.status}`);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });
}
