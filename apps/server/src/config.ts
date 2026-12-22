import { z } from 'zod';

const bool = (def: boolean) =>
  z.preprocess((v) => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase())), z.boolean());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4100),
  HOST: z.string().default('127.0.0.1'), // local-only by default; containers set HOST=0.0.0.0
  PUBLIC_API_URL: z.string().default('http://localhost:4100'),
  DATABASE_URL: z.string().default('postgres://tomato:tomato@localhost:55432/tomato'),
  DATABASE_POOL_MAX: z.coerce.number().int().default(30),
  // Rider pings get their own small pool so they can never starve orders, payments or accepts.
  LOCATION_POOL_MAX: z.coerce.number().int().min(1).default(4),
  // How long a request may wait for a database connection before it is answered 503 + Retry-After.
  DATABASE_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().default(5000),
  // Shed low-priority reads (polling, dashboards) once this many requests queue for a connection.
  SHED_READS_AT_WAITING: z.coerce.number().int().default(60),
  // Unwritten pings held in memory before new ones are answered 503.
  LOCATION_QUEUE_MAX: z.coerce.number().int().default(5000),
  REDIS_URL: z.string().default('redis://localhost:56379'),
  JWT_SECRET: z.string().min(16).default('dev-only-jwt-secret-change-me-please'),
  JWT_TTL_SECONDS: z.coerce.number().int().default(12 * 3600),
  EVAL_TOKEN_TTL_SECONDS: z.coerce.number().int().default(48 * 3600),
  // Trust X-Forwarded-For only behind a known proxy: 'false' (default), 'true', a hop count, or an IP/CIDR list.
  TRUST_PROXY: z.string().default('false'),
  CORS_ORIGINS: z.string().default('http://localhost:3200,http://127.0.0.1:3200'),
  ENABLE_EVAL_ENDPOINTS: bool(false),
  ENABLE_DEMO_FEATURES: bool(false),
  WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().default(300),
  IDEMPOTENCY_KEY_REQUIRED: bool(true),
  OFFER_TTL_SECONDS: z.coerce.number().int().min(5).default(30),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().default(60),
  DISPATCH_RADIUS_M: z.coerce.number().int().default(5000),
  DISPATCH_MAX_RADIUS_M: z.coerce.number().int().default(9000),
  DISPATCH_RETRY_BASE_MS: z.coerce.number().int().default(2000),
  DISPATCH_RETRY_MAX_MS: z.coerce.number().int().default(20000),
  DISPATCH_CONCURRENCY: z.coerce.number().int().default(8),
  BATCHING_ENABLED: bool(true),
  BATCH_MAX_DETOUR_M: z.coerce.number().int().default(2500),
  BATCH_MAX_PICKUP_GAP_M: z.coerce.number().int().default(1500),
  BATCH_MAX_DELAY_MIN: z.coerce.number().default(12),
  SURGE_ENABLED: bool(true),
  SURGE_H3_RES: z.coerce.number().int().default(7),
  RATE_LIMIT_ENABLED: bool(true),
  AVG_SPEED_KMPH: z.coerce.number().default(22),
  ROAD_FACTOR: z.coerce.number().default(1.35),
  PICKUP_OVERHEAD_MIN: z.coerce.number().default(3),
  LLM_PROVIDER: z.enum(['none', 'openai']).default('none'),
  LLM_BASE_URL: z.string().default('https://api.openai.com/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('gpt-4o-mini'),
  LLM_TIMEOUT_MS: z.coerce.number().int().default(15000),
  METRICS_TOKEN: z.string().default(''),
  LOG_LEVEL: z.string().default('info'),
  API_URL: z.string().default('http://localhost:4100'),
  MOCK_PAYMENTS_ENABLED: bool(true),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Config is validated at startup; fail fast with readable messages.
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production' && c.JWT_SECRET.startsWith('dev-only')) {
    throw new Error('JWT_SECRET must be set in production');
  }
  return c;
}

export const config = load();
