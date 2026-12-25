import { z } from 'zod';

const YES = ['1', 'true', 'yes', 'on'], NO = ['0', 'false', 'no', 'off'];
const bool = (def: boolean) => z.preprocess((v) => {
  const s = v === undefined ? String(def) : String(v).trim().toLowerCase();
  return YES.includes(s) ? true : NO.includes(s) ? false : v;
}, z.boolean({ error: 'use true or false' }));

/** Published in the brief: anyone can sign events with it. Only for deployments that hold nothing but evaluation data. */
const EVAL_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
/** The JWT secrets in this repository (config defaults, .env.example, .env.docker). */
const PUBLISHED_JWT_SECRET = /^(dev|local|test)-|-only-|change-me/i;

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(4100),
  HOST: z.string().default('127.0.0.1'), // local-only by default; containers set HOST=0.0.0.0
  PUBLIC_API_URL: z.string().default('http://localhost:4100'),
  DATABASE_URL: z.string().default('postgres://tomato:tomato@localhost:55432/tomato'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).default(30),
  // Rider pings get their own small pool so they can never starve orders, payments or accepts.
  LOCATION_POOL_MAX: z.coerce.number().int().min(1).default(4),
  // How long a request may wait for a database connection before it is answered 503 + Retry-After.
  DATABASE_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(1).default(5000),
  // Shed low-priority reads (polling, dashboards) once this many requests queue for a connection.
  SHED_READS_AT_WAITING: z.coerce.number().int().min(1).default(60),
  // Unwritten pings held in memory before new ones are answered 503.
  LOCATION_QUEUE_MAX: z.coerce.number().int().min(1).default(5000),
  REDIS_URL: z.string().default('redis://localhost:56379'),
  JWT_SECRET: z.string().min(16).default('dev-only-jwt-secret-change-me-please'),
  JWT_TTL_SECONDS: z.coerce.number().int().min(1).default(15 * 60), // access tokens; browsers renew them silently
  REFRESH_IDLE_TTL_SECONDS: z.coerce.number().int().min(1).default(7 * 86_400),
  REFRESH_MAX_TTL_SECONDS: z.coerce.number().int().min(1).default(30 * 86_400),
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).default(10),
  // 'Lax' while web and API share a site (localhost, or app.example.com + api.example.com); 'None' otherwise.
  COOKIE_SAMESITE: z.enum(['Lax', 'Strict', 'None']).default('Lax'),
  COOKIE_SECURE: bool(false),
  // Google sign-in is off until a web client id is set. The id is public; no client secret is needed.
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  GOOGLE_JWKS_URL: z.url().default('https://www.googleapis.com/oauth2/v3/certs'),
  EVAL_TOKEN_TTL_SECONDS: z.coerce.number().int().min(1).default(48 * 3600),
  // Trust X-Forwarded-For only behind a known proxy: 'false' (default), 'true', a hop count, or an IP/CIDR list.
  TRUST_PROXY: z.string().default('false'),
  CORS_ORIGINS: z.string().default('http://localhost:3200,http://127.0.0.1:3200'),
  ENABLE_EVAL_ENDPOINTS: bool(false),
  ENABLE_DEMO_FEATURES: bool(false),
  WEBHOOK_SECRET: z.string().min(16).default(EVAL_WEBHOOK_SECRET),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),
  IDEMPOTENCY_KEY_REQUIRED: bool(true),
  OFFER_TTL_SECONDS: z.coerce.number().int().min(5).default(30),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().min(1).default(60),
  DISPATCH_RADIUS_M: z.coerce.number().int().min(1).default(5000),
  DISPATCH_MAX_RADIUS_M: z.coerce.number().int().min(1).default(9000),
  DISPATCH_RETRY_BASE_MS: z.coerce.number().int().min(1).default(2000),
  DISPATCH_RETRY_MAX_MS: z.coerce.number().int().min(1).default(20000),
  // An order that has looked for a rider this long is cancelled and refunded. 0 = keep trying forever.
  DISPATCH_GIVE_UP_MINUTES: z.coerce.number().min(0).default(15),
  // A rider silent this long after accepting loses an order they have not picked up. 0 = never.
  REASSIGN_AFTER_SILENT_SECONDS: z.coerce.number().int().min(0).default(180),
  DISPATCH_CONCURRENCY: z.coerce.number().int().min(1).default(8),
  BATCHING_ENABLED: bool(true),
  BATCH_MAX_DETOUR_M: z.coerce.number().int().min(1).default(2500),
  BATCH_MAX_PICKUP_GAP_M: z.coerce.number().int().min(1).default(1500),
  BATCH_MAX_DELAY_MIN: z.coerce.number().min(0).default(12),
  SURGE_ENABLED: bool(true),
  SURGE_H3_RES: z.coerce.number().int().min(1).max(15).default(7),
  RATE_LIMIT_ENABLED: bool(true),
  // Open live streams per API process: for one account (an evaluator may watch 300 orders as one customer), and in total.
  SSE_MAX_PER_USER: z.coerce.number().int().min(1).default(500),
  SSE_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(10_000),
  AVG_SPEED_KMPH: z.coerce.number().min(1).default(22),
  // Used only when no road route is available. Median of real road / straight-line distance over
  // 1,196 trips in central Bengaluru is 1.54 (docs/performance-results.md).
  ROAD_FACTOR: z.coerce.number().min(1).default(1.5),
  // Self-hosted OSRM for real road distances and geometry; empty = estimates only.
  OSRM_URL: z.string().default('').transform((s) => s.replace(/\/$/, '')),
  ROUTING_TIMEOUT_MS: z.coerce.number().int().min(1).default(400),
  ROUTING_MAX_SNAP_M: z.coerce.number().int().min(1).default(500),
  PICKUP_OVERHEAD_MIN: z.coerce.number().min(0).default(3),
  LLM_PROVIDER: z.enum(['none', 'openai']).default('none'),
  LLM_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.openai.com/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('gpt-4o-mini'),
  // Total time for one answer, tool rounds included; after it the rule-based answer is sent.
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(12_000),
  // Questions a day that may use the model, for all customers together: a cap on its cost. After it, rules answer.
  LLM_DAILY_LIMIT: z.coerce.number().int().min(0).default(1000),
  METRICS_TOKEN: z.string().default(''),
  LOG_LEVEL: z.string().default('info'),
  API_URL: z.string().default('http://localhost:4100'),
  MOCK_PAYMENTS_ENABLED: bool(true), // in real production: off unless set, and refused if set
});

