import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool';

// Plain, ordered SQL migrations tracked in schema_migrations. Each file runs in
// its own transaction; an advisory lock stops two deploys migrating at once.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, '../../db/migrations'), join(here, '../db/migrations'), join(process.cwd(), 'db/migrations')];

export async function migrate(log = console.log) {
  const dir = candidates.find((d) => { try { readdirSync(d); return true; } catch { return false; } });
  if (!dir) throw new Error('migrations directory not found');
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(727274)');
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations(name) values ($1)', [file]);
        await client.query('COMMIT');
        log(`applied ${file}`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock(727274)').catch(() => undefined);
    client.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('migrate.ts')) {
  migrate().then(async () => {
    if (process.argv.includes('--seed')) { const { seed } = await import('./seed'); await seed(); }
    await pool.end();
  }).catch((e) => { console.error(e); process.exit(1); });
}
