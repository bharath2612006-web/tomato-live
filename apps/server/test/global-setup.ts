import pg from 'pg';

/** Fresh tomato_test database with migrations applied, once per run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:55432/tomato_test';
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/tomato') });
  await admin.connect();
  await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname='tomato_test' and pid <> pg_backend_pid()`);
  await admin.query('drop database if exists tomato_test');
  await admin.query('create database tomato_test');
  await admin.end();
  process.env.DATABASE_URL = url;
  const { migrate } = await import('../src/db/migrate');
  await migrate(() => undefined);
  const { pool } = await import('../src/db/pool');
  await pool.end();
  const { Redis } = await import('ioredis');
  const r = new Redis(process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/5');
  await r.flushdb();
  r.disconnect();
}
