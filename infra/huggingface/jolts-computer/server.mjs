// Jolts Computer service: one pooled host (a free Hugging Face Docker Space) that gives
// every bot its own isolated browser profile + workspace directory and a small shell.
// Bots are isolated by profile/workspace/process, NOT by separate physical machines:
// they share one container, one uid and one CPU/RAM budget. See README.md for the
// honest limits before relying on this.
//
// Zero npm dependencies: Node >= 22 built-ins only (fetch/WebSocket are not needed
// server-side; CDP is spoken over a hand-rolled WebSocket client below). Chromium is
// launched per active bot and driven over the DevTools protocol.
//
// Auth: every /v1 route needs `Authorization: Bearer $COMPUTER_SERVICE_SECRET`.
// The service refuses to start without a secret unless ALLOW_INSECURE_LOCAL=1 (local
// development only). The live-view viewer uses short-lived HMAC tokens minted by an
// authenticated call, scoped to one bot and to view or control.

import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const PORT = Number(process.env.PORT || 7860);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.COMPUTER_DATA_DIR || path.join(process.cwd(), "data");
const SECRET = process.env.COMPUTER_SERVICE_SECRET || "";
const CHROMIUM_BIN =
  process.env.CHROMIUM_BIN || "chromium";
const SCREEN = { width: 1280, height: 800 };

// Caps. A free HF Space is small (shared vCPU, ~16 GB RAM at best, sleeps when idle),
// so the defaults keep a handful of browsers alive and reject the rest honestly
// instead of OOM-killing every bot at once.
const MAX_ACTIVE_BROWSERS = intEnv("COMPUTER_MAX_ACTIVE_BROWSERS", 3);
const MAX_BOTS = intEnv("COMPUTER_MAX_BOTS", 64);
const IDLE_BROWSER_MS = intEnv("COMPUTER_IDLE_BROWSER_MS", 10 * 60_000);
const EXEC_TIMEOUT_CAP_MS = intEnv("COMPUTER_EXEC_TIMEOUT_CAP_MS", 120_000);
const EXEC_OUTPUT_CAP_BYTES = intEnv("COMPUTER_EXEC_OUTPUT_CAP_BYTES", 4 * 1024 * 1024);
const MAX_FILE_BYTES = intEnv("COMPUTER_MAX_FILE_BYTES", 25 * 1024 * 1024);
const MAX_WORKSPACE_BYTES = intEnv("COMPUTER_MAX_WORKSPACE_BYTES", 512 * 1024 * 1024);
const MAX_EXPORT_FILES = intEnv("COMPUTER_MAX_EXPORT_FILES", 5000);
const BODY_CAP_BYTES = intEnv("COMPUTER_BODY_CAP_BYTES", 32 * 1024 * 1024);
const VIEWER_TOKEN_TTL_MS = intEnv("COMPUTER_VIEWER_TOKEN_TTL_MS", 60 * 60_000);
const NAVIGATE_TIMEOUT_MS = intEnv("COMPUTER_NAVIGATE_TIMEOUT_MS", 45_000);

function intEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

if (!SECRET && process.env.ALLOW_INSECURE_LOCAL !== "1") {
  console.error(
    "COMPUTER_SERVICE_SECRET is not set. Refusing to start an unauthenticated computer " +
      "service. Set it as a Space secret (and the same value in the Jolts API env), or " +
      "set ALLOW_INSECURE_LOCAL=1 for local development only.",
  );
  process.exit(1);
}
if (SECRET && SECRET.length < 24) {
  console.error("COMPUTER_SERVICE_SECRET must be at least 24 characters. Refusing to start.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Per-bot state
// ---------------------------------------------------------------------------

/** botId -> { botId, dir, workspace, profile, browser, control, lastUsedAt, queue } */
const bots = new Map();

function botKey(botId) {
  return createHash("sha256").update(String(botId)).digest("hex").slice(0, 32);
}

function botPaths(botId) {
  const dir = path.join(DATA_DIR, "bots", botKey(botId));
  return {
    dir,
    workspace: path.join(dir, "workspace"),
    profile: path.join(dir, "profile"),
    snapshots: path.join(dir, "snapshots"),
    meta: path.join(dir, "meta.json"),
  };
}

async function loadBot(botId, { create = false } = {}) {
  const existing = bots.get(botId);
  if (existing) return existing;
  const paths = botPaths(botId);
  let meta = null;
  try {
    meta = JSON.parse(await fs.readFile(paths.meta, "utf8"));
  } catch {
    meta = null;
  }
  if (!meta && !create) return null;
  if (!meta) {
    if ((await countBotDirs()) >= MAX_BOTS) {
      throw httpError(429, `computer capacity reached (${MAX_BOTS} bots on this host)`);
    }
    await fs.mkdir(paths.workspace, { recursive: true });
    await fs.mkdir(paths.profile, { recursive: true });
    await fs.mkdir(paths.snapshots, { recursive: true });
    meta = { botId, createdAt: new Date().toISOString() };
    await fs.writeFile(paths.meta, JSON.stringify(meta), { mode: 0o600 });
    meta.fresh = true;
  } else {
    await fs.mkdir(paths.workspace, { recursive: true });
    await fs.mkdir(paths.profile, { recursive: true });
    await fs.mkdir(paths.snapshots, { recursive: true });
  }
  const bot = {
    botId,
    ...paths,
    meta,
    browser: null, // { proc, cdp, sessionId, targetId }
    browserStarting: null,
    control: { holder: "bot", token: null },
    lastUsedAt: Date.now(),
    queue: Promise.resolve(),
  };
  bots.set(botId, bot);
  return bot;
}

async function countBotDirs() {
  try {
    return (await fs.readdir(path.join(DATA_DIR, "bots"))).length;
  } catch {
    return 0;
  }
}

/** Serialize one bot's browser/control operations; different bots run in parallel. */
function enqueue(bot, work) {
  const run = bot.queue.then(work, work);
  bot.queue = run.catch(() => undefined);
  return run;
}

function touch(bot) {
  bot.lastUsedAt = Date.now();
}

// Idle reaping: close browsers nobody is using; profiles/workspaces stay on disk.
setInterval(() => {
  const now = Date.now();
  for (const bot of bots.values()) {
    if (bot.browser && now - bot.lastUsedAt > IDLE_BROWSER_MS) {
      void closeBrowser(bot).catch(() => undefined);
    }
  }
}, 30_000).unref();

// ---------------------------------------------------------------------------
// Minimal WebSocket client (for CDP) and server framing (for the viewer)
// ---------------------------------------------------------------------------

function wsAcceptKey(key) {
  return createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
}

function encodeWsFrame(payload, { opcode = 0x1, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const maskKey = mask ? Buffer.from([0x12, 0x34, 0x56, 0x78]) : null;
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode;
  if (mask) {
    header[1] |= 0x80;
    const masked = Buffer.from(data);
    for (let i = 0; i < masked.length; i++) masked[i] ^= maskKey[i % 4];
    return Buffer.concat([header, maskKey, masked]);
  }
  return Buffer.concat([header, data]);
}

/** Incremental frame parser. Calls onMessage(text) and onClose(). Handles ping->pong via send. */
function wsFrameParser(send, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        length = Number(buffer.readBigUInt64BE(offset));
        offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + length) return;
      let payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = buffer.subarray(offset + length);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      if (opcode === 0x8) {
        onClose();
        return;
      }
      if (opcode === 0x9) {
        send(encodeWsFrame(payload, { opcode: 0xa }));
        continue;
      }
      if (opcode === 0xa) continue;
      fragments.push(payload);
      if (fin) {
        const message = Buffer.concat(fragments).toString("utf8");
        fragments = [];
        onMessage(message);
      }
    }
  };
}

