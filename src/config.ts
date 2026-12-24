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

const defaultTrueBoolFlag = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => (v === undefined || v === '' ? true : v === 'true' || v === '1'));

const DEV_DEFAULT_JWT_SECRET = 'dev_jwt_secret_change_me_in_production_32chars';

const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOW_RESOURCE_MODE: boolFlag,
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
    ROLE: z.enum(['all', 'api', 'worker']).default('all'),

    DATABASE_URL: z.string().min(1).default('postgres://tomato:tomato@localhost:5432/tomato_live'),
    PG_POOL_MAX: z.coerce.number().int().min(2).max(100).optional(),
    OVERLOAD_LAG_THRESHOLD_MS: z.coerce.number().nonnegative().optional(),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    BULLMQ_PREFIX: z.string().min(1).default('tomato'),
    REDIS_STREAM_MAXLEN: z.coerce.number().int().min(10).max(1000).default(50),
    REDIS_STREAM_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(7200),
    REDIS_HISTORY_MAXLEN: z.coerce.number().int().min(100).max(20000).default(2000),

    JWT_SECRET: z.string().optional(),
    JWT_EXPIRES_IN: z.string().default('7d'),
    ADMIN_BOOTSTRAP_TOKEN: z.string().optional().default(''),

    EVAL_ENABLED: boolFlag,
    WEBHOOK_SECRET: z.string().optional(),
    MOCK_AUTO_PAY: boolFlag,

    CORS_ORIGIN: z.string().default('*'),
    BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(102400),

    OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
    OFFLINE_AFTER_SECONDS: z.coerce.number().positive().default(60),
    DISPATCH_CONCURRENCY: z.coerce.number().int().positive().optional(),
    DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
    DISPATCH_EXCLUSION_COOLDOWN_SECONDS: z.coerce.number().nonnegative().default(5),

    LLM_API_KEY: z.string().optional().default(''),
    LLM_MODEL: z.string().default('gemini-3.5-flash-lite'),

    DELAY_PAYMENT_THRESHOLD_SEC: z.coerce.number().positive().default(180),
    DELAY_PREP_THRESHOLD_SEC: z.coerce.number().positive().default(600),
    DELAY_NO_RIDER_THRESHOLD_SEC: z.coerce.number().positive().default(180),
    DELAY_SLOW_ACCEPT_OFFERS: z.coerce.number().int().positive().default(2),
    DELAY_TRAVEL_BUFFER_SEC: z.coerce.number().positive().default(180),

    RATE_LIMIT_ENABLED: defaultTrueBoolFlag,
    SURGE_ENABLED: defaultTrueBoolFlag,
    BATCHING_ENABLED: defaultTrueBoolFlag,
    RATE_LIMIT_LOCATION_RPS: z.coerce.number().positive().default(100),
    RATE_LIMIT_LOCATION_BURST: z.coerce.number().int().positive().default(200),
    RATE_LIMIT_OFFERS_RPS: z.coerce.number().positive().default(100),
    RATE_LIMIT_ORDERS_RPM: z.coerce.number().positive().default(1000),
    RATE_LIMIT_STATUS_RPM: z.coerce.number().positive().default(2000),
    RATE_LIMIT_SUPPORT_RPM: z.coerce.number().positive().default(20),
    RATE_LIMIT_AUTH_RPM: z.coerce.number().positive().default(30),
    RATE_LIMIT_DEFAULT_RPM: z.coerce.number().positive().default(6000),

    STALE_READY_MINUTES: z.coerce.number().positive().default(15),
    STALE_UNPAID_MINUTES: z.coerce.number().positive().default(30),
    STALE_ACCEPTED_MINUTES: z.coerce.number().positive().default(60),
    STALE_CLEANUP_INTERVAL_MS: z.coerce.number().int().positive().default(60000),
  })
  .superRefine((data, ctx) => {
    const isProd = data.NODE_ENV === 'production';

    if (isProd) {
      if (!data.JWT_SECRET || data.JWT_SECRET === DEV_DEFAULT_JWT_SECRET || data.JWT_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message:
            'In production, JWT_SECRET must be explicitly set, non-default, and at least 32 characters long',
        });
      }
      if (!data.WEBHOOK_SECRET || data.WEBHOOK_SECRET.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['WEBHOOK_SECRET'],
          message: 'In production, WEBHOOK_SECRET must be explicitly set via environment variable',
        });
      }
    } else if (data.JWT_SECRET !== undefined && data.JWT_SECRET.length < 8) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 8 characters long',
      });
    }
  })
  .transform((data) => ({
    ...data,
    LOG_LEVEL: data.LOG_LEVEL ?? (data.LOW_RESOURCE_MODE ? 'warn' : 'info'),
    PG_POOL_MAX: data.PG_POOL_MAX ?? (data.LOW_RESOURCE_MODE ? 5 : 8),
    DISPATCH_CONCURRENCY: data.DISPATCH_CONCURRENCY ?? (data.LOW_RESOURCE_MODE ? 4 : 10),
    OVERLOAD_LAG_THRESHOLD_MS:
      data.OVERLOAD_LAG_THRESHOLD_MS ?? (data.LOW_RESOURCE_MODE ? 250 : 500),
    JWT_SECRET: data.JWT_SECRET ?? DEV_DEFAULT_JWT_SECRET,
    WEBHOOK_SECRET:
      data.WEBHOOK_SECRET && data.WEBHOOK_SECRET.trim().length > 0
        ? data.WEBHOOK_SECRET.trim()
        : 'whsec_aiopen_r2_test',
  }));

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(env);
}

export const config = loadConfig();
