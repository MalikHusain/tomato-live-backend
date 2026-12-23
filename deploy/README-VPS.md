# Azure VM Deployment Guide (Ubuntu 24.04 / 22.04 + Docker Compose + Caddy)

This guide covers deploying Tomato Live on an always-on **Ubuntu 24.04 / 22.04 VPS** (validated live on **Azure for Students** in **India South Central**, `Standard_B2als_v2` — 2 vCPU, 4 GB RAM, static public IP, `$100` annual student credit).

---

## 1. Provision the Azure for Students VM

1. **Create VM (`Azure Portal -> Virtual Machines -> Create`)**:
   - **Subscription**: *Azure for Students*.
   - **Region**: Student subscriptions restrict which regions have quota. Check your allowed regions in **Subscriptions -> Usage + quotas** (validated working region: **India South Central** / `southcentralindia`; other commonly allowed student regions include **Central India**, **South India**, **East US**, or **Southeast Asia**).
   - **Size**: `Standard_B2als_v2` (2 vCPU, 4 GB RAM — handles 100 riders / 300 orders concurrently with ~`591 ms` p50 assignment and comfortably stays inside the `$100` Azure for Students credit over multiple months alongside budget alerts).
   - **Image**: **Ubuntu Server 24.04 LTS - x64 Gen2**.
   - **Authentication**: SSH public key (`azureuser`), download the `.pem` private key (`chmod 400 <key>.pem` on your machine; never commit `.pem`/`.key` files).
2. **Networking / Public IP**:
   - Under **Networking**, ensure **Public IP** SKU is **Standard** with **Static** assignment so your `sslip.io` DNS name and TLS certificate never break across reboots.
   - Open inbound **NSG rules** for TCP ports: **`22`** (SSH), **`80`** (HTTP / ACME HTTP-01 challenge), and **`443`** (HTTPS + SSE). Keep Postgres (`5432`) and Redis (`6379`) closed externally (`docker-compose.yml` only binds loopback `127.0.0.1` for local utilities).

---

## 2. SSH & Initial Server Hardening

```bash
chmod 400 tomato-vm_key.pem
ssh -i tomato-vm_key.pem azureuser@<PUBLIC_IP>
```

### Add 2 GB Swap (protects peak memory & apt/Docker builds)
```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

### Enable UFW Firewall & `fail2ban`
```bash
sudo apt-get update && sudo apt-get install -y curl git openssl ufw fail2ban
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo systemctl enable --now fail2ban
```

---

## 3. Install Docker, Compose Plugin & Log Rotation

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
newgrp docker
docker --version && docker compose version
```

---

## 4. Clone Repo, Install Log Rotation & Configure `.env`

```bash
git clone https://github.com/MalikHusain/tomato-live-backend.git tomato-live
cd tomato-live

# Prevent container JSON logs from filling VM disk
sudo cp deploy/daemon.json /etc/docker/daemon.json
sudo systemctl restart docker

cp .env.example .env
```

Discover your VM public IP and generate a production `JWT_SECRET`:
```bash
PUBLIC_IP=$(curl -fsS https://api.ipify.org)
echo "DOMAIN=${PUBLIC_IP}.sslip.io"
echo "JWT_SECRET=$(openssl rand -hex 32)"
```

Edit `.env` (`nano .env`) with the production values:
```env
NODE_ENV=production
PORT=3000
HOST=0.0.0.0
ROLE=all
LOG_LEVEL=info

# Automatic HTTPS via Caddy (replace with your VM static public IP + .sslip.io)
DOMAIN=<PUBLIC_IP>.sslip.io

# Internal Docker Compose database/cache services
POSTGRES_USER=tomato
POSTGRES_PASSWORD=tomato
POSTGRES_DB=tomato_live
DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato_live
REDIS_URL=redis://redis:6379
BULLMQ_PREFIX=tomato

# Secrets & evaluation hooks
JWT_SECRET=<PASTE_OUTPUT_OF_openssl_rand_-hex_32>
WEBHOOK_SECRET=whsec_aiopen_r2_test
EVAL_ENABLED=true
MOCK_AUTO_PAY=false

# AI Support (Gemini tool-calling via x-goog-api-key header)
LLM_API_KEY=<YOUR_GEMINI_API_KEY>
LLM_MODEL=gemini-3.5-flash-lite

# Optional bonuses (all enabled by default)
RATE_LIMIT_ENABLED=true
SURGE_ENABLED=true
BATCHING_ENABLED=true

# Stale-order cleanup thresholds
STALE_READY_MINUTES=15
STALE_UNPAID_MINUTES=30
STALE_ACCEPTED_MINUTES=60
```

> **Security note**: [docker-compose.yml](../docker-compose.yml) binds Postgres and Redis only to `127.0.0.1` (`${PG_HOST_PORT:-5433}` and `${REDIS_HOST_PORT:-6380}`) and isolates app-to-DB/Redis traffic on the private Compose network. Only Caddy exposes ports `80`/`443` publicly.

---

## 5. Build, Boot & Verify HTTPS Live URL

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f --tail=100 app caddy
```

Once Caddy issues the Let's Encrypt certificate (`curl` succeeds without `-k`):
```bash
export LIVE_URL="https://$(grep '^DOMAIN=' .env | cut -d= -f2)"
curl -fsS "${LIVE_URL}/health"
curl -fsS -I "${LIVE_URL}/docs" | head -n 5
```

Run the full verification checks (from your workstation or VM):
```bash
bash deploy/post-deploy-check.sh "${LIVE_URL}"
bash deploy/live-ai-check.sh "${LIVE_URL}" --admin-token "<ADMIN_JWT>"
```

To record container stats during an external load run:
```bash
bash deploy/post-deploy-check.sh --watch-stats vm-stats.csv
```

---

## 6. Operations, Cost Guardrails & Reliability Checklist

- **Never stop/deallocate the VM during evaluation**: Stopping a VM tears down the live endpoint (`31 Jan` evaluation window); keeping it running with `restart: always` on all 4 containers keeps SSE, background sweepers, and Caddy TLS warm.
- **B-series CPU-credit note (`Standard_B2als_v2`)**: Burstable `B`-series VMs accumulate CPU credits whenever average utilization stays below baseline and spend banked credits to run full `2 vCPU` bursts during grader tests and 300-order simulations. Keep background load low (no runaway tight loops or extra heavy containers on the same VM) and verify credit balance in Azure Metrics under *CPU Credits Remaining*.
- **Azure Budget Alert**: Set a monthly **Cost Management -> Budgets** alert (e.g., at 50% and 80% of monthly spend / student credit) so there are no surprises.
- **External Uptime Monitor**: Add a free **UptimeRobot** HTTP check on `https://<PUBLIC_IP>.sslip.io/health` every **5 minutes** to alert immediately on any downtime.
- **View logs**:
  ```bash
  docker compose logs -f --tail=200 app caddy
  ```
- **Update & redeploy after `git push`**:
  ```bash
  git pull && docker compose up -d --build
  ```
- **Reset data safely WITHOUT losing Caddy's TLS certificate**:
  ```bash
  bash scripts/reset-live.sh
  ```
  > Never run `docker compose down -v` on the live VM—it deletes `caddy_data`, forcing fresh Let's Encrypt issuance and risking rate limits.
- **Backup & Restore Postgres**:
  ```bash
  docker compose exec -T postgres pg_dump -U tomato tomato_live > "backup_$(date +%F_%H%M).sql"
  cat backup_YYYY-MM-DD_HHMM.sql | docker compose exec -T postgres psql -U tomato tomato_live
  ```