/** Connect a WebSocket client to ws://127.0.0.1:<port><path> (CDP is loopback only). */
function wsConnect(port, wsPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const key = Buffer.from(randomUUID()).toString("base64");
    let handshake = Buffer.alloc(0);
    let upgraded = false;
    const listeners = { message: [], close: [] };
    const client = {
      send(text) {
        socket.write(encodeWsFrame(text, { mask: true }));
      },
      on(event, fn) {
        listeners[event].push(fn);
      },
      close() {
        try {
          socket.write(encodeWsFrame("", { opcode: 0x8, mask: true }));
        } catch {}
        socket.destroy();
      },
    };
    const parse = wsFrameParser(
      (frame) => socket.write(frame),
      (message) => listeners.message.forEach((fn) => fn(message)),
      () => listeners.close.forEach((fn) => fn()),
    );
    socket.once("error", (error) => {
      if (!upgraded) reject(error);
      listeners.close.forEach((fn) => fn());
    });
    socket.once("close", () => listeners.close.forEach((fn) => fn()));
    socket.on("data", (chunk) => {
      if (upgraded) return parse(chunk);
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = handshake.subarray(0, end).toString("utf8");
      if (!head.includes(" 101")) {
        reject(new Error(`CDP websocket handshake failed: ${head.split("\r\n")[0]}`));
        socket.destroy();
        return;
      }
      upgraded = true;
      resolve(client);
      const rest = handshake.subarray(end + 4);
      if (rest.length) parse(rest);
    });
    socket.on("connect", () => {
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
  });
}

// ---------------------------------------------------------------------------
// CDP session per bot browser
// ---------------------------------------------------------------------------

class Cdp {
  constructor(client) {
    this.client = client;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    client.on("message", (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "CDP error"));
        else pending.resolve(message.result);
      } else if (message.method) {
        for (const fn of this.eventListeners.get(message.method) ?? []) {
          fn(message.params ?? {}, message.sessionId);
        }
      }
    });
    client.on("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("browser closed"));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.client.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  on(method, fn) {
    const list = this.eventListeners.get(method) ?? [];
    list.push(fn);
    this.eventListeners.set(method, list);
  }
}

