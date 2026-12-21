import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:55432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/5',
      ENABLE_EVAL_ENDPOINTS: 'true',
      MOCK_PAYMENTS_ENABLED: 'false',
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      LOG_LEVEL: 'silent',
      JWT_SECRET: 'test-secret-test-secret-test-secret',
      DATABASE_POOL_MAX: '40',
      LLM_PROVIDER: 'none',
    },
  },
});
