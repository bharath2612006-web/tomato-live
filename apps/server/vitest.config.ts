import { defineConfig } from 'vitest/config';
import { TEST_WORKERS } from './test/env';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/worker-setup.ts'],
    pool: 'forks',
    maxWorkers: TEST_WORKERS,
    minWorkers: 1,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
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