export type Config = z.infer<typeof schema>;

const LOCAL = /^(localhost|127\.|\[?::1|0\.0\.0\.0|.*\.localhost$)/;
const isLocalUrl = (url: string) => URL.canParse(url) && LOCAL.test(new URL(url).hostname);

/**
 * Four environments: local development and tests (no NODE_ENV=production), public evaluation (production build with
 * ENABLE_EVAL_ENDPOINTS or ENABLE_DEMO_FEATURES), and real production (neither). Real production refuses every
 * development default; nothing on a public address may use a JWT secret that can be read in this repository.
 */
export function loadConfig(raw: Record<string, string | undefined>): Config {
  // `NAME=` in an env file means "not set". Without this it would be read as 0 or as an empty secret.
  const env = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = schema.safeParse(env);
  // Config is validated at startup; fail fast with readable messages, which never contain a value.
  const fail = (problems: string[]): never => { throw new Error(`Invalid configuration: ${problems.join('; ')}`); };
  if (!parsed.success) return fail(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  const c = parsed.data;
  const problems: string[] = [];
  const isPublic = !isLocalUrl(c.PUBLIC_API_URL);
  if (PUBLISHED_JWT_SECRET.test(c.JWT_SECRET) && (isPublic || (c.NODE_ENV === 'production' && !env.JWT_SECRET)))
    problems.push('JWT_SECRET must be set to a private value (openssl rand -hex 32); this one is published in the repository');
  if (c.DISPATCH_MAX_RADIUS_M < c.DISPATCH_RADIUS_M) problems.push('DISPATCH_MAX_RADIUS_M must not be smaller than DISPATCH_RADIUS_M');
  if (c.NODE_ENV === 'production' && !c.ENABLE_EVAL_ENDPOINTS && !c.ENABLE_DEMO_FEATURES) {
    for (const k of ['DATABASE_URL', 'REDIS_URL'] as const) if (!env[k]) problems.push(`${k} must be set in production`);
    if (c.WEBHOOK_SECRET === EVAL_WEBHOOK_SECRET) problems.push('WEBHOOK_SECRET must be your payment provider\'s; the evaluation secret is public');
    if (!env.MOCK_PAYMENTS_ENABLED) c.MOCK_PAYMENTS_ENABLED = false;
    else if (c.MOCK_PAYMENTS_ENABLED) problems.push('MOCK_PAYMENTS_ENABLED lets customers mark their own orders as paid');
    if (!c.COOKIE_SECURE) problems.push('COOKIE_SECURE must be true in production (HTTPS)');
    if (c.CORS_ORIGINS.split(',').some((o) => o.trim() === '*' || isLocalUrl(o.trim()))) problems.push('CORS_ORIGINS must list only the address of the web app');
  }
  return problems.length ? fail(problems) : c;
}

/** Settings that work but are probably not what was meant. Logged at startup. */
export function configWarnings(c: Config) {
  const out: string[] = [];
  if (c.LLM_PROVIDER !== 'none' && !c.LLM_API_KEY && !isLocalUrl(c.LLM_BASE_URL) && !c.LLM_BASE_URL.includes('11434')) out.push('LLM_PROVIDER is set but LLM_API_KEY is empty: support answers without a language model');
  if (c.NODE_ENV === 'production') {
    if (PUBLISHED_JWT_SECRET.test(c.JWT_SECRET)) out.push('JWT_SECRET is published in the repository: keep this deployment off the network');
    if (!isLocalUrl(c.PUBLIC_API_URL) && !c.METRICS_TOKEN) out.push('METRICS_TOKEN is empty: /metrics is readable by anyone');
    if (!isLocalUrl(c.PUBLIC_API_URL) && c.TRUST_PROXY === 'false') out.push('TRUST_PROXY is false: behind a load balancer all clients share one address for per-IP limits');
  }
  return out;
}

export const config = loadConfig(process.env);
