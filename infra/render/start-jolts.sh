#!/usr/bin/env bash
# jolts on a free Render web service (512 MB, no disk): API + worker + web in
# one container, external Postgres (Neon free), public signups on.
# /data is ephemeral on the free plan: accounts/bots live in Postgres, files
# under DATA_DIR may reset when the service restarts or redeploys.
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

# Migrate first (DATABASE_URL is the Neon owner URL on the free stack).
pnpm --filter @rakazo/api db:deploy

trap 'kill $(jobs -pr) 2>/dev/null || true; wait || true' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# 512 MB total: cap each Node heap so one process cannot starve the others.
NODE_OPTIONS="--max-old-space-size=192" pnpm --filter @rakazo/api start &
NODE_OPTIONS="--max-old-space-size=128" pnpm --filter @rakazo/worker start &
(
  node --input-type=module -e '
  for (let attempt = 0; attempt < 90; attempt++) {
    const ready = await fetch("http://127.0.0.1:3100/ready", { signal: AbortSignal.timeout(2000) }).then(r => r.ok).catch(() => false);
    if (ready) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("API did not become ready");
'
  exec env -u DATABASE_URL -u ENCRYPTION_KEY -u ENCRYPTION_MASTER_KEYS \
    -u OBJECT_STORAGE_SECRET_ACCESS_KEY -u BETTER_AUTH_SECRET \
    NODE_OPTIONS="--max-old-space-size=96" \
    pnpm --filter @rakazo/web preview --host 0.0.0.0 --port "${PORT:-10000}"
) &
wait -n
exit 1
