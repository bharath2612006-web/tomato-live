import pg from 'pg';
import { Redis } from 'ioredis';
import { TEST_WORKERS, testEnv } from './env';

/** Fresh databases with migrations applied, one per test process, once per run. */
export default async function setup() {
  const base = testEnv(1).DATABASE_URL;
  const admin = new pg.Client({ connectionString: base.replace(/\/[^/]+$/, '/tomato') });
  await admin.connect();
  const names = Array.from({ length: TEST_WORKERS }, (_, i) => testEnv(i + 1).DATABASE_URL.split('/').pop()!);
  if (names.some((n) => !/^tomato_test[a-z0-9_]*$/.test(n))) throw new Error('refusing to recreate a database not named tomato_test*');
  for (const n of names) {
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname=$1 and pid <> pg_backend_pid()`, [n]);
    await admin.query(`drop database if exists ${n}`);
  }
  await admin.query(`create database ${names[0]}`);
  Object.assign(process.env, testEnv(1));
  const { migrate } = await import('../src/db/migrate');
  await migrate(() => undefined);
  const { closePools } = await import('../src/db/pool');
  await closePools();
  for (const n of names.slice(1)) await admin.query(`create database ${n} template ${names[0]}`);
  await admin.end();
  for (let i = 1; i <= TEST_WORKERS; i++) {
    const r = new Redis(testEnv(i).REDIS_URL);
    await r.flushdb();
    r.disconnect();
  }
}
