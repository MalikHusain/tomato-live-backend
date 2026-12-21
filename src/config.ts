import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// Load .env if present without overriding explicit environment variables
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const boolFlag = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ROLE: z.enum(['all', 'api', 'worker']).default('all'),

  DATABASE_URL: z.string().min(1).default('postgres://tomato:tomato@localhost:5432/tomato_live'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(8).default('dev_jwt_secret_change_me_in_production_32chars'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  EVAL_ENABLED: boolFlag,
  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  MOCK_AUTO_PAY: boolFlag,

  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  OFFLINE_AFTER_SECONDS: z.coerce.number().positive().default(60),
  DISPATCH_CONCURRENCY: z.coerce.number().int().positive().default(10),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_EXCLUSION_COOLDOWN_SECONDS: z.coerce.number().nonnegative().default(5),

  LLM_API_KEY: z.string().optional().default(''),
  LLM_MODEL: z.string().default('gemini-2.5-flash'),

  DELAY_PAYMENT_THRESHOLD_SEC: z.coerce.number().positive().default(180),
  DELAY_PREP_THRESHOLD_SEC: z.coerce.number().positive().default(600),
  DELAY_NO_RIDER_THRESHOLD_SEC: z.coerce.number().positive().default(180),
  DELAY_SLOW_ACCEPT_OFFERS: z.coerce.number().int().positive().default(2),
  DELAY_TRAVEL_BUFFER_SEC: z.coerce.number().positive().default(180),

  RATE_LIMIT_ENABLED: boolFlag,
  SURGE_ENABLED: boolFlag,
  BATCHING_ENABLED: boolFlag,
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(env);
}

export const config = loadConfig();
