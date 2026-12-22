import { testEnv } from './env';
// Runs before the test file imports src/config, which reads the environment once.
Object.assign(process.env, testEnv(Number(process.env.VITEST_POOL_ID ?? 1)));
