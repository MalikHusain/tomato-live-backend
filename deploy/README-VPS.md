# Fresh Ubuntu 22.04 / 24.04 VPS Deployment Guide

Copy-paste these commands on a fresh Ubuntu VPS (recommended: 2 vCPU / 2–4 GB RAM, always-on).

## 1. Install Docker & Docker Compose Plugin
```bash
sudo apt-get update && sudo apt-get install -y curl git openssl ufw
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
newgrp docker
docker --version && docker compose version
```

## 2. Configure Docker Log Rotation (`deploy/daemon.json`)
Prevents container JSON logs from filling the VPS disk over multi-week uptime:
```bash
# After cloning the repo (Step 4), install daemon.json and restart Docker:
sudo cp deploy/daemon.json /etc/docker/daemon.json
sudo systemctl restart docker
```

## 3. Open Firewall Ports (SSH, HTTP, HTTPS)
```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status
```

## 4. Clone Repo & Create `.env`
```bash
git clone <YOUR_GITHUB_REPO_URL> tomato-live
cd tomato-live
cp .env.example .env
```

Discover your VPS public IP and build an automatic HTTPS domain via `sslip.io` (or use your own DNS `A` record):
```bash
PUBLIC_IP=$(curl -fsS https://api.ipify.org)
echo "Suggested DOMAIN=${PUBLIC_IP}.sslip.io"
echo "Generated JWT_SECRET=$(openssl rand -hex 32)"
```

Edit `.env` with **all required variables**:
```env
NODE_ENV=production
PORT=3000
HOST=0.0.0.0
ROLE=all
LOG_LEVEL=info

# Automatic HTTPS via Caddy (replace with your <PUBLIC_IP>.sslip.io or custom domain)
DOMAIN=203.0.113.10.sslip.io

# Compose internal service credentials
POSTGRES_USER=tomato
POSTGRES_PASSWORD=tomato
POSTGRES_DB=tomato_live
DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato_live
REDIS_URL=redis://redis:6379
BULLMQ_PREFIX=tomato

# Security secrets (generate JWT_SECRET via: openssl rand -hex 32)
JWT_SECRET=<PASTE_32_PLUS_HEX_CHARS>
WEBHOOK_SECRET=whsec_aiopen_r2_test
EVAL_ENABLED=true
MOCK_AUTO_PAY=false

# AI support (leave empty to use deterministic grounded fallback; set to enable Gemini)
LLM_API_KEY=<YOUR_GEMINI_API_KEY>
LLM_MODEL=gemini-2.5-flash

# Optional bonuses (all enabled by default)
RATE_LIMIT_ENABLED=true
SURGE_ENABLED=true
BATCHING_ENABLED=true

# Stale-order cleanup thresholds
STALE_READY_MINUTES=15
STALE_UNPAID_MINUTES=30
STALE_ACCEPTED_MINUTES=60
```

> **Security check**: In [docker-compose.yml](../docker-compose.yml), `postgres` and `redis` only bind `127.0.0.1` (`${PG_HOST_PORT:-5433}` / `${REDIS_HOST_PORT:-6380}`) for local tools and communicate with `app` over the private Docker Compose network. Public internet traffic enters only via Caddy ports `80`/`443`.

## 5. Install Log Rotation & Start Stack
```bash
sudo cp deploy/daemon.json /etc/docker/daemon.json
sudo systemctl restart docker
docker compose up -d --build
```

## 6. Verify HTTPS `/health` & OpenAPI `/docs`
```bash
export LIVE_URL="https://$(grep '^DOMAIN=' .env | cut -d= -f2)"
curl -fsS "${LIVE_URL}/health"
curl -fsS -I "${LIVE_URL}/docs" | head -n 5
```

## 7. Run Post-Deploy & Live AI Checks
Run from your workstation (or directly on the VPS):
```bash
bash deploy/post-deploy-check.sh "${LIVE_URL}"
bash deploy/live-ai-check.sh "${LIVE_URL}"
```

To record VPS container CPU/memory stats while another machine runs the load simulator:
```bash
bash deploy/post-deploy-check.sh --watch-stats vps-stats.csv
```

## 8. Operations: Logs, Redeploy, Reset, Backup & Restore

- **View live logs**:
  ```bash
  docker compose logs -f --tail=200 app caddy
  ```
- **Update & redeploy after `git push`**:
  ```bash
  git pull && docker compose up -d --build
  ```
- **Pre-submission clean data reset** (wipes Postgres/Redis volumes cleanly and rebuilds):
  ```bash
  bash scripts/reset-live.sh
  ```
- **Backup Postgres**:
  ```bash
  docker compose exec -T postgres pg_dump -U tomato tomato_live > "backup_$(date +%F_%H%M).sql"
  ```
- **Restore Postgres**:
  ```bash
  cat backup_YYYY-MM-DD_HHMM.sql | docker compose exec -T postgres psql -U tomato tomato_live
  ```
