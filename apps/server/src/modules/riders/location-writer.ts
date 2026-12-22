import { locationPool } from '../../db/pool';
import { config } from '../../config';
import { notFound, overloaded } from '../../lib/errors';
import { locationBatch, shedTotal } from '../../lib/metrics';

export type Fix = { lat: number; lng: number; heading: number | null; speed: number | null; accuracy: number | null; recordedAt: number };
export type Written = { applied: boolean; prevSeen: Date | null; lastSeen: Date };
type Waiter = { fix: Fix; resolve: (w: Written) => void; reject: (e: unknown) => void };

const MAX_BATCH = 500;
const MAX_FLUSHES = 2;

/**
 * Group commit for rider pings. An idle writer flushes at once, so a lone ping pays no extra
 * latency; while a flush is running, arriving pings gather and go out together in one
 * multi-row upsert. The caller is answered only after its ping is committed.
 */
const queue = new Map<string, Waiter[]>();
const writing = new Set<string>();
let queued = 0;
let flushes = 0;

export function writeLocation(riderId: string, fix: Fix): Promise<Written> {
  if (queued >= config.LOCATION_QUEUE_MAX) {
    shedTotal.inc({ reason: 'location_queue' });
    return Promise.reject(overloaded('Too many location updates are waiting. Send the next one as usual.'));
  }
  return new Promise((resolve, reject) => {
    const list = queue.get(riderId);
    if (list) list.push({ fix, resolve, reject }); else queue.set(riderId, [{ fix, resolve, reject }]);
    queued++;
    setImmediate(pump);
  });
}

function pump() {
  while (flushes < MAX_FLUSHES && queue.size) {
    const batch = new Map<string, Waiter[]>();
    for (const [id, waiters] of queue) {
      if (writing.has(id)) continue; // a rider is in at most one statement at a time
      batch.set(id, waiters);
      if (batch.size >= MAX_BATCH) break;
    }
    if (!batch.size) return;
    for (const [id, w] of batch) { queue.delete(id); writing.add(id); queued -= w.length; }
    flushes++;
    void flush(batch).finally(() => {
      flushes--;
      for (const id of batch.keys()) writing.delete(id);
      pump();
    });
  }
}

async function flush(batch: Map<string, Waiter[]>) {
  // Per rider only the newest fix (by device time) needs writing.
  const rows = [...batch].map(([id, ws]) => ({ id, fix: ws.reduce((a, b) => (b.fix.recordedAt >= a.fix.recordedAt ? b : a)).fix }));
  locationBatch.observe(rows.length);
  try {
    const r = await locationPool.query(
      // Joining riders skips deleted accounts instead of failing everyone's batch on the foreign key.
      // ORDER BY gives concurrent statements (other API instances) one lock order, so they cannot deadlock.
      `with input as (
         select t.* from unnest($1::uuid[], $2::float8[], $3::float8[], $4::real[], $5::real[], $6::real[], $7::timestamptz[])
           as t(rider_id, lng, lat, heading, speed, accuracy, recorded_at) join riders r on r.id = t.rider_id
       ), prev as (
         select l.rider_id, l.last_seen, l.recorded_at from rider_locations l join input i using (rider_id)
       ), up as (
         insert into rider_locations as cur (rider_id, location, heading, speed_mps, accuracy_m, recorded_at, last_seen)
         select rider_id, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, heading, speed, accuracy, recorded_at, clock_timestamp()
           from input order by rider_id
         on conflict (rider_id) do update set
           location    = case when excluded.recorded_at >= cur.recorded_at then excluded.location   else cur.location   end,
           heading     = case when excluded.recorded_at >= cur.recorded_at then excluded.heading    else cur.heading    end,
           speed_mps   = case when excluded.recorded_at >= cur.recorded_at then excluded.speed_mps  else cur.speed_mps  end,
           accuracy_m  = case when excluded.recorded_at >= cur.recorded_at then excluded.accuracy_m else cur.accuracy_m end,
           recorded_at = greatest(cur.recorded_at, excluded.recorded_at),
           last_seen   = excluded.last_seen
         returning rider_id, last_seen
       )
       select up.rider_id, up.last_seen, prev.last_seen prev_seen, prev.recorded_at prev_recorded from up left join prev using (rider_id)`,
      [rows.map((x) => x.id), rows.map((x) => x.fix.lng), rows.map((x) => x.fix.lat), rows.map((x) => x.fix.heading),
        rows.map((x) => x.fix.speed), rows.map((x) => x.fix.accuracy), rows.map((x) => new Date(x.fix.recordedAt))],
    );
    const done = new Map(r.rows.map((x) => [x.rider_id as string, x]));
    for (const [id, waiters] of batch) {
      const row = done.get(id);
      if (!row) { for (const w of waiters) w.reject(notFound('Rider')); continue; }
      // Answer each ping as if they had been written one by one, in arrival order.
      let newest = row.prev_recorded ? new Date(row.prev_recorded).getTime() : -Infinity;
      let prevSeen: Date | null = row.prev_seen;
      for (const w of waiters) {
        const applied = w.fix.recordedAt >= newest;
        if (applied) newest = w.fix.recordedAt;
        w.resolve({ applied, prevSeen, lastSeen: row.last_seen });
        prevSeen = row.last_seen;
      }
    }
  } catch (err) {
    for (const ws of batch.values()) for (const w of ws) w.reject(err);
  }
}
