#!/usr/bin/env bash
# jolts on a free Render web service (512 MB, no disk): API + worker + web in
# one container, external Postgres (Neon free), public signups on.
# /data is ephemeral on the free plan: accounts/bots live in Postgres, files
# under DATA_DIR may reset when the service restarts or redeploys.
#
# Memory discipline (512 MiB total, OOM-killed Dec 29 with the naive layout):
# - No pnpm wrappers: each `pnpm start` is an extra Node process (~50-80 MB
#   RSS). Run the built dist files and Vite's bin directly with node.
# - No --enable-source-maps (keeps every map resident).
# - Web binds $PORT first so Render's port scan passes immediately; it does
#   not wait for the API (proxy calls fail until the API is up, then work).
# - Worker starts only after the API answers /ready, so boot-time module
#   loading and pool warmup never compete three ways.
# - Tight heaps + small semi-space, 2 libuv threads, 2 malloc arenas.
set -euo pipefail
umask 077

export BETTER_AUTH_URL="${BETTER_AUTH_URL:-${RENDER_EXTERNAL_URL:?Render did not set RENDER_EXTERNAL_URL}}"
export WEB_ORIGIN="${WEB_ORIGIN:-$BETTER_AUTH_URL}"
export API_URL="${API_URL:-$BETTER_AUTH_URL}"
host="${BETTER_AUTH_URL#*://}"
export RAKAZO_HOST="${RAKAZO_HOST:-${host%%[:/]*}}"
if [[ -n "${RENDER_EXTERNAL_HOSTNAME:-}" ]]; then
  export RAKAZO_ALLOWED_HOSTS="${RAKAZO_ALLOWED_HOSTS:+$RAKAZO_ALLOWED_HOSTS,}$RENDER_EXTERNAL_HOSTNAME"
fi
export CLIENT_IP_HEADER="${CLIENT_IP_HEADER:-true-client-ip}"
export TRUSTED_PROXIES="${TRUSTED_PROXIES:-127.0.0.1}"
export CONTENT_ENCRYPTION="${CONTENT_ENCRYPTION:-on}"
export SIGNUPS_ENABLED="${SIGNUPS_ENABLED:-true}"
export DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" 2>/dev/null || export DATA_DIR=/tmp/jolts-data
mkdir -p "$DATA_DIR"
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"
export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-2}"

cd /app

# Migrate first (DATABASE_URL is the Neon owner URL on the free stack).
NODE_OPTIONS="--max-old-space-size=96 --max-semi-space-size=4" \
  node apps/api/dist/cli/migrate-database.js

trap 'kill $(jobs -pr) 2>/dev/null || true; wait || true' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# 1) Web first: bind the public port immediately.
(
  # Run from /app so Lingui finds /app/lingui.config.ts; preview root is apps/web.
  exec env -u DATABASE_URL -u ENCRYPTION_KEY -u ENCRYPTION_MASTER_KEYS \
    -u OBJECT_STORAGE_SECRET_ACCESS_KEY -u BETTER_AUTH_SECRET \
    NODE_OPTIONS="--max-old-space-size=64 --max-semi-space-size=4" \
    node apps/web/node_modules/vite/bin/vite.js preview apps/web \
      --config apps/web/vite.config.ts --host 0.0.0.0 --port "${PORT:-10000}"
) &

# 2) API next, alone until it is ready. Small pool: Neon free + one dyno.
DB_POOL_MAX="${JOLTS_API_DB_POOL_MAX:-4}" \
NODE_OPTIONS="--max-old-space-size=160 --max-semi-space-size=8" \
  node apps/api/dist/index.js &

# 3) Worker last, once the API answers /ready (up to ~3 min). Graphile
# requires DB_POOL_MAX >= 6; concurrency 1 keeps run memory bounded.
(
  node --input-type=module -e '
  for (let attempt = 0; attempt < 180; attempt++) {
    const ready = await fetch("http://127.0.0.1:3100/ready", { signal: AbortSignal.timeout(2000) }).then(r => r.ok).catch(() => false);
    if (ready) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  console.error("API did not become ready; starting worker anyway");
'
  exec env DB_POOL_MAX="${JOLTS_WORKER_DB_POOL_MAX:-6}" \
    GRAPHILE_WORKER_CONCURRENCY="${GRAPHILE_WORKER_CONCURRENCY:-1}" \
    NODE_OPTIONS="--max-old-space-size=112 --max-semi-space-size=4" \
    node apps/worker/dist/index.js
) &

wait -n
exit 1
