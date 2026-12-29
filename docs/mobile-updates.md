# Self-hosted mobile updates (OTA without EAS)

The API can serve Expo Updates itself, so JavaScript and asset changes reach
installed iOS/Android builds with no EAS Update subscription and no new manual
download. Native changes (new native modules, config plugins, permissions,
app icon/splash, SDK upgrades) still need a new binary — Settings says so
honestly when the server knows a newer native release exists.

## How a build points at your server

`apps/mobile/app.config.ts` resolves the update URL at build time:

1. `EXPO_PUBLIC_UPDATES_URL` when set (full manifest URL), or
2. for a self-signed build (own bundle id via `RAKAZO_IOS_BUNDLE_ID`, no Expo
   project): `<EXPO_PUBLIC_API_URL>/api/updates/manifest`, derived from the
   API the build already talks to. Such builds previously had updates
   detached; now this build is the last manual download for JS/asset changes.

Upstream/EAS builds keep using EAS Update exactly as before
(`docs/mobile-release.md`). HTTPS is required (HTTP only for loopback dev).

Checks run on launch (`checkAutomatically: ON_LOAD`, never blocking launch),
again when the app returns to the foreground, and manually from
Settings → General → App updates → Check for updates, which shows the running
version, the latest published update, restart-to-apply, and a native-download
notice when applicable. A downloaded update otherwise applies on next launch.

## Runtime version

Policy stays `appVersion`: the runtime version is the public app version
(`expo.version`). It is predictable for a self-hosted release — the publish
script defaults to it — at the cost of discipline: **bump `expo.version`
whenever native code, plugins, permissions or native dependencies change**,
ship a new binary, and publish OTA updates only for the runtime(s) whose
native surface matches. The server keys updates by runtime version, so old
and new binaries can be served different updates side by side. (The
`fingerprint` policy would automate that matching, but any config/env change
would silently move the runtime and strand sideloaded installs; for a
single-operator release train, `appVersion` plus the bump rule is safer.)

## Publishing an update

The API serves from `MOBILE_UPDATES_DIR` (default `<DATA_DIR>/mobile-updates`).
Publish from a machine with the repo installed, writing to that directory
directly (on the server) or to a local directory you then copy over
(`rsync -a` the whole folder; assets are content-addressed and immutable,
`current.json` is swapped last):

```sh
node scripts/publish-mobile-update.mjs \
  --base-url https://api.example.com \
  --dir /path/to/data/mobile-updates \
  --platform both \
  --version 1.0.35+ota3 \
  --signing-key ~/keys/private-key.pem
```

This runs `expo export` per platform, hashes the bundle and assets
(SHA-256, content-addressed under `assets/<hex>`), builds the protocol-1
manifest, signs it if a key is given, and atomically registers
`<runtimeVersion>/<platform>/current.json` (previous kept as
`previous.json`). `--dry-run` builds without writing; `--export-dir` reuses
an existing export.

Endpoints (public, unauthenticated, like EAS Update):

- `GET /api/updates/manifest` — expo-updates protocol 1, multipart
  manifest/directive. Nothing published for a runtime → `noUpdateAvailable`.
- `GET /api/updates/assets/<sha256>` — immutable bundle/asset bytes.
- `GET /api/updates/info?platform=ios&runtimeVersion=1.0.35` — Settings data.

## Signing (recommended)

Generate a key pair once, keep the private key off the server and out of Git:

```sh
cd apps/mobile
npx expo-updates codesigning:generate \
  --key-output-directory ~/jolts-update-keys \
  --certificate-output-directory ~/jolts-update-keys \
  --certificate-validity-duration-years 10 \
  --certificate-common-name "Jolts updates"
```

Build with `RAKAZO_UPDATES_CERTIFICATE=<path to certificate.pem>` (relative
to `apps/mobile`) so the binary pins the certificate and rejects unsigned or
tampered manifests/directives, and pass `--signing-key` to every publish.
Before the first publish, store a signed no-update directive so signed builds
get a verifiable "nothing new" answer:

```sh
node scripts/publish-mobile-update.mjs --init --signing-key ~/jolts-update-keys/private-key.pem --dir /path/to/data/mobile-updates
```

Without a certificate, updates rely on HTTPS alone. Losing the private key
means shipping a new binary with a new certificate.

## Rollback and native releases

```sh
# Send installs back to the bundle embedded in the binary:
node scripts/publish-mobile-update.mjs --rollback --signing-key … --dir …
node scripts/publish-mobile-update.mjs --clear-rollback --dir …

# After shipping a new binary, tell older installs honestly:
node scripts/publish-mobile-update.mjs --register-native 1.0.36 --runtime-version 1.0.36 --dir …
```

## Honest limits

- OTA cannot add native code, permissions, plugins, icons, or a new SDK.
- The first self-hosted build must still be installed manually once; only
  then do JS/asset updates flow.
- This path is verified by unit tests and a fake-export publish, not by a
  built IPA against a live API — do one real device check (publish a visible
  JS change, relaunch, confirm Settings shows the new update) before relying
  on it for a release.
