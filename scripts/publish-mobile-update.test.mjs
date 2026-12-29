import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assetEntry,
  buildManifest,
  contentTypeFor,
  NO_UPDATE_DIRECTIVE,
  rollbackDirective,
  signUpdateBody,
} from "./publish-mobile-update.mjs";

test("asset entries are content-addressed with a verifiable hash", () => {
  const bytes = Buffer.from("bundle");
  const { entry, key } = assetEntry(bytes, ".hbc", "https://api.example.com/");
  assert.equal(key, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(entry.hash, createHash("sha256").update(bytes).digest("base64url"));
  assert.equal(entry.url, `https://api.example.com/api/updates/assets/${key}`);
  assert.equal(entry.contentType, "application/javascript");
  assert.equal(contentTypeFor(".png"), "image/png");
  assert.equal(contentTypeFor(".unknown"), "application/octet-stream");
});

test("signatures verify against the public key over the exact body", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const manifest = buildManifest({
    id: "id-1",
    createdAt: "2026-12-29T00:00:00.000Z",
    runtimeVersion: "1.0.35",
    launchAsset: { key: "k" },
    assets: [],
  });
  for (const body of [
    manifest,
    NO_UPDATE_DIRECTIVE,
    rollbackDirective("2026-12-29T01:00:00.000Z"),
  ]) {
    const header = signUpdateBody(body, pem);
    const signature = /sig="([^"]+)"/.exec(header)[1];
    assert.ok(verify("sha256", Buffer.from(body), publicKey, Buffer.from(signature, "base64")));
    assert.match(header, /keyid="main"/);
  }
  assert.equal(JSON.parse(manifest).runtimeVersion, "1.0.35");
});

test("publishing a fake export registers a signed manifest and assets", () => {
  const root = mkdtempSync(path.join(tmpdir(), "publish-mobile-update-"));
  try {
    const exportDir = path.join(root, "export");
    mkdirSync(path.join(exportDir, "_expo/static/js/ios"), { recursive: true });
    mkdirSync(path.join(exportDir, "assets"), { recursive: true });
    writeFileSync(path.join(exportDir, "_expo/static/js/ios/index-abc.hbc"), "bundle-bytes");
    writeFileSync(path.join(exportDir, "assets/logo.png"), "png-bytes");
    writeFileSync(
      path.join(exportDir, "metadata.json"),
      JSON.stringify({
        fileMetadata: {
          ios: {
            bundle: "_expo/static/js/ios/index-abc.hbc",
            assets: [{ path: "assets/logo.png", ext: "png" }],
          },
        },
      }),
    );
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyFile = path.join(root, "key.pem");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
    const dir = path.join(root, "updates");
    const script = fileURLToPath(new URL("./publish-mobile-update.mjs", import.meta.url));
    execFileSync(process.execPath, [
      script,
      "--platform",
      "ios",
      "--export-dir",
      exportDir,
      "--dir",
      dir,
      "--base-url",
      "https://api.example.com",
      "--runtime-version",
      "1.0.35",
      "--version",
      "1.0.35+ota1",
      "--signing-key",
      keyFile,
      "--no-config",
    ]);
    const record = JSON.parse(readFileSync(path.join(dir, "1.0.35/ios/current.json"), "utf8"));
    const manifest = JSON.parse(record.manifest);
    assert.equal(manifest.runtimeVersion, "1.0.35");
    assert.equal(manifest.assets.length, 1);
    assert.equal(record.version, "1.0.35+ota1");
    assert.ok(record.signature && record.directiveSignature);
    const bundleKey = createHash("sha256").update("bundle-bytes").digest("hex");
    assert.equal(manifest.launchAsset.key, bundleKey);
    assert.equal(readFileSync(path.join(dir, "assets", bundleKey), "utf8"), "bundle-bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
