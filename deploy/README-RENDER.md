# Deploy Tomato Live on Render Free Tier + Neon Postgres + Render Key Value

This guide deploys Tomato Live as a single Docker Web Service (`ROLE=all`) on **Render's free tier** backed by **Neon Postgres (free)** and **Render Key Value / Redis (free)**, without touching the VPS `docker-compose.yml` + Caddy setup.

---

## 1. Provision Neon PostgreSQL (Free)
1. Sign up / log in at [neon.tech](https://neon.tech) and create a new project (choose a region close to your Render region, e.g., **US East (Ohio)** or **Oregon** / **Frankfurt**).
2. In the Neon dashboard → **Connection Details**, select the **Direct** connection (not `-pooler`) so PostgreSQL `pg_advisory_lock` works cleanly during startup migrations.
3. Copy the connection string—it ends with `?sslmode=require`, e.g.:
   ```text
   postgres://<user>:<password>@<endpoint>.neon.tech/<dbname>?sslmode=require
   ```
4. Keep `PG_POOL_MAX=5` with `LOW_RESOURCE_MODE=true` (recommended on Render free tier). Neon free tier has strict connection caps (~10–20 connections), and startup retries automatically (`connectWithRetry`) if Neon is waking from scale-to-zero.

---

## 2. Provision Render Key Value (Free 25 MB Redis)
1. In the **Render Dashboard**, click **New + → Key Value** (same region as your Neon DB and planned Web Service).
2. Choose plan **Free** (`25 MB` RAM, no persistent disk).
3. Under **Maxmemory Policy**, select **`noeviction`** if your plan allows it (BullMQ recommends `noeviction`; if left as an eviction policy, Tomato Live logs a warning at boot and self-heals GEO/offers/presence from PostgreSQL).
4. Copy the **Internal Redis URL** (use `rediss://...` if TLS is enabled on your instance, or `redis://...` for plain internal VPC routing). Both `redis://` and `rediss://` are supported automatically (`maxRetriesPerRequest: null` is enabled for BullMQ).

---

## 3. Deploy the Docker Web Service (Blueprint or Manual)

### Option A: Using `render.yaml` Blueprint
1. Push this repository to GitHub (make sure `.env` is NOT committed).
2. In Render Dashboard → **New + → Blueprint**, connect your repository—Render detects [render.yaml](../render.yaml) automatically.
3. Fill in the `sync: false` secrets/URLs when prompted:
   - `DATABASE_URL`: your **direct** Neon connection string (`?sslmode=require`)
   - `REDIS_URL`: your Render Key Value internal URL (`redis://...` or `rediss://...`)
   - `JWT_SECRET`: generate a random 32+ char string locally via `openssl rand -hex 32`
   - `WEBHOOK_SECRET`: `whsec_aiopen_r2_test`
   - `LLM_API_KEY`: optional Gemini API key (leave blank to use deterministic support fallback)
4. Click **Apply**. Do **not** override `PORT`—Render injects `PORT` dynamically and the server binds `0.0.0.0:$PORT` automatically.

### Option B: Manual Web Service
- **Runtime**: Docker (`./Dockerfile`)
- **Plan**: Free (`512 MB` RAM)
- **Health Check Path**: `/health`
- Set the environment variables listed in `render.yaml` (`NODE_ENV=production`, `LOW_RESOURCE_MODE=true`, `OVERLOAD_LAG_THRESHOLD_MS=250`, `PG_POOL_MAX=5`, `DISPATCH_CONCURRENCY=4`, `NODE_OPTIONS=--max-old-space-size=300`, `EVAL_ENABLED=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, plus `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`).
- Optional AI Support: set `LLM_API_KEY` (Google AI Studio Gemini key) and `LLM_MODEL` (`gemini-2.5-flash` default, or `gemini-2.5-flash-lite` / `gemini-2.5-pro` / `gemini-2.0-flash`). Verify with `bash deploy/live-ai-check.sh "$LIVE_BASE" --admin-token "$ADMIN_TOKEN"` to inspect `llm_status`.

---

## 4. Verify Live Deployment
Once Render marks the service **Live** (`https://<your-service>.onrender.com`):
```bash
export LIVE_BASE="https://<your-service>.onrender.com"
curl -fsS "$LIVE_BASE/health"
bash scripts/smoke.sh "$LIVE_BASE"
bash scripts/contract-check.sh "$LIVE_BASE"
npm run simulate -- --base "$LIVE_BASE" --shape grader --riders 100 --orders 300 --minutes 2 --bonus-check
```
If Gemini is configured, also verify AI support:
```bash
bash deploy/live-ai-check.sh "$LIVE_BASE"
```

---

## 5. Keep Warm with UptimeRobot
Render's free Web Service sleeps after 15 minutes with no inbound HTTP requests, and Neon Postgres free tier scales compute to zero after 5 minutes of inactivity.
1. Create a free monitor on [uptimerobot.com](https://uptimerobot.com):
   - **Type**: HTTP(s)
   - **URL**: `https://<your-service>.onrender.com/health`
   - **Interval**: Every **5 minutes** (every check runs `SELECT 1` on Postgres and `PING` on Redis, keeping both the container and Neon warm).
2. Add **Known Limits** awareness: Render free tier allocates 512 MB RAM (bounded by `NODE_OPTIONS=--max-old-space-size=300`) and 0.1–0.5 shared CPU; SSE tracking streams drop if Render restarts or spins down idle instances; Render Key Value free tier is capped at 25 MB and loses volatile data if restarted (Postgres remains authoritative).
