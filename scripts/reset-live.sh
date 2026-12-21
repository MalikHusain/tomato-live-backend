#!/usr/bin/env bash
# Pre-submission reset for the deployed Docker Compose stack.
# Wipes Postgres (pgdata), Redis (redisdata), and Caddy volumes cleanly,
# then rebuilds and starts all services from scratch with automatic SQL migrations.
#
# Usage (from the repo root on your VPS):
#   bash scripts/reset-live.sh
set -euo pipefail

if [ ! -f .env ]; then
  echo "ERROR: .env file not found in $(pwd). Copy .env.example to .env first." >&2
  exit 1
fi

echo "Resetting Tomato Live stack (wiping Postgres & Redis volumes and rebuilding)..."
docker compose down -v --remove-orphans
docker compose up -d --build

BASE_CHECK="http://127.0.0.1:${HTTP_PORT:-80}/health"
echo "Waiting for ${BASE_CHECK} ..."
for _ in $(seq 1 45); do
  if curl -fsS "${BASE_CHECK}" 2>/dev/null | grep -q '"status":"ok"'; then
    echo "LIVE RESET COMPLETE: stack is healthy."
    docker compose ps
    exit 0
  fi
  sleep 2
done

echo "WARNING: stack did not respond healthy on ${BASE_CHECK} within 90s; check 'docker compose logs app'." >&2
docker compose ps
exit 1
