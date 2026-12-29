import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountMobileUpdates } from "./mobile-updates.js";

const MANIFEST = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555555",
  createdAt: "2026-12-29T00:00:00.000Z",
  runtimeVersion: "1.0.35",
  launchAsset: { hash: "abc", key: "bundle", contentType: "application/javascript", url: "https://api.example.com/api/updates/assets/x" },
  assets: [],
  metadata: {},
  extra: {},
});

describe("self-hosted mobile updates", () => {
  let dir: string;
  let app: Hono;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "mobile-updates-"));
    app = new Hono();
    mountMobileUpdates(app, dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const manifestRequest = (headers: Record<string, string> = {}) =>
    app.request("/api/updates/manifest", {
      headers: {
        "expo-platform": "ios",
        "expo-runtime-version": "1.0.35",
        "expo-protocol-version": "1",
        ...headers,
      },
    });

  async function publish(extra: Record<string, unknown> = {}) {
    const target = path.join(dir, "1.0.35", "ios");
    await mkdir(target, { recursive: true });
    await writeFile(
      path.join(target, "current.json"),
      JSON.stringify({ manifest: MANIFEST, version: "1.0.35+ota1", ...extra }),
    );
  }

  it("answers noUpdateAvailable when nothing is published, never an error", async () => {
    const response = await manifestRequest();
    expect(response.status).toBe(200);
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(await response.text()).toContain('"type":"noUpdateAvailable"');
  });

  it("serves the published manifest byte-for-byte in a multipart part", async () => {
    await publish();
    const response = await manifestRequest();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("multipart/mixed; boundary=");
    const body = await response.text();
    expect(body).toContain('name="manifest"');
    expect(body).toContain(MANIFEST);
    expect(body).toContain('name="extensions"');
  });

  it("answers noUpdateAvailable to a client already running the published update", async () => {
    await publish();
    const response = await manifestRequest({
      "expo-current-update-id": "11111111-2222-3333-4444-555555555555",
    });
    expect(await response.text()).toContain("noUpdateAvailable");
  });

  it("relays the publish-time signature and fails loudly when a signed build has none", async () => {
    await publish({ signature: 'sig="c2ln", keyid="main"' });
    const signed = await manifestRequest({ "expo-expect-signature": "sig, keyid" });
    expect(await signed.text()).toContain('expo-signature: sig="c2ln", keyid="main"');

    await publish();
    const unsigned = await manifestRequest({ "expo-expect-signature": "sig, keyid" });
    expect(unsigned.status).toBe(503);
  });

  it("serves a rollback directive when rollback.json exists", async () => {
    const target = path.join(dir, "1.0.35", "ios");
    await mkdir(target, { recursive: true });
    await writeFile(
      path.join(target, "rollback.json"),
      JSON.stringify({ commitTime: "2026-12-29T01:00:00.000Z" }),
    );
    const body = await (await manifestRequest()).text();
    expect(body).toContain('"type":"rollBackToEmbedded"');
    expect(body).toContain("2026-12-29T01:00:00.000Z");
  });

  it("rejects path traversal in the runtime version and unknown assets", async () => {
    expect((await manifestRequest({ "expo-runtime-version": "../etc" })).status).toBe(400);
    expect((await manifestRequest({ "expo-platform": "web" })).status).toBe(400);
    expect((await app.request("/api/updates/assets/../../etc")).status).toBe(404);
    expect((await app.request(`/api/updates/assets/${"0".repeat(64)}`)).status).toBe(404);
  });

  it("serves content-addressed assets as immutable", async () => {
    const bytes = Buffer.from("bundle-bytes");
    const key = createHash("sha256").update(bytes).digest("hex");
    await mkdir(path.join(dir, "assets"), { recursive: true });
    await writeFile(path.join(dir, "assets", key), bytes);
    const response = await app.request(`/api/updates/assets/${key}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("reports update and native-release state for Settings", async () => {
    await publish();
    await writeFile(
      path.join(dir, "native.json"),
      JSON.stringify({ version: "1.0.36", runtimeVersion: "1.0.36" }),
    );
    const response = await app.request("/api/updates/info?platform=ios&runtimeVersion=1.0.35");
    expect(await response.json()).toMatchObject({
      update: { version: "1.0.35+ota1" },
      nativeRelease: { version: "1.0.36" },
      requiresNativeUpdate: true,
    });
  });
});
