/** Test files run in parallel processes; each process has its own Postgres database and Redis DB. */
export const TEST_WORKERS = 3;
// 127.0.0.1, not localhost: Docker listens on IPv4 only, and an IPv6 attempt can, rarely, connect to itself and hang.
const db = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:55432/tomato_test';
const redis = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/5';
export const testEnv = (worker: number) => ({
  DATABASE_URL: `${db}_${worker}`,
  REDIS_URL: redis.replace(/\d+$/, (n) => String(Number(n) + worker - 1)),
});
