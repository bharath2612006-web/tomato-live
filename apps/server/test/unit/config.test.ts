import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config';

const own = { JWT_SECRET: 'b3f1c0a96d4e4f0fa1c27e58d0f3a9b7c6e5d4f3', WEBHOOK_SECRET: 'whsec_3f0b8a71c2d94e6f' };
const production = {
  NODE_ENV: 'production', ...own, COOKIE_SECURE: 'true', PUBLIC_API_URL: 'https://api.example.com', CORS_ORIGINS: 'https://app.example.com',
  DATABASE_URL: 'postgres://u:p@db/tomato', REDIS_URL: 'redis://cache:6379',
};
const evaluation = { ...production, ENABLE_EVAL_ENDPOINTS: 'true', WEBHOOK_SECRET: 'whsec_aiopen_r2_test' };
const load = (env: Record<string, string | undefined>) => loadConfig(env);

describe('configuration', () => {
  it('local development needs no settings at all', () => {
    expect(load({})).toMatchObject({ NODE_ENV: 'development', OFFER_TTL_SECONDS: 30, RIDER_OFFLINE_AFTER_SECONDS: 60 });
  });

  it('a variable left blank means its default, not zero', () => {
    expect(load({ RIDER_OFFLINE_AFTER_SECONDS: '', OFFER_TTL_SECONDS: ' ', LLM_BASE_URL: '', WEBHOOK_SECRET: '' }))
      .toMatchObject({ RIDER_OFFLINE_AFTER_SECONDS: 60, OFFER_TTL_SECONDS: 30, LLM_BASE_URL: 'https://api.openai.com/v1', WEBHOOK_SECRET: 'whsec_aiopen_r2_test' });
  });

  it('refuses values that cannot be meant, naming the variable and never its value', () => {
    for (const [k, v] of Object.entries({ RATE_LIMIT_ENABLED: 'ture', RIDER_OFFLINE_AFTER_SECONDS: '0', WEBHOOK_TOLERANCE_SECONDS: '-5', DATABASE_POOL_MAX: '0', LLM_BASE_URL: 'not a url', LLM_TIMEOUT_MS: '5', DISPATCH_RADIUS_M: 'far' }))
      expect(() => load({ [k]: v }), k).toThrow(k);
    try { load({ JWT_SECRET: 'tooshort-secret' }); expect.unreachable(); } catch (e: any) { expect(e.message).toContain('JWT_SECRET'); expect(e.message).not.toContain('tooshort'); }
    expect(() => load({ DISPATCH_RADIUS_M: '9500' })).toThrow('DISPATCH_MAX_RADIUS_M');
  });

  it('booleans accept the usual spellings', () => {
    for (const v of ['1', 'true', 'YES', 'on', ' True ']) expect(load({ SURGE_ENABLED: v }).SURGE_ENABLED).toBe(true);
    for (const v of ['0', 'false', 'No', 'off']) expect(load({ SURGE_ENABLED: v }).SURGE_ENABLED).toBe(false);
  });

  it('the public evaluation environment works with the settings the brief requires', () => {
    expect(load({ ...evaluation, OFFER_TTL_SECONDS: '30', RIDER_OFFLINE_AFTER_SECONDS: '60', BATCHING_ENABLED: 'true', SURGE_ENABLED: 'true', RATE_LIMIT_ENABLED: 'true' }))
      .toMatchObject({ ENABLE_EVAL_ENDPOINTS: true, WEBHOOK_SECRET: 'whsec_aiopen_r2_test', OFFER_TTL_SECONDS: 30, RIDER_OFFLINE_AFTER_SECONDS: 60 });
  });

  it('never signs tokens with a secret from this repository on a public address', () => {
    for (const JWT_SECRET of [undefined, 'dev-only-jwt-secret-change-me-please', 'local-docker-only-0123456789-0123456789'])
      for (const env of [evaluation, production, { PUBLIC_API_URL: 'https://api.example.com' }])
        expect(() => load({ ...env, JWT_SECRET })).toThrow('JWT_SECRET');
    // The Compose stack is production-built but only reachable from this computer.
    expect(load({ ...evaluation, PUBLIC_API_URL: 'http://localhost:4100', JWT_SECRET: 'local-docker-only-0123456789-0123456789' }).NODE_ENV).toBe('production');
  });

  it('real production refuses every development default, all at once', () => {
    expect(load(production)).toMatchObject({ MOCK_PAYMENTS_ENABLED: false, ENABLE_EVAL_ENDPOINTS: false });
    const { DATABASE_URL, REDIS_URL, WEBHOOK_SECRET, COOKIE_SECURE, CORS_ORIGINS, ...rest } = production;
    let message = '';
    try { load({ ...rest, MOCK_PAYMENTS_ENABLED: 'true' }); } catch (e: any) { message = e.message; }
    for (const k of ['DATABASE_URL', 'REDIS_URL', 'WEBHOOK_SECRET', 'COOKIE_SECURE', 'CORS_ORIGINS', 'MOCK_PAYMENTS_ENABLED']) expect(message).toContain(k);
    expect(() => load({ ...production, WEBHOOK_SECRET: 'whsec_aiopen_r2_test' })).toThrow('WEBHOOK_SECRET');
  });
});
