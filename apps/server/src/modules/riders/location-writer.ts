import { fixSql } from '../dispatch/eligibility';
import { locationPool } from '../../db/pool';
import { config } from '../../config';
import { notFound, overloaded } from '../../lib/errors';
import { locationBatch, shedTotal } from '../../lib/metrics';

/** recordedAt: device time, held to at most a few seconds in the future. deviceTime: the same clock as sent. */
export type Fix = { lat: number; lng: number; heading: number | null; speed: number | null; accuracy: number | null; recordedAt: number; deviceTime: number };
export type Written = {
  applied: boolean;            // this position is (or, within one batch, briefly was) the stored one
  newFix: boolean;             // the stored position was renewed, not just repeated
  prevSeen: Date | null; prevPositionAt: Date | null;
  lastSeen: Date; positionAt: Date;
  available: boolean;          // the rider's own online switch
  seq: number;                 // grows with every new position of a rider, on all API instances (database clock, in us)
};
type Waiter = { fix: Fix; resolve: (w: Written) => void; reject: (e: unknown) => void };

const MAX_BATCH = 500;
const MAX_FLUSHES = 2;

const CLOCK_CHANGE_MS = 60_000;
/**
 * Is fix `a` newer than `b`? By device time; when the device clock runs ahead, recordedAt is only our arrival time,
 * so the clock as sent decides, unless it jumped back so far that it must have been corrected. Same rule as NEWER.
 */
const newer = (a: Fix, b: { recordedAt: number; deviceTime: number }) =>
  a.recordedAt >= b.recordedAt && !(a.deviceTime > a.recordedAt && a.deviceTime < b.deviceTime && b.deviceTime - a.deviceTime < CLOCK_CHANGE_MS);
// The position a rider was created with has no device time: the first real fix always replaces it.
const NEWER = `(cur.device_time is null or (excluded.recorded_at >= cur.recorded_at
  and not (excluded.device_time > excluded.recorded_at and excluded.device_time < cur.device_time and cur.device_time - excluded.device_time < interval '1 minute')))`;
// Not the same reading sent again. A stopped clock with a changed position still counts as new.
const RENEWED = `(${NEWER} and (cur.device_time is distinct from excluded.device_time or cur.location::geometry <> excluded.location::geometry))`;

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
  // Per rider only the newest fix needs writing.
  const rows = [...batch].map(([id, ws]) => ({ id, fix: ws.reduce((a, b) => (newer(b.fix, a.fix) ? b : a)).fix }));
  locationBatch.observe(rows.length);
  try {
    const r = await locationPool.query(
      // Joining riders skips deleted accounts instead of failing everyone's batch on the foreign key.
      // `prev` locks the rows first, so it and the answer describe the row as other API instances left it, not
      // as it was when this statement began. ORDER BY gives concurrent statements one lock order: no deadlocks.
      `with input as materialized (
         select t.rider_id, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography pt, heading, speed, accuracy, recorded_at, device_time, r.status
           from unnest($1::uuid[], $2::float8[], $3::float8[], $4::real[], $5::real[], $6::real[], $7::timestamptz[], $8::timestamptz[])
             as t(rider_id, lng, lat, heading, speed, accuracy, recorded_at, device_time) join riders r on r.id = t.rider_id
       ), prev as materialized (
         select l.rider_id, l.last_seen, l.position_at, l.recorded_at, l.device_time
           from rider_locations l where l.rider_id in (select rider_id from input) order by l.rider_id for no key update
       ), up as (
         insert into rider_locations as cur (rider_id, location, heading, speed_mps, accuracy_m, recorded_at, device_time, last_seen, position_at)
         select i.rider_id, pt, heading, speed, accuracy, i.recorded_at, i.device_time, clock_timestamp(), clock_timestamp()
           from input i left join prev on prev.rider_id = i.rider_id order by i.rider_id
         on conflict (rider_id) do update set
           location    = case when ${NEWER} then excluded.location    else cur.location    end,
           heading     = case when ${NEWER} then excluded.heading     else cur.heading     end,
           speed_mps   = case when ${NEWER} then excluded.speed_mps   else cur.speed_mps   end,
           accuracy_m  = case when ${NEWER} then excluded.accuracy_m  else cur.accuracy_m  end,
           recorded_at = case when ${NEWER} then excluded.recorded_at else cur.recorded_at end,
           device_time = case when ${NEWER} then excluded.device_time else cur.device_time end,
           last_seen   = greatest(cur.last_seen, clock_timestamp()),
           position_at = case when ${RENEWED} then greatest(cur.position_at, clock_timestamp()) else cur.position_at end
         returning cur.*
       )
       select up.rider_id, up.last_seen, up.position_at, ${fixSql('up')} seq, i.status = 'ONLINE' available,
              up.recorded_at = i.recorded_at and up.device_time = i.device_time and up.location::geometry = i.pt::geometry applied,
              prev.last_seen prev_seen, prev.position_at prev_position_at, prev.recorded_at prev_recorded, prev.device_time prev_device
         from up join input i using (rider_id) left join prev using (rider_id)`,
      [rows.map((x) => x.id), rows.map((x) => x.fix.lng), rows.map((x) => x.fix.lat), rows.map((x) => x.fix.heading),
        rows.map((x) => x.fix.speed), rows.map((x) => x.fix.accuracy), rows.map((x) => new Date(x.fix.recordedAt)), rows.map((x) => new Date(x.fix.deviceTime))],
    );
    const done = new Map(r.rows.map((x) => [x.rider_id as string, x]));
    for (const [id, waiters] of batch) {
      const row = done.get(id);
      if (!row) { for (const w of waiters) w.reject(notFound('Rider')); continue; }
      // Answer each ping as if they had been written one by one, in arrival order.
      let state = row.prev_device ? { recordedAt: row.prev_recorded.getTime() as number, deviceTime: row.prev_device.getTime() as number } : null;
      let prevSeen: Date | null = row.prev_seen, prevPositionAt: Date | null = row.prev_position_at;
      const newFix = row.applied && (!prevPositionAt || row.position_at > prevPositionAt);
      for (const w of waiters) {
        const applied = row.applied && (!state || newer(w.fix, state));
        if (applied) state = w.fix;
        w.resolve({ applied, newFix, prevSeen, prevPositionAt, lastSeen: row.last_seen, positionAt: row.position_at, available: row.available, seq: row.seq });
        prevSeen = row.last_seen; prevPositionAt = row.position_at;
      }
    }
  } catch (err) {
    for (const ws of batch.values()) for (const w of ws) w.reject(err);
  }
}
