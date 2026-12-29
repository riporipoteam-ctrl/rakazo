import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Hono } from "hono";

/**
 * Self-hosted Expo Updates (OTA) server: the API serves JavaScript/asset updates
 * to the mobile app, so no EAS Update subscription is needed. It speaks the
 * expo-updates protocol version 1 (multipart manifest/directive parts).
 *
 * Published updates live on disk under `MOBILE_UPDATES_DIR`
 * (default `<DATA_DIR>/mobile-updates`), written by
 * `scripts/publish-mobile-update.mjs`:
 *
 *   <dir>/assets/<sha256-hex>                     content-addressed bundle/assets
 *   <dir>/<runtimeVersion>/<platform>/current.json
 *       { manifest: "<exact manifest JSON string>", signature?: string,
 *         version?: string, createdAt?: string }
 *   <dir>/<runtimeVersion>/<platform>/rollback.json   { commitTime: string }
 *   <dir>/native.json   { version: string, runtimeVersion: string }
 *
 * The manifest is stored and served as the exact string the publish script
 * signed (RSA-SHA256, `expo-signature: sig="…", keyid="main"`), because the
 * signature covers those bytes; re-serializing would break verification in
 * builds that embed the matching certificate. The private key never reaches
 * this server. Builds without a certificate rely on HTTPS alone.
 *
 * A runtime version with nothing published gets a `noUpdateAvailable`
 * directive, never an error, so a fresh server cannot break installed apps.
 */

export const MOBILE_UPDATES_MANIFEST_PATH = "/api/updates/manifest";
export const MOBILE_UPDATES_INFO_PATH = "/api/updates/info";
const ASSETS_PREFIX = "/api/updates/assets/";

const PLATFORMS = new Set(["ios", "android"]);
/** Runtime versions are app versions or fingerprints: no path separators, ever. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ASSET_KEY = /^[0-9a-f]{64}$/;

type PublishedUpdate = {
  manifest: string;
  signature?: string;
  /** Signature over the exact `{"type":"noUpdateAvailable"}` directive string. */
  directiveSignature?: string;
  version?: string;
  createdAt?: string;
};

type NativeRelease = { version: string; runtimeVersion: string };

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function publishedPath(dir: string, runtimeVersion: string, platform: string, name: string) {
  return path.join(dir, runtimeVersion, platform, name);
}

async function readPublished(
  dir: string,
  runtimeVersion: string,
  platform: string,
): Promise<PublishedUpdate | null> {
  const published = await readJson<PublishedUpdate>(
    publishedPath(dir, runtimeVersion, platform, "current.json"),
  );
  if (!published || typeof published.manifest !== "string") return null;
  try {
    const manifest = JSON.parse(published.manifest) as { id?: unknown; runtimeVersion?: unknown };
    if (typeof manifest.id !== "string" || manifest.runtimeVersion !== runtimeVersion) {
      return null;
    }
  } catch {
    return null;
  }
  return published;
}

function manifestId(published: PublishedUpdate): string {
  return (JSON.parse(published.manifest) as { id: string }).id;
}

