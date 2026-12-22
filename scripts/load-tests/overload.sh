#!/usr/bin/env bash
# Overload test on CPU-starved containers. Uses its own database (tomato_bench) and Redis DB 9.
#   scripts/load-tests/overload.sh <image>      e.g. tomato-live-api:latest
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE=${1:-tomato-live-api:latest}
PG_CPUS=${PG_CPUS:-0.6} API_CPUS=${API_CPUS:-0.8} WORKER_CPUS=${WORKER_CPUS:-0.4}
PG=tomato-live-postgres-1
cleanup() { docker rm -f tomato-bench-api tomato-bench-worker >/dev/null 2>&1 || true; docker update --cpus 0 $PG >/dev/null; }
trap cleanup EXIT; cleanup
docker exec $PG psql -qU tomato -c 'drop database if exists tomato_bench with (force)' -c 'create database tomato_bench'
docker exec tomato-live-redis-1 redis-cli -n 9 flushdb >/dev/null
RUN=(--network tomato-live_default --env-file .env.docker -e DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato_bench -e REDIS_URL=redis://redis:6379/9)
docker run --rm "${RUN[@]}" "$IMAGE" node dist/migrate.js >/dev/null
docker update --cpus "$PG_CPUS" $PG >/dev/null
docker run -d --name tomato-bench-api "${RUN[@]}" --cpus "$API_CPUS" -p 127.0.0.1:4180:4100 "$IMAGE" node dist/api.js >/dev/null
docker run -d --name tomato-bench-worker "${RUN[@]}" --cpus "$WORKER_CPUS" "$IMAGE" node dist/worker.js >/dev/null
until curl -fs localhost:4180/health/ready >/dev/null; do sleep 0.5; done; sleep 3
API_URL=http://localhost:4180 DATABASE_URL=postgres://tomato:tomato@localhost:55432/tomato_bench node scripts/load-tests/overload.mjs || { docker logs --tail 20 tomato-bench-api; exit 1; }
echo "invariant violations: $(docker exec $PG psql -tAU tomato -d tomato_bench -c "select (select count(*) from (select order_id from rider_assignments where status in ('ACTIVE','COMPLETED') group by 1 having count(*)>1) x) + (select count(*) from riders r where load <> (select count(*) from dispatch_offers d where d.rider_id=r.id and d.status='PENDING') + (select count(*) from rider_assignments a where a.rider_id=r.id and a.status='ACTIVE'))")"