async function startBrowser(bot) {
  if (bot.browser) return bot.browser;
  if (bot.browserStarting) return bot.browserStarting;
  const active = [...bots.values()].filter((other) => other.browser).length;
  if (active >= MAX_ACTIVE_BROWSERS) {
    throw httpError(
      429,
      `all ${MAX_ACTIVE_BROWSERS} browser slots on this computer host are in use; ` +
        "another bot must go idle or stop first",
    );
  }
  bot.browserStarting = (async () => {
    // A stale DevToolsActivePort from a previous run would point at a dead port.
    await fs.rm(path.join(bot.profile, "DevToolsActivePort"), { force: true });
    await fs.rm(path.join(bot.profile, "SingletonLock"), { force: true });
    await fs.rm(path.join(bot.profile, "SingletonSocket"), { force: true });
    await fs.rm(path.join(bot.profile, "SingletonCookie"), { force: true });
    const args = [
      "--headless=new",
      "--no-sandbox", // container has no user-namespace sandbox; see README isolation notes
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      `--window-size=${SCREEN.width},${SCREEN.height}`,
      `--user-data-dir=${bot.profile}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "about:blank",
    ];
    const proc = spawn(CHROMIUM_BIN, args, {
      cwd: bot.workspace,
      env: scrubbedEnv(bot),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    const exited = new Promise((_, reject) => {
      proc.once("error", (error) =>
        reject(new Error(`could not launch ${CHROMIUM_BIN}: ${error.message}`)),
      );
      proc.once("exit", (code) =>
        reject(new Error(`chromium exited (${code})${stderr ? `: ${stderr.trim()}` : ""}`)),
      );
    });
    try {
      const { port, wsPath } = await Promise.race([waitForDevToolsPort(bot.profile), exited]);
      const client = await wsConnect(port, wsPath);
      const cdp = new Cdp(client);
      const { targetInfos } = await cdp.send("Target.getTargets");
      let target = targetInfos.find((info) => info.type === "page");
      if (!target) {
        const created = await cdp.send("Target.createTarget", { url: "about:blank" });
        target = { targetId: created.targetId };
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      const browser = { proc, cdp, sessionId, targetId: target.targetId, downloads: [] };
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: SCREEN.width, height: SCREEN.height, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      await cdp
        .send(
          "Browser.setDownloadBehavior",
          { behavior: "allow", downloadPath: bot.workspace, eventsEnabled: true },
          undefined,
        )
        .catch(() => undefined);
      cdp.on("Browser.downloadWillBegin", (params) => {
        browser.downloads.push({
          guid: params.guid,
          url: params.url,
          suggestedFilename: params.suggestedFilename,
        });
      });
      // Dialogs would block every later CDP call; accept them and note it for snapshots.
      cdp.on("Page.javascriptDialogOpening", (params, dialogSession) => {
        browser.lastDialog = params.message || params.type;
        void cdp
          .send("Page.handleJavaScriptDialog", { accept: true }, dialogSession ?? sessionId)
          .catch(() => undefined);
      });
      proc.once("exit", () => {
        if (bot.browser === browser) bot.browser = null;
      });
      bot.browser = browser;
      touch(bot);
      return browser;
    } catch (error) {
      proc.kill("SIGKILL");
      throw error;
    } finally {
      bot.browserStarting = null;
    }
  })();
  return bot.browserStarting;
}

async function waitForDevToolsPort(profileDir) {
  const file = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const [portLine, wsPath] = (await fs.readFile(file, "utf8")).trim().split("\n");
      const port = Number(portLine);
      if (port > 0 && wsPath) return { port, wsPath: wsPath.trim() };
    } catch {}
    await sleep(150);
  }
  throw new Error("chromium did not open its DevTools port within 30s");
}

async function closeBrowser(bot) {
  const browser = bot.browser;
  bot.browser = null;
  if (!browser) return;
  try {
    await browser.cdp.send("Browser.close", {}, undefined, 3_000);
  } catch {}
  browser.cdp.client.close();
  const proc = browser.proc;
  if (proc.exitCode === null) {
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 3_000).unref();
  }
}

function scrubbedEnv(bot, extra = {}, unset = []) {
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: bot.workspace,
    LANG: process.env.LANG || "C.UTF-8",
    TERM: "xterm-256color",
    ...extra,
  };
  // The service secret (and anything else in the service env) never reaches bot code.
  delete env.COMPUTER_SERVICE_SECRET;
  for (const name of unset) delete env[name];
  return env;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function evaluate(bot, expression, { awaitPromise = true } = {}) {
  const browser = await startBrowser(bot);
  const result = await browser.cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise, returnByValue: true },
    browser.sessionId,
    NAVIGATE_TIMEOUT_MS,
  );
  if (result.exceptionDetails) {
    const detail =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text ||
      "page evaluation failed";
    throw new Error(detail.split("\n")[0]);
  }
  return result.result?.value;
}

// ---------------------------------------------------------------------------
// Browser actions
// ---------------------------------------------------------------------------

/** Bots browse the public web. Loopback/private/metadata destinations are refused. */
function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw httpError(400, `not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw httpError(400, `only http(s) pages can be opened, not ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateIp(host)
  ) {
    throw httpError(403, `refusing to open a non-public address: ${host}`);
  }
  return url.toString();
}

function isPrivateIp(host) {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (host.includes(":")) {
    return (
      host === "::1" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:")
    );
  }
  // Decimal/octal/hex IP spellings Chromium would still resolve as an address.
  return /^(0x[0-9a-f]+|\d+)$/i.test(host);
}

async function navigate(bot, rawUrl) {
  const url = assertPublicUrl(rawUrl);
  const browser = await startBrowser(bot);
  const loaded = waitForLoad(bot, NAVIGATE_TIMEOUT_MS);
  const result = await browser.cdp.send("Page.navigate", { url }, browser.sessionId);
  if (result.errorText) throw new Error(`navigation failed: ${result.errorText}`);
  await loaded;
  await sleep(350); // let first paint / redirects settle before a snapshot reads the page
  return snapshotPage(bot);
}

function waitForLoad(bot, timeoutMs) {
  return new Promise((resolve) => {
    const browser = bot.browser;
    if (!browser) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    browser.cdp.on("Page.loadEventFired", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Runs in the page: tag interactive elements with stable refs and describe the page.
// Kept as a string so the service stays dependency-free; refs survive until the next
// snapshot or navigation because they live on the elements themselves.
const SNAPSHOT_SCRIPT = `(() => {
  const MAX = 200;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const nameOf = (el) => (
    el.getAttribute("aria-label") ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("placeholder") ||
    el.getAttribute("title") ||
    el.getAttribute("alt") ||
    (el.innerText || el.value || el.name || el.id || "")
  ).replace(/\\s+/g, " ").trim().slice(0, 120);
  const roleOf = (el) => {
    const role = el.getAttribute("role");
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      if (["button", "submit", "reset"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      return "textbox";
    }
    return tag;
  };
  const selector = "a[href], button, input, select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [contenteditable=true]";
  const elements = [];
  let seq = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= MAX) break;
    if (!visible(el) || el.disabled) continue;
    const ref = "e" + (++seq);
    el.setAttribute("data-jolts-ref", ref);
    const entry = { ref, role: roleOf(el), name: nameOf(el), tag: el.tagName.toLowerCase() };
    if (el.tagName === "INPUT" && el.type !== "password" && el.value) entry.value = String(el.value).slice(0, 200);
    if (el.tagName === "TEXTAREA" && el.value) entry.value = String(el.value).slice(0, 200);
    if (el.tagName === "SELECT") {
      entry.options = [...el.options].slice(0, 50).map((o) => ({ label: o.label, value: o.value, selected: o.selected, disabled: o.disabled }));
      entry.optionsTotal = el.options.length;
    }
    elements.push(entry);
  }
  const text = (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 12000);
  const lines = elements.map((e) => "- " + e.role + " \\"" + e.name + "\\" [ref=" + e.ref + "]" + (e.value ? " value=\\"" + e.value + "\\"" : ""));
  return {
    url: location.href,
    title: document.title,
    loading: document.readyState !== "complete",
    tree: (text ? text + "\\n\\n" : "") + "Interactive elements:\\n" + (lines.join("\\n") || "(none)"),
    elements,
  };
})()`;

async function snapshotPage(bot) {
  const browser = await startBrowser(bot);
  const snap = await evaluate(bot, SNAPSHOT_SCRIPT);
  return {
    ok: true,
    url: snap?.url ?? "about:blank",
    title: snap?.title ?? "",
    tree: snap?.tree ?? "",
    elements: snap?.elements ?? [],
    loading: snap?.loading === true,
    ...(browser.lastDialog ? { dialog: browser.lastDialog } : {}),
  };
}

async function elementCenter(bot, ref) {
  const point = await evaluate(
    bot,
    `(() => {
      const el = document.querySelector('[data-jolts-ref=${JSON.stringify(String(ref))}]');
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName, type: el.type || "", origin: location.origin };
    })()`,
  );
  if (!point) throw new Error(`element ${ref} is no longer on the page; take a new snapshot`);
  return point;
}

async function dispatchMouse(bot, type, x, y, button = "left") {
  const browser = await startBrowser(bot);
  await browser.cdp.send(
    "Input.dispatchMouseEvent",
    {
      type,
      x: Math.round(x),
      y: Math.round(y),
      ...(type !== "mouseMoved" && { button, clickCount: 1 }),
    },
    browser.sessionId,
  );
}

async function clickAt(bot, x, y, button = "left") {
  await dispatchMouse(bot, "mouseMoved", x, y, button);
  await dispatchMouse(bot, "mousePressed", x, y, button);
  await dispatchMouse(bot, "mouseReleased", x, y, button);
}

const KEY_DEFINITIONS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
};

async function pressKey(bot, key, modifiers = []) {
  const browser = await startBrowser(bot);
  const modifierBits = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
  const bits = modifiers.reduce((sum, name) => sum | (modifierBits[String(name).toLowerCase()] ?? 0), 0);
  const definition = KEY_DEFINITIONS[key] ?? {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
    ...(key.length === 1 && bits === 0 ? { text: key } : {}),
  };
  for (const type of ["keyDown", "keyUp"]) {
    await browser.cdp.send(
      "Input.dispatchKeyEvent",
      { type, modifiers: bits, ...definition },
      browser.sessionId,
    );
  }
}

async function typeText(bot, text) {
  const browser = await startBrowser(bot);
  await browser.cdp.send("Input.insertText", { text: String(text) }, browser.sessionId);
}

/** One PageBrowserCommand from the provider. Returns a PageBrowserResult-shaped object. */
async function pageBrowser(bot, command) {
  assertBotControl(bot);
  touch(bot);
  switch (command.command) {
    case "navigate":
      return navigate(bot, command.url);
    case "snapshot":
      await startBrowser(bot);
      return snapshotPage(bot);
    case "act": {
      await startBrowser(bot);
      let completed = 0;
      for (const step of command.actions ?? []) {
        await browserActStep(bot, step);
        completed++;
        await sleep(250);
      }
      const snap = await snapshotPage(bot);
      return { ...snap, completed };
    }
    case "run":
      // Rakazo's run command is a Python Playwright script against a desktop Chrome.
      // This host has no Playwright; say so instead of faking a result.
      return {
        ok: false,
        error:
          "browser run scripts are not available on the Hugging Face computer; " +
          "use navigate/snapshot/act, or run code with the shell tool",
      };
    case "purchase_check":
      return {
        ok: false,
        error: "purchase checks are not available on the Hugging Face computer",
        fallback: "computer_act",
      };
    case "hydrate_session":
      // Signed-in session hydration needs the desktop browser's profile tooling.
      // This bot's own profile persists on the host, but imported cookies do not land.
      return {
        ok: false,
        error: "session hydration is not available on the Hugging Face computer",
        cleanupFailed: command.clearAll === true,
      };
    default:
      throw httpError(400, `unknown browser command: ${command.command}`);
  }
}

async function browserActStep(bot, step) {
  switch (step.kind) {
    case "click": {
      const point = await elementCenter(bot, step.ref);
      if (step.site || step.label) {
        const current = await evaluate(bot, "location.hostname");
        if (step.site && current !== step.site) {
          throw new Error(`page moved to ${current}; refusing the approved click for ${step.site}`);
        }
      }
      await clickAt(bot, point.x, point.y);
      await sleep(400);
      return;
    }
    case "fill":
    case "type": {
      if (step.ref) {
        const point = await elementCenter(bot, step.ref);
        if (step.origin && point.origin !== step.origin) {
          throw new Error(`page origin ${point.origin} does not match the approved ${step.origin}`);
        }
        if (step.field === "password" && point.type !== "password") {
          throw new Error("refusing to type a password into a field that is not a password field");
        }
        await clickAt(bot, point.x, point.y);
        if (step.kind === "fill") {
          await pressKey(bot, "a", ["ctrl"]);
          await pressKey(bot, "Backspace");
        }
      }
      await typeText(bot, step.text ?? "");
      return;
    }
    case "upload":
      throw new Error("file uploads through the page browser are not available on this computer");
    case "scroll": {
      const browser = await startBrowser(bot);
      const amount = Math.min(Math.max(step.amount ?? 600, 0), 5000);
      const delta = {
        down: [0, amount],
        up: [0, -amount],
        right: [amount, 0],
        left: [-amount, 0],
      }[step.direction ?? "down"] ?? [0, amount];
      await browser.cdp.send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: SCREEN.width / 2,
          y: SCREEN.height / 2,
          deltaX: delta[0],
          deltaY: delta[1],
        },
        browser.sessionId,
      );
      return;
    }
    case "press":
      await pressKey(bot, step.key);
      return;
    case "wait":
      await sleep(Math.min(step.ms ?? 1000, 10_000));
      return;
    default:
      throw new Error(`unsupported browser action: ${step.kind}`);
  }
}

async function observe(bot) {
  const browser = await startBrowser(bot);
  touch(bot);
  const shot = await browser.cdp.send(
    "Page.captureScreenshot",
    { format: "jpeg", quality: 80, captureBeyondViewport: false },
    browser.sessionId,
  );
  const page = await evaluate(bot, "({ url: location.href, title: document.title })").catch(
    () => ({ url: "about:blank", title: "" }),
  );
  return {
    imageBase64: shot.data,
    mimeType: "image/jpeg",
    width: SCREEN.width,
    height: SCREEN.height,
    url: page.url,
    title: page.title,
  };
}

/** ComputerAction[] (observe/act + user input share this shape). */
async function computerAct(bot, actions, { fromUser = false } = {}) {
  if (fromUser) assertUserControl(bot);
  else assertBotControl(bot);
  await startBrowser(bot);
  touch(bot);
  let completed = 0;
  for (const action of actions ?? []) {
    switch (action.kind) {
      case "pointer": {
        if (action.type === "move") await dispatchMouse(bot, "mouseMoved", action.x, action.y);
        else if (action.type === "down")
          await dispatchMouse(bot, "mousePressed", action.x, action.y, action.button ?? "left");
        else if (action.type === "up")
          await dispatchMouse(bot, "mouseReleased", action.x, action.y, action.button ?? "left");
        else await clickAt(bot, action.x, action.y, action.button ?? "left");
        break;
      }
      case "key":
        await pressKey(bot, action.key, action.modifiers ?? []);
        break;
      case "clipboard":
        await typeText(bot, action.text ?? "");
        break;
      case "scroll": {
        const browser = bot.browser;
        const amount = Math.min(Math.max(action.amount ?? 600, 0), 5000);
        const delta = {
          down: [0, amount],
          up: [0, -amount],
          right: [amount, 0],
          left: [-amount, 0],
        }[action.direction] ?? [0, amount];
        await browser.cdp.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x: action.x ?? SCREEN.width / 2,
            y: action.y ?? SCREEN.height / 2,
            deltaX: delta[0],
            deltaY: delta[1],
          },
          browser.sessionId,
        );
        break;
      }
      case "wait":
        await sleep(Math.min(action.ms ?? 500, 10_000));
        break;
      case "open":
        // A path/URL the bot wants opened: URLs navigate; workspace files open as file://
        // is refused (browser must not read the host), so only http(s) is honored.
        if (/^https?:\/\//i.test(action.path)) await navigate(bot, action.path);
        else throw new Error("only http(s) URLs can be opened on this computer");
        break;
      case "launch":
      case "focus":
        if (action.uri && /^https?:\/\//i.test(action.uri)) await navigate(bot, action.uri);
        else await startBrowser(bot); // the browser is the only app on this computer
        break;
      default:
        throw new Error(`unsupported computer action: ${action.kind}`);
    }
    completed++;
  }
  return { completed };
}

function assertBotControl(bot) {
  if (bot.control.holder === "user") {
    throw httpError(423, "the user has taken control of this computer; bot input is paused");
  }
}

function assertUserControl(bot) {
  if (bot.control.holder !== "user") {
    throw httpError(423, "the user does not hold control of this computer");
  }
}

// ---------------------------------------------------------------------------
// Workspace files (confined to the bot's workspace directory)
// ---------------------------------------------------------------------------

function workspacePath(bot, relative) {
  const cleaned = String(relative ?? "").replace(/^\/+/, "");
  const resolved = path.resolve(bot.workspace, cleaned);
  if (resolved !== bot.workspace && !resolved.startsWith(bot.workspace + path.sep)) {
    throw httpError(400, `path escapes the workspace: ${relative}`);
  }
  return resolved;
}

async function listFiles(bot, relative) {
  const dir = workspacePath(bot, relative || ".");
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") throw httpError(404, `no such folder: ${relative}`);
    throw error;
  });
  const result = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const stat = await fs.lstat(full).catch(() => null);
    if (!stat || stat.isSymbolicLink()) continue;
    result.push({
      path: path.relative(bot.workspace, full),
      kind: entry.isDirectory() ? "dir" : "file",
      size: entry.isDirectory() ? 0 : stat.size,
      ...(stat.mode & 0o111 ? { executable: true } : {}),
    });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

async function walkWorkspace(bot) {
  const files = [];
  let total = 0;
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = await fs.lstat(full).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        total += stat.size;
        files.push({
          path: path.relative(bot.workspace, full),
          size: stat.size,
          executable: (stat.mode & 0o111) !== 0,
          full,
        });
        if (files.length > MAX_EXPORT_FILES || total > MAX_WORKSPACE_BYTES) {
          throw httpError(413, "workspace is too large to export from this computer");
        }
      }
    }
  }
  await walk(bot.workspace);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function writeWorkspaceFile(bot, relative, content, executable) {
  if (content.length > MAX_FILE_BYTES) {
    throw httpError(413, `file is larger than ${MAX_FILE_BYTES} bytes`);
  }
  const target = workspacePath(bot, relative);
  if (target === bot.workspace) throw httpError(400, "cannot write over the workspace root");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, { mode: executable ? 0o755 : 0o644 });
  if (executable) await fs.chmod(target, 0o755);
}

async function snapshotWorkspace(bot) {
  const id = `snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const archive = path.join(bot.snapshots, `${id}.tar.gz`);
  await runToCompletion("tar", ["-czf", archive, "-C", bot.workspace, "."], bot, 60_000);
  return { id, createdAt: new Date().toISOString() };
}

function runToCompletion(command, args, bot, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd: bot.workspace, env: scrubbedEnv(bot) });
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    let stderr = "";
    proc.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${command} exited ${code}: ${stderr.trim()}`));
    });
  });
}

// ---------------------------------------------------------------------------
// Shell execution in the workspace (NDJSON stream of ProcessEvent)
// ---------------------------------------------------------------------------

function execCommand(bot, request, res) {
  const argv = Array.isArray(request.argv) ? request.argv.map(String) : [];
  if (argv.length === 0) throw httpError(400, "argv is required");
  assertBotControl(bot);
  touch(bot);
  const cwd = request.cwd ? workspacePath(bot, request.cwd) : bot.workspace;
  const timeoutMs = Math.min(
    Math.max(Number(request.timeoutMs) || 60_000, 1_000),
    EXEC_TIMEOUT_CAP_MS,
  );
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  let sent = 0;
  let truncated = false;
  const emit = (event) => {
    if (event.type !== "exit") {
      sent += Buffer.byteLength(event.data);
      if (sent > EXEC_OUTPUT_CAP_BYTES) {
        truncated = true;
        return;
      }
    }
    res.write(`${JSON.stringify(event)}\n`);
  };
  const proc = spawn(argv[0], argv.slice(1), {
    cwd,
    env: scrubbedEnv(bot, request.env ?? {}, request.unsetEnv ?? []),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group so timeout kills descendants too
  });
  const timer = setTimeout(() => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
    emit({ type: "stderr", data: `\ncommand timed out after ${timeoutMs}ms\n` });
  }, timeoutMs);
  proc.stdout.on("data", (chunk) => emit({ type: "stdout", data: chunk.toString("utf8") }));
  proc.stderr.on("data", (chunk) => emit({ type: "stderr", data: chunk.toString("utf8") }));
  proc.once("error", (error) => {
    clearTimeout(timer);
    emit({ type: "stderr", data: `${error.message}\n` });
    emit({ type: "exit", code: 127, ...(truncated && { stdoutTruncated: true }) });
    res.end();
  });
  proc.once("exit", (code) => {
    clearTimeout(timer);
    emit({ type: "exit", code: code ?? 1, ...(truncated && { stdoutTruncated: true }) });
    res.end();
  });
  res.once("close", () => {
    clearTimeout(timer);
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  });
}

// ---------------------------------------------------------------------------
// Viewer tokens + live view (CDP screencast over WebSocket, frame fallback)
// ---------------------------------------------------------------------------

function mintViewerToken(bot, interactive) {
  const payload = {
    botId: bot.botId,
    interactive: interactive === true,
    exp: Date.now() + VIEWER_TOKEN_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", SECRET || "insecure-local")
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

function readViewerToken(token) {
  const [body, signature] = String(token ?? "").split(".");
  if (!body || !signature) return null;
  const expected = createHmac("sha256", SECRET || "insecure-local")
    .update(body)
    .digest("base64url");
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.botId || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

const VIEWER_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Computer</title>
<style>
html,body{margin:0;height:100%;overflow:hidden;background:#111}
#screen{width:100%;height:100%;object-fit:contain;display:block;touch-action:none}
#state{position:fixed;inset:auto 12px 12px auto;color:#fff;background:rgba(0,0,0,.55);
font:13px system-ui;padding:6px 10px;border-radius:8px}
</style></head><body>
<img id="screen" alt="Bot computer screen" draggable="false">
<div id="state">connecting…</div>
<script>
(() => {
  const params = new URLSearchParams(location.search);
  const token = params.get("token") || "";
  const viewOnly = params.get("view_only") !== "false";
  const img = document.getElementById("screen");
  const state = document.getElementById("state");
  const report = (value) => window.parent.postMessage({ rakazoScreen: value }, "*");
  const setState = (text) => { state.textContent = text; };
  let connected = false;
  const markConnected = () => {
    if (connected) return;
    connected = true;
    document.documentElement.classList.add("noVNC_connected");
    setState(viewOnly ? "watching" : "you have control");
    report("connected");
  };
  report("connecting");

  // Screencast frames over WebSocket; falls back to polling still frames.
  let ws = null;
  try {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(proto + "//" + location.host + location.pathname.replace(/viewer$/, "viewer/ws") + "?token=" + encodeURIComponent(token));
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(event.data);
        if (frame.type === "frame" && frame.data) {
          img.src = "data:image/jpeg;base64," + frame.data;
          markConnected();
        }
      } catch {}
    };
    ws.onclose = () => { if (!connected) poll(); };
    ws.onerror = () => { try { ws.close(); } catch {} };
  } catch { poll(); }
  setTimeout(() => { if (!connected) poll(); }, 4000);

  let polling = false;
  function poll() {
    if (polling) return;
    polling = true;
    const tick = async () => {
      try {
        const res = await fetch("viewer/frame?token=" + encodeURIComponent(token), { cache: "no-store" });
        if (res.ok) {
          const blob = await res.blob();
          img.src = URL.createObjectURL(blob);
          markConnected();
        }
      } catch {}
      setTimeout(tick, 500);
    };
    tick();
  }

  if (!viewOnly) {
    const send = (input) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", input }));
      else fetch("viewer/input?token=" + encodeURIComponent(token), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
      }).catch(() => {});
    };
    const point = (event) => {
      const rect = img.getBoundingClientRect();
      const scale = Math.min(rect.width / ${SCREEN.width}, rect.height / ${SCREEN.height});
      const drawnW = ${SCREEN.width} * scale, drawnH = ${SCREEN.height} * scale;
      const x = (event.clientX - rect.left - (rect.width - drawnW) / 2) / scale;
      const y = (event.clientY - rect.top - (rect.height - drawnH) / 2) / scale;
      return { x: Math.round(Math.max(0, Math.min(${SCREEN.width}, x))), y: Math.round(Math.max(0, Math.min(${SCREEN.height}, y))) };
    };
    img.addEventListener("pointerdown", (event) => {
      img.setPointerCapture(event.pointerId);
      send({ kind: "pointer", ...point(event), button: event.button === 2 ? "right" : "left", type: "down" });
    });
    img.addEventListener("pointermove", (event) => {
      if (event.buttons) send({ kind: "pointer", ...point(event), type: "move" });
    });
    img.addEventListener("pointerup", (event) => {
      send({ kind: "pointer", ...point(event), button: event.button === 2 ? "right" : "left", type: "up" });
    });
    img.addEventListener("contextmenu", (event) => event.preventDefault());
    img.addEventListener("wheel", (event) => {
      event.preventDefault();
      send({ kind: "scroll", direction: event.deltaY >= 0 ? "down" : "up",
             amount: Math.min(Math.abs(event.deltaY) * 2, 1200), ...point(event) });
    }, { passive: false });
    window.addEventListener("keydown", (event) => {
      const modifiers = [];
      if (event.ctrlKey) modifiers.push("ctrl");
      if (event.altKey) modifiers.push("alt");
      if (event.metaKey) modifiers.push("meta");
      if (event.shiftKey && event.key.length > 1) modifiers.push("shift");
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
        send({ kind: "clipboard", text: event.key });
      } else {
        send({ kind: "key", key: event.key, modifiers });
      }
      if (["Tab", " ", "ArrowUp", "ArrowDown"].includes(event.key)) event.preventDefault();
    });
    window.addEventListener("paste", (event) => {
      const text = event.clipboardData && event.clipboardData.getData("text");
      if (text) send({ kind: "clipboard", text });
    });
  }
  window.addEventListener("message", (event) => {
    if (event.source === window.parent && event.data && event.data.rakazoScreenFocus) img.focus();
  });
})();
</script></body></html>`;

async function viewerBot(url) {
  const payload = readViewerToken(url.searchParams.get("token"));
  if (!payload) throw httpError(401, "viewer token is invalid or expired");
  const bot = await loadBot(payload.botId);
  if (!bot) throw httpError(404, "computer not found");
  return { bot, payload };
}

async function handleViewerUpgrade(req, socket, url) {
  let bot, payload;
  try {
    ({ bot, payload } = await viewerBot(url));
  } catch {
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`,
  );
  const send = (object) => {
    if (!socket.destroyed) socket.write(encodeWsFrame(JSON.stringify(object)));
  };
  let closed = false;
  const parse = wsFrameParser(
    (frame) => socket.write(frame),
    (text) => {
      void (async () => {
        try {
          const message = JSON.parse(text);
          if (message.type === "input" && payload.interactive) {
            await enqueue(bot, () => computerAct(bot, [message.input], { fromUser: true }));
          }
        } catch {}
      })();
    },
    () => {
      closed = true;
      socket.destroy();
    },
  );
  socket.on("data", parse);
  socket.on("close", () => {
    closed = true;
  });
  socket.on("error", () => {
    closed = true;
  });

  // CDP screencast: frames arrive as Page.screencastFrame events; ack each one.
  try {
    const browser = await startBrowser(bot);
    touch(bot);
    const onFrame = (params, sessionId) => {
      if (closed || sessionId !== browser.sessionId) return;
      send({ type: "frame", data: params.data });
      void browser.cdp
        .send("Page.screencastFrameAck", { sessionId: params.sessionId }, browser.sessionId)
        .catch(() => undefined);
    };
    browser.cdp.on("Page.screencastFrame", onFrame);
    await browser.cdp.send(
      "Page.startScreencast",
      { format: "jpeg", quality: 70, maxWidth: SCREEN.width, maxHeight: SCREEN.height, everyNthFrame: 1 },
      browser.sessionId,
    );
    // A static page emits no frames; send one still so the viewer connects.
    const still = await observe(bot).catch(() => null);
    if (still && !closed) send({ type: "frame", data: still.imageBase64 });
    socket.once("close", () => {
      void browser.cdp
        .send("Page.stopScreencast", {}, browser.sessionId)
        .catch(() => undefined);
    });
  } catch (error) {
    send({ type: "error", error: error.message });
    socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function authorized(req) {
  if (!SECRET) return true; // ALLOW_INSECURE_LOCAL=1 only; startup refuses otherwise
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const wanted = Buffer.from(SECRET);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

async function readBody(req, cap = BODY_CAP_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > cap) throw httpError(413, "request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const body = await readBody(req);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw httpError(400, "request body is not valid JSON");
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

async function route(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (pathname === "/healthz" && req.method === "GET") {
    // Unauthenticated on purpose (Space health checks), and deliberately empty of
    // anything useful: no bot ids, no counts, no configuration.
    return sendJson(res, 200, { ok: true, service: "jolts-computer" });
  }
  if (pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(
      "<!doctype html><title>Jolts Computer</title><p>Jolts Computer service. " +
        "Bot computers are controlled through the authenticated API only.</p>",
    );
  }
  if (pathname === "/viewer" && req.method === "GET") {
    await viewerBot(url); // validates the token before serving the page
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    return res.end(VIEWER_HTML);
  }
  if (pathname === "/viewer/frame" && req.method === "GET") {
    const { bot } = await viewerBot(url);
    const shot = await enqueue(bot, () => observe(bot));
    res.writeHead(200, { "content-type": shot.mimeType, "cache-control": "no-store" });
    return res.end(Buffer.from(shot.imageBase64, "base64"));
  }
  if (pathname === "/viewer/input" && req.method === "POST") {
    const { bot, payload } = await viewerBot(url);
    if (!payload.interactive) throw httpError(403, "this viewer link is view-only");
    const body = await readJson(req);
    await enqueue(bot, () => computerAct(bot, [body.input], { fromUser: true }));
    return sendJson(res, 200, { ok: true });
  }

  const match = pathname.match(/^\/v1\/bots\/([^/]+)(\/.*)?$/);
  if (!match) throw httpError(404, "not found");
  if (!authorized(req)) throw httpError(401, "missing or wrong computer service secret");
  const botId = decodeURIComponent(match[1]);
  const action = match[2] ?? "";
  const method = req.method;

  if (action === "/provision" && method === "POST") {
    await readJson(req).catch(() => ({}));
    const bot = await loadBot(botId, { create: true });
    touch(bot);
    const fresh = bot.meta.fresh === true;
    delete bot.meta.fresh; // only the provision that created the dirs reports fresh
    return sendJson(res, 200, {
      providerRef: `hf-${botKey(botId)}`,
      fresh,
      running: bot.browser !== null,
    });
  }

  const bot = await loadBot(botId);
  if (!bot) throw httpError(404, "computer not found; provision it first");

  switch (`${method} ${action}`) {
    case "GET /status":
      return sendJson(res, 200, {
        exists: true,
        running: bot.browser !== null,
        control: bot.control.holder,
        providerRef: `hf-${botKey(botId)}`,
      });
    case "POST /prepare":
      await readJson(req).catch(() => ({}));
      touch(bot);
      return sendJson(res, 200, { ok: true });
    case "POST /keepalive":
      await readJson(req).catch(() => ({}));
      touch(bot);
      return sendJson(res, 200, { ok: true, running: bot.browser !== null });
    case "POST /stop":
      await readJson(req).catch(() => ({}));
      await enqueue(bot, () => closeBrowser(bot));
      bot.control = { holder: "bot", token: null };
      return sendJson(res, 200, { ok: true, stopped: true });
    case "DELETE ":
    case "POST /destroy": {
      await enqueue(bot, () => closeBrowser(bot));
      bots.delete(botId);
      await fs.rm(bot.dir, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true, destroyed: true });
    }
    case "POST /exec": {
      const body = await readJson(req);
      return enqueue(bot, () => execCommand(bot, body, res));
    }
    case "POST /browser": {
      const body = await readJson(req);
      const result = await enqueue(bot, () => pageBrowser(bot, body));
      return sendJson(res, 200, result);
    }
    case "POST /observe": {
      await readJson(req).catch(() => ({}));
      const shot = await enqueue(bot, () => observe(bot));
      return sendJson(res, 200, shot);
    }
    case "POST /act": {
      const body = await readJson(req);
      const result = await enqueue(bot, async () => {
        const acted = await computerAct(bot, body.actions ?? []);
        if (body.settleMs) await sleep(Math.min(body.settleMs, 10_000));
        return {
          completed: acted.completed,
          ...(body.observe === false ? {} : { observation: await observe(bot) }),
        };
      });
      return sendJson(res, 200, result);
    }
    case "POST /input": {
      const body = await readJson(req);
      await enqueue(bot, () =>
        computerAct(bot, [body.input], { fromUser: body.fromUser === true }),
      );
      return sendJson(res, 200, { ok: true });
    }
    case "POST /control": {
      const body = await readJson(req);
      if (body.interactive) {
        bot.control = { holder: "user", token: body.controlToken ?? null };
        await startBrowser(bot).catch(() => undefined);
      } else if (!body.controlToken || bot.control.token === body.controlToken) {
        bot.control = { holder: "bot", token: null };
      }
      touch(bot);
      return sendJson(res, 200, { ok: true, control: bot.control.holder });
    }
    case "POST /screen-token": {
      const body = await readJson(req);
      await enqueue(bot, () => startBrowser(bot));
      touch(bot);
      const token = mintViewerToken(bot, body.interactive === true);
      return sendJson(res, 200, {
        path: `/viewer?token=${encodeURIComponent(token)}`,
        expiresAt: new Date(Date.now() + VIEWER_TOKEN_TTL_MS).toISOString(),
      });
    }
    case "GET /files": {
      const entries = await listFiles(bot, url.searchParams.get("path") ?? "");
      return sendJson(res, 200, { entries });
    }
    case "GET /file": {
      const target = workspacePath(bot, url.searchParams.get("path") ?? "");
      const stat = await fs.stat(target).catch(() => null);
      if (!stat?.isFile()) throw httpError(404, "file not found");
      const maxBytes = Number(url.searchParams.get("maxBytes")) || MAX_FILE_BYTES;
      if (stat.size > Math.min(maxBytes, MAX_FILE_BYTES)) {
        throw httpError(413, `file is larger than ${Math.min(maxBytes, MAX_FILE_BYTES)} bytes`);
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": stat.size,
        "cache-control": "no-store",
      });
      return pipeline(createReadStream(target), res);
    }
    case "PUT /file": {
      const content = await readBody(req, MAX_FILE_BYTES);
      await writeWorkspaceFile(
        bot,
        url.searchParams.get("path") ?? "",
        content,
        url.searchParams.get("executable") === "1",
      );
      touch(bot);
      return sendJson(res, 200, { ok: true, bytes: content.length });
    }
    case "GET /export": {
      const files = await walkWorkspace(bot);
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        "cache-control": "no-store",
      });
      for (const file of files) {
        const content = await fs.readFile(file.full);
        res.write(
          `${JSON.stringify({
            path: file.path,
            contentBase64: content.toString("base64"),
            executable: file.executable,
          })}\n`,
        );
      }
      return res.end();
    }
    case "POST /import": {
      const body = await readBody(req, MAX_WORKSPACE_BYTES);
      let imported = 0;
      for (const line of body.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const file = JSON.parse(line);
        await writeWorkspaceFile(
          bot,
          file.path,
          Buffer.from(file.contentBase64 ?? "", "base64"),
          file.executable === true,
        );
        imported++;
        if (imported > MAX_EXPORT_FILES) throw httpError(413, "too many files to import");
      }
      touch(bot);
      return sendJson(res, 200, { ok: true, imported });
    }
    case "POST /snapshot": {
      await readJson(req).catch(() => ({}));
      const snap = await enqueue(bot, () => snapshotWorkspace(bot));
      return sendJson(res, 200, snap);
    }
    default:
      throw httpError(404, `unknown computer action: ${method} ${action}`);
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    if (res.headersSent) return res.destroy();
    const status = Number(error.status) || 500;
    if (status >= 500) console.error(error);
    sendJson(res, status, { error: error.message || "computer service error" });
  });
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/viewer/ws") {
    void handleViewerUpgrade(req, socket, url);
  } else {
    socket.destroy();
  }
});

await fs.mkdir(path.join(DATA_DIR, "bots"), { recursive: true });
server.listen(PORT, HOST, () => {
  console.log(
    `jolts-computer listening on ${HOST}:${PORT} ` +
      `(max ${MAX_ACTIVE_BROWSERS} active browsers, data ${DATA_DIR})`,
  );
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    void (async () => {
      for (const bot of bots.values()) await closeBrowser(bot).catch(() => undefined);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5_000).unref();
    })();
  });
}
