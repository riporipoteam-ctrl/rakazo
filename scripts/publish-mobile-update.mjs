#!/usr/bin/env node
// Publishes a self-hosted mobile OTA update (docs/mobile-updates.md): exports the
// JS bundle with `expo export`, content-addresses the bundle and assets, builds
// and optionally signs the expo-updates manifest, and registers it in the
// directory the API serves from (MOBILE_UPDATES_DIR). No EAS Update involved.
//
//   node scripts/publish-mobile-update.mjs \
//     --base-url https://api.example.com \
//     --dir /path/to/data/mobile-updates \
//     [--platform ios|android|both] [--runtime-version 1.0.35] \
//     [--version 1.0.35+ota3] [--signing-key keys/private-key.pem]
//
// Other modes: --init (store a signed no-update directive before first publish),
// --rollback / --clear-rollback, --register-native <version> (tell Settings a
// newer native build exists), --export-dir <dir> (reuse an existing export),
// --dry-run (build everything, write nothing).
import { spawnSync } from "node:child_process";
import { createHash, sign as cryptoSign, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONTENT_TYPES = {
  ".js": "application/javascript",
  ".hbc": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

export function contentTypeFor(fileExtension) {
  return CONTENT_TYPES[fileExtension.toLowerCase()] ?? "application/octet-stream";
}

/** One manifest asset entry for `bytes`, served content-addressed under `baseUrl`. */
export function assetEntry(bytes, fileExtension, baseUrl) {
  const digest = createHash("sha256").update(bytes).digest();
  const key = digest.toString("hex");
  return {
    entry: {
      hash: digest.toString("base64url"),
      key,
      contentType: contentTypeFor(fileExtension),
      fileExtension,
      url: `${baseUrl.replace(/\/+$/, "")}/api/updates/assets/${key}`,
    },
    key,
  };
}

/** RSA-SHA256 over the exact string, in expo-signature structured-field form. */
export function signUpdateBody(body, privateKeyPem) {
  const signature = cryptoSign("sha256", Buffer.from(body, "utf8"), privateKeyPem).toString(
    "base64",
  );
  return `sig="${signature}", keyid="main"`;
}

export const NO_UPDATE_DIRECTIVE = JSON.stringify({ type: "noUpdateAvailable" });

export function rollbackDirective(commitTime) {
  return JSON.stringify({ type: "rollBackToEmbedded", parameters: { commitTime } });
}

export function buildManifest({ id, createdAt, runtimeVersion, launchAsset, assets, expoClient }) {
  return JSON.stringify({
    id,
    createdAt,
    runtimeVersion,
    launchAsset,
    assets,
    metadata: {},
    extra: expoClient ? { expoClient } : {},
  });
}

function parseArgs(argv) {
  const args = { platform: "both" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (["dry-run", "init", "rollback", "clear-rollback", "no-config"].includes(name)) {
      args[name] = true;
    } else {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
      args[name] = value;
      i += 1;
    }
  }
  return args;
}

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function defaultRuntimeVersion() {
  const appJson = JSON.parse(readFileSync(path.join(repoRoot(), "apps/mobile/app.json"), "utf8"));
  // runtimeVersion policy is appVersion (apps/mobile/app.json): the runtime
  // version is the public app version of the native build being updated.
  return appJson.expo.version;
}

function writeAtomic(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, contents);
  renameSync(tmp, file);
}

function expoClientConfig() {
  const result = spawnSync(
    "pnpm",
    ["--filter", "@rakazo/mobile", "exec", "expo", "config", "--json", "--type", "public"],
    { cwd: repoRoot(), encoding: "utf8" },
  );
  if (result.status !== 0) return undefined;
  try {
    const parsed = JSON.parse(result.stdout);
    const { _internal, ...config } = parsed.expo ?? parsed;
    return config;
  } catch {
    return undefined;
  }
}

function exportPlatform(platform, outputDir) {
  const result = spawnSync(
    "pnpm",
    [
      "--filter",
      "@rakazo/mobile",
      "exec",
      "expo",
      "export",
      "--platform",
      platform,
      "--output-dir",
      outputDir,
    ],
    { cwd: repoRoot(), stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error(`expo export failed for ${platform}`);
}

function publishPlatform({
  platform,
  exportDir,
  dir,
  baseUrl,
  runtimeVersion,
  version,
  key,
  expoClient,
  dryRun,
}) {
  const metadata = JSON.parse(readFileSync(path.join(exportDir, "metadata.json"), "utf8"));
  const fileMetadata = metadata.fileMetadata?.[platform];
  if (!fileMetadata?.bundle) throw new Error(`no ${platform} bundle in ${exportDir}/metadata.json`);

  const files = [
    { relative: fileMetadata.bundle, launch: true },
    ...(fileMetadata.assets ?? []).map((asset) => ({
      relative: asset.path,
      ext: asset.ext ? `.${asset.ext.replace(/^\./, "")}` : path.extname(asset.path),
    })),
  ];
  const entries = [];
  for (const file of files) {
    const bytes = readFileSync(path.join(exportDir, file.relative));
    const ext = file.ext ?? path.extname(file.relative);
    const { entry, key: assetKey } = assetEntry(bytes, ext, baseUrl);
    entries.push({ ...entry, launch: file.launch === true });
    if (!dryRun) {
      const target = path.join(dir, "assets", assetKey);
      if (!existsSync(target)) {
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(path.join(exportDir, file.relative), target);
      }
    }
  }
  const launchAsset = entries.find((entry) => entry.launch);
  const assets = entries.filter((entry) => !entry.launch).map(({ launch, ...entry }) => entry);
  const { launch, ...launchEntry } = launchAsset;
  const createdAt = new Date().toISOString();
  const manifest = buildManifest({
    id: randomUUID(),
    createdAt,
    runtimeVersion,
    launchAsset: launchEntry,
    assets,
    expoClient,
  });
  const record = {
    manifest,
    ...(key ? { signature: signUpdateBody(manifest, key) } : {}),
    ...(key ? { directiveSignature: signUpdateBody(NO_UPDATE_DIRECTIVE, key) } : {}),
    version,
    createdAt,
  };
  const targetDir = path.join(dir, runtimeVersion, platform);
  if (!dryRun) {
    const current = path.join(targetDir, "current.json");
    if (existsSync(current)) copyFileSync(current, path.join(targetDir, "previous.json"));
    // Assets are already in place; swapping current.json last is the publish.
    writeAtomic(current, JSON.stringify(record, null, 2));
    rmSync(path.join(targetDir, "rollback.json"), { force: true });
  }
  console.log(
    `${dryRun ? "[dry-run] " : ""}published ${platform} ${version} for runtime ${runtimeVersion} (${assets.length} assets${key ? ", signed" : ", unsigned"})`,
  );
}

function main(argv) {
  const args = parseArgs(argv);
  const dir = path.resolve(args.dir ?? process.env.MOBILE_UPDATES_DIR ?? "./data/mobile-updates");
  const runtimeVersion = args["runtime-version"] ?? defaultRuntimeVersion();
  const platforms = args.platform === "both" ? ["ios", "android"] : [args.platform];
  for (const platform of platforms) {
    if (!["ios", "android"].includes(platform)) throw new Error(`unknown platform: ${platform}`);
  }
  const key = args["signing-key"] ? readFileSync(args["signing-key"], "utf8") : undefined;
  const dryRun = args["dry-run"] === true;

  if (args["register-native"]) {
    const record = { version: args["register-native"], runtimeVersion };
    if (!dryRun) writeAtomic(path.join(dir, "native.json"), JSON.stringify(record, null, 2));
    console.log(`registered native release ${record.version} (runtime ${runtimeVersion})`);
    return;
  }

  for (const platform of platforms) {
    const targetDir = path.join(dir, runtimeVersion, platform);
    if (args.init) {
      if (!key) throw new Error("--init needs --signing-key (it stores a signed directive)");
      if (!dryRun) {
        writeAtomic(
          path.join(targetDir, "directive.json"),
          JSON.stringify({ signature: signUpdateBody(NO_UPDATE_DIRECTIVE, key) }, null, 2),
        );
      }
      console.log(`stored signed no-update directive for ${platform} runtime ${runtimeVersion}`);
    } else if (args.rollback) {
      const commitTime = new Date().toISOString();
      const record = {
        commitTime,
        ...(key ? { signature: signUpdateBody(rollbackDirective(commitTime), key) } : {}),
      };
      if (!dryRun) {
        writeAtomic(path.join(targetDir, "rollback.json"), JSON.stringify(record, null, 2));
      }
      console.log(`rollback to embedded bundle armed for ${platform} runtime ${runtimeVersion}`);
    } else if (args["clear-rollback"]) {
      if (!dryRun) rmSync(path.join(targetDir, "rollback.json"), { force: true });
      console.log(`rollback cleared for ${platform} runtime ${runtimeVersion}`);
    }
  }
  if (args.init || args.rollback || args["clear-rollback"]) return;

  const baseUrl = args["base-url"] ?? process.env.EXPO_PUBLIC_API_URL;
  if (!baseUrl) {
    throw new Error("--base-url (or EXPO_PUBLIC_API_URL) is required: asset URLs are absolute");
  }
  const version = args.version ?? `${runtimeVersion}+${new Date().toISOString().slice(0, 10)}`;
  const expoClient = args["no-config"] ? undefined : expoClientConfig();

  for (const platform of platforms) {
    let exportDir = args["export-dir"];
    let cleanup;
    if (!exportDir) {
      exportDir = path.join(tmpdir(), `jolts-export-${platform}-${process.pid}`);
      cleanup = exportDir;
      exportPlatform(platform, exportDir);
    }
    try {
      publishPlatform({
        platform,
        exportDir,
        dir,
        baseUrl,
        runtimeVersion,
        version,
        key,
        expoClient,
        dryRun,
      });
    } finally {
      if (cleanup) rmSync(cleanup, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
