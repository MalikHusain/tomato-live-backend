#!/usr/bin/env bash
# Safe data-only reset for the deployed Docker Compose stack.
# Wipes ONLY Postgres (pgdata) and Redis (redisdata) volumes while PRESERVING
# Caddy's certificate volumes (caddy_data / caddy_config).
#
# WARNING: NEVER run `docker compose down -v` on the live VM — that deletes the
# Caddy TLS certificate volume and risks hitting Let's Encrypt rate limits!
#
# Usage (from the repo root):
#   bash scripts/reset-live.sh
set -euo pipefail

if [ ! -f .env ]; then
  echo "ERROR: .env file not found in $(pwd). Copy .env.example to .env first." >&2
  exit 1
fi

# Derive Compose project name cleanly (COMPOSE_PROJECT_NAME env -> lowercase folder name)
DEFAULT_PROJ="$(basename "$(pwd)" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g')"
PROJ="${COMPOSE_PROJECT_NAME:-$DEFAULT_PROJ}"

# Inspect exact volume names from running containers if present; else fall back to <project>_pgdata/redisdata
PG_VOL=""
REDIS_VOL=""
PG_CID="$(docker compose ps -q postgres 2>/dev/null || true)"
REDIS_CID="$(docker compose ps -q redis 2>/dev/null || true)"

if [ -n "$PG_CID" ]; then
  PG_VOL="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$PG_CID" 2>/dev/null || true)"
fi
if [ -n "$REDIS_CID" ]; then
  REDIS_VOL="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$REDIS_CID" 2>/dev/null || true)"
fi

PG_VOL="${PG_VOL:-${PROJ}_pgdata}"
REDIS_VOL="${REDIS_VOL:-${PROJ}_redisdata}"

echo "WARNING: Data-only reset will wipe volumes '${PG_VOL}' and '${REDIS_VOL}' while preserving Caddy TLS volumes."
echo "[1/4] Stopping Compose stack (without -v so caddy_data stays intact)..."
docker compose down --remove-orphans

echo "[2/4] Removing data volumes (${PG_VOL}, ${REDIS_VOL})..."
docker volume rm -f "$PG_VOL" "$REDIS_VOL" 2>/dev/null || true

echo "[3/4] Starting fresh stack with automatic SQL migrations..."
docker compose up -d

PORT_CHECK="${HTTP_PORT:-80}"
BASE_CHECK="http://127.0.0.1:${PORT_CHECK}/health"
echo "[4/4] Waiting for ${BASE_CHECK} ..."
for _ in $(seq 1 45); do
  if curl -fsS "${BASE_CHECK}" 2>/dev/null | grep -q '"status":"ok"'; then
    echo "LIVE DATA RESET COMPLETE: stack is healthy and Caddy certificates were preserved."
    docker compose ps
    exit 0
  fi
  sleep 2
done

echo "WARNING: stack did not respond healthy on ${BASE_CHECK} within 90s; check 'docker compose logs app'." >&2
docker compose ps
exit 1
