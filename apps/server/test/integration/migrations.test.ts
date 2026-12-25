import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

// A database that has been in use since before the newest migrations: they must keep its data and its meaning.
const dir = join(__dirname, '../../db/migrations');
const OLD = ['001_init.sql', '002_routing.sql', '003_refresh_tokens.sql', '004_dispatch_waiting.sql', '005_google_sign_in.sql'];
const NAME = `tomato_test_upgrade_${process.pid}`;
const mainUrl = process.env.DATABASE_URL!;
const url = mainUrl.replace(/\/[^/]+$/, `/${NAME}`);
const admin = new pg.Client({ connectionString: mainUrl });
let db: pg.Client;

const ids = { customer: randomUUID(), restaurant: randomUUID(), fresh: randomUUID(), silent: randomUUID(), order: randomUUID() };
const run = async () => {
  vi.resetModules();
  process.env.DATABASE_URL = url;
  try {
    const { migrate } = await import('../../src/db/migrate');
    const { closePools } = await import('../../src/db/pool');
    const applied: string[] = [];
    await migrate((line: string) => applied.push(line)).finally(closePools);
    return applied;
  } finally { process.env.DATABASE_URL = mainUrl; }
};

beforeAll(async () => {
  await admin.connect();
  await admin.query(`create database ${NAME}`);
  db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query('create table schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  for (const f of OLD) {
    await db.query(readFileSync(join(dir, f), 'utf8'));
    await db.query('insert into schema_migrations(name) values ($1)', [f]);
  }
  await db.query(`insert into users(id, role, name) values ($1,'CUSTOMER','c'), ($2,'RESTAURANT','r'), ($3,'RIDER','a'), ($4,'RIDER','b')`, [ids.customer, ids.restaurant, ids.fresh, ids.silent]);
  await db.query('insert into customers(id) values ($1)', [ids.customer]);
  await db.query(`insert into restaurants(id, name, location) values ($1,'r',ST_SetSRID(ST_MakePoint(77.59,12.97),4326)::geography)`, [ids.restaurant]);
  await db.query('insert into riders(id) values ($1), ($2)', [ids.fresh, ids.silent]);
  await db.query(
    `insert into rider_locations(rider_id, location, recorded_at, last_seen)
     select r, ST_SetSRID(ST_MakePoint(77.59,12.97),4326)::geography, now() - s, now() - s
       from (values ($1::uuid, interval '5 seconds'), ($2::uuid, interval '3 days')) v(r, s)`, [ids.fresh, ids.silent]);
  await db.query(
    `insert into orders(id, customer_id, restaurant_id, subtotal, total, pickup_location, dropoff_location)
     select $1, $2, $3, 25000, 25000, location, location from restaurants`, [ids.order, ids.customer, ids.restaurant]);
  await db.query(`insert into outbox(topic, aggregate_id, payload, published_at) values ('order.created',$1,'{}',now()), ('order.status',$1,'{}',null)`, [ids.order]);
});

afterAll(async () => {
  await db?.end();
  await admin.query(`drop database if exists ${NAME} with (force)`);
  await admin.end();
});

test('an older database is upgraded in place, and nothing it holds is lost', async () => {
  const newer = readdirSync(dir).filter((f) => f.endsWith('.sql') && !OLD.includes(f)).sort();
  expect(newer.length).toBeGreaterThan(0);
  expect(await run()).toEqual(newer.map((f) => `applied ${f}`));

  expect((await db.query('select total::int, status, payment_status from orders where id=$1', [ids.order])).rows).toEqual([{ total: 25_000, status: 'PLACED', payment_status: 'PENDING' }]);
  // Riders keep the freshness they had: the upgrade must not bring someone silent for three days back online.
  const seen = (await db.query('select rider_id, position_at = last_seen same, position_at > now() - interval \'60 seconds\' fresh from rider_locations')).rows;
  expect(Object.fromEntries(seen.map((r) => [r.rider_id, [r.same, r.fresh]]))).toEqual({ [ids.fresh]: [true, true], [ids.silent]: [true, false] });
  // What was waiting to be published still waits, and is not taken for a failure.
  expect((await db.query('select topic, published_at is null waiting, failed_at, replays from outbox order by id')).rows).toEqual([
    { topic: 'order.created', waiting: false, failed_at: null, replays: 0 },
    { topic: 'order.status', waiting: true, failed_at: null, replays: 0 },
  ]);
});

test('running the migrations again changes nothing', async () => {
  expect(await run()).toEqual([]);
});

test('two deployments migrating at the same moment do not get in each other\'s way', async () => {
  await db.query(`delete from schema_migrations where name='008_history_indexes.sql'`);
  await db.query('drop index orders_created_idx, orders_updated_idx, dispatch_offers_responded_idx, rider_assignments_done_idx');
  vi.resetModules();
  process.env.DATABASE_URL = url;
  const applied: string[] = [];
  try {
    const { migrate } = await import('../../src/db/migrate');
    const { closePools } = await import('../../src/db/pool');
    await Promise.all([1, 2, 3].map(() => migrate((l: string) => applied.push(l)))).finally(closePools);
  } finally { process.env.DATABASE_URL = mainUrl; }
  expect(applied).toEqual(['applied 008_history_indexes.sql']);
});
