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
  JWT_TTL_SECONDS: z.coerce.number().int().default(15 * 60), // access tokens; browsers renew them silently
  REFRESH_IDLE_TTL_SECONDS: z.coerce.number().int().default(7 * 86_400),
  REFRESH_MAX_TTL_SECONDS: z.coerce.number().int().default(30 * 86_400),
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).default(10),
  // 'Lax' while web and API share a site (localhost, or app.example.com + api.example.com); 'None' otherwise.
  COOKIE_SAMESITE: z.enum(['Lax', 'Strict', 'None']).default('Lax'),
  COOKIE_SECURE: bool(false),
  // Google sign-in is off until a web client id is set. The id is public; no client secret is needed.
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  GOOGLE_JWKS_URL: z.url().default('https://www.googleapis.com/oauth2/v3/certs'),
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
  // An order that has looked for a rider this long is cancelled and refunded. 0 = keep trying forever.
  DISPATCH_GIVE_UP_MINUTES: z.coerce.number().min(0).default(15),
  // A rider silent this long after accepting loses an order they have not picked up. 0 = never.
  REASSIGN_AFTER_SILENT_SECONDS: z.coerce.number().int().min(0).default(180),
  DISPATCH_CONCURRENCY: z.coerce.number().int().default(8),
  BATCHING_ENABLED: bool(true),
  BATCH_MAX_DETOUR_M: z.coerce.number().int().default(2500),
  BATCH_MAX_PICKUP_GAP_M: z.coerce.number().int().default(1500),
  BATCH_MAX_DELAY_MIN: z.coerce.number().default(12),
  SURGE_ENABLED: bool(true),
  SURGE_H3_RES: z.coerce.number().int().default(7),
  RATE_LIMIT_ENABLED: bool(true),
  AVG_SPEED_KMPH: z.coerce.number().default(22),
  // Used only when no road route is available. Median of real road / straight-line distance over
  // 1,196 trips in central Bengaluru is 1.54 (docs/performance-results.md).
  ROAD_FACTOR: z.coerce.number().default(1.5),
  // Self-hosted OSRM for real road distances and geometry; empty = estimates only.
  OSRM_URL: z.string().default('').transform((s) => s.replace(/\/$/, '')),
  ROUTING_TIMEOUT_MS: z.coerce.number().int().default(400),
  ROUTING_MAX_SNAP_M: z.coerce.number().int().default(500),
  PICKUP_OVERHEAD_MIN: z.coerce.number().default(3),
  LLM_PROVIDER: z.enum(['none', 'openai']).default('none'),
  LLM_BASE_URL: z.string().default('https://api.openai.com/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('gpt-4o-mini'),
  // Total time for one answer, tool rounds included; after it the rule-based answer is sent.
  LLM_TIMEOUT_MS: z.coerce.number().int().default(12_000),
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