/** One multipart/mixed body in the shape expo-updates protocol 1 expects. */
export function multipartUpdate(
  partName: "manifest" | "directive",
  body: string,
  signature?: string,
): { body: string; contentType: string } {
  const boundary = `expo-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const lines = [
    `--${boundary}`,
    `content-disposition: form-data; name="${partName}"`,
    "content-type: application/json; charset=utf-8",
    ...(signature ? [`expo-signature: ${signature}`] : []),
    "",
    body,
    `--${boundary}`,
    'content-disposition: form-data; name="extensions"',
    "content-type: application/json; charset=utf-8",
    "",
    JSON.stringify({ assetRequestHeaders: {} }),
    `--${boundary}--`,
    "",
  ];
  return { body: lines.join("\r\n"), contentType: `multipart/mixed; boundary=${boundary}` };
}

const PROTOCOL_HEADERS = {
  "expo-protocol-version": "1",
  "expo-sfv-version": "0",
  "cache-control": "private, max-age=0",
} as const;

function directiveResponse(directive: Record<string, unknown>, signature?: string): Response {
  const { body, contentType } = multipartUpdate("directive", JSON.stringify(directive), signature);
  return new Response(body, {
    headers: { ...PROTOCOL_HEADERS, "content-type": contentType },
  });
}

/**
 * Mount the update routes. Public and unauthenticated by design, like EAS
 * Update: the bundle is the same bytes for every install, and builds that
 * embed a code-signing certificate reject anything unsigned or tampered.
 */
export function mountMobileUpdates(app: Hono, dir: string): void {
  app.get(MOBILE_UPDATES_MANIFEST_PATH, async (c) => {
    const platform = c.req.header("expo-platform") ?? "";
    const runtimeVersion = c.req.header("expo-runtime-version") ?? "";
    if (!PLATFORMS.has(platform) || !SAFE_SEGMENT.test(runtimeVersion)) {
      return c.json({ error: "expo-platform and expo-runtime-version headers are required" }, 400);
    }
    const expectSignature = c.req.header("expo-expect-signature") !== undefined;

    const rollback = await readJson<{ commitTime?: unknown; signature?: unknown }>(
      publishedPath(dir, runtimeVersion, platform, "rollback.json"),
    );
    if (rollback && typeof rollback.commitTime === "string") {
      const signature = typeof rollback.signature === "string" ? rollback.signature : undefined;
      if (expectSignature && !signature) {
        return c.json({ error: "rollback is not signed for this build" }, 503);
      }
      return directiveResponse(
        { type: "rollBackToEmbedded", parameters: { commitTime: rollback.commitTime } },
        signature,
      );
    }

    const published = await readPublished(dir, runtimeVersion, platform);
    const currentId = c.req.header("expo-current-update-id");
    if (!published || (currentId && currentId === manifestId(published))) {
      // Builds that pin a certificate verify directives too. The publish script
      // stores a signed noUpdateAvailable directive alongside each update (and
      // `--init` stores one before the first publish); without one, an unsigned
      // directive is still the honest answer and such a build just keeps running.
      const stored =
        published?.directiveSignature ??
        (
          await readJson<{ signature?: unknown }>(
            publishedPath(dir, runtimeVersion, platform, "directive.json"),
          )
        )?.signature;
      return directiveResponse(
        { type: "noUpdateAvailable" },
        typeof stored === "string" ? stored : undefined,
      );
    }
    if (expectSignature && !published.signature) {
      // A build that pins a certificate would reject this anyway; fail loudly
      // in Settings' manual check instead of silently never updating.
      return c.json({ error: "published update is not signed for this build" }, 503);
    }
    const { body, contentType } = multipartUpdate(
      "manifest",
      published.manifest,
      published.signature,
    );
    return new Response(body, {
      headers: { ...PROTOCOL_HEADERS, "content-type": contentType },
    });
  });

  app.get(`${ASSETS_PREFIX}:key`, async (c) => {
    const key = c.req.param("key");
    if (!ASSET_KEY.test(key)) return c.json({ error: "unknown asset" }, 404);
    try {
      const bytes = await readFile(path.join(dir, "assets", key));
      return new Response(new Uint8Array(bytes), {
        headers: {
          // Content-addressed: these bytes never change under this key.
          "cache-control": "public, max-age=31536000, immutable",
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return c.json({ error: "unknown asset" }, 404);
    }
  });

  // What Settings shows next to "Check for updates": the newest OTA published
  // for this runtime, and the newest native release, so the app can say
  // honestly when only a new binary (not an OTA update) can move it forward.
  app.get(MOBILE_UPDATES_INFO_PATH, async (c) => {
    const platform = c.req.query("platform") ?? "";
    const runtimeVersion = c.req.query("runtimeVersion") ?? "";
    if (!PLATFORMS.has(platform) || !SAFE_SEGMENT.test(runtimeVersion)) {
      return c.json({ error: "platform and runtimeVersion query parameters are required" }, 400);
    }
    const [published, native] = await Promise.all([
      readPublished(dir, runtimeVersion, platform),
      readJson<NativeRelease>(path.join(dir, "native.json")),
    ]);
    const nativeRelease =
      native && typeof native.version === "string" && typeof native.runtimeVersion === "string"
        ? native
        : null;
    return c.json(
      {
        runtimeVersion,
        update: published
          ? {
              id: manifestId(published),
              version: published.version ?? null,
              createdAt: published.createdAt ?? null,
            }
          : null,
        nativeRelease,
        requiresNativeUpdate: Boolean(
          nativeRelease && nativeRelease.runtimeVersion !== runtimeVersion,
        ),
      },
      200,
      { "cache-control": "no-store" },
    );
  });
}
