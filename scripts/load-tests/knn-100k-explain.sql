-- Nearest-rider query plan on 100,000 synthetic riders across Bengaluru.
-- Everything happens in a transaction that is rolled back, so no data is left behind.
-- Usage: psql "$DATABASE_URL" -f scripts/load-tests/knn-100k-explain.sql
begin;
create temp table bench_locations (
  rider_id  int primary key,
  location  geography(Point, 4326) not null,
  last_seen timestamptz not null,
  load      int not null,
  capacity  int not null
) on commit drop;
insert into bench_locations
select g,
       ST_SetSRID(ST_MakePoint(77.45 + random() * 0.35, 12.82 + random() * 0.30), 4326)::geography,
       clock_timestamp() - make_interval(secs => random() * 120),   -- ~half are stale (> 60 s)
       (random() * 2)::int, 2
from generate_series(1, 100000) g;
create index on bench_locations using gist (location);
analyze bench_locations;
set local jit = off;

-- Same shape as dispatchOrder(): bounded KNN, freshness and capacity filters, nearest 20.
explain (analyze, buffers, timing)
select rider_id, ST_Distance(location, p.pt) as distance_m
from bench_locations, (select ST_SetSRID(ST_MakePoint(77.5946, 12.9716), 4326)::geography as pt) p
where ST_DWithin(location, p.pt, 5000)
  and last_seen > clock_timestamp() - interval '60 seconds'
  and load < capacity
order by location <-> p.pt
limit 20;
rollback;
