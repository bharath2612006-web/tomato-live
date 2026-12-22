#!/usr/bin/env bash
# Overload test on CPU-starved containers. Runs its own throw-away PostgreSQL, so the limit never touches the app's
# ("docker update --cpus 0" does NOT lift a limit), and uses Redis DB 9.
#   scripts/load-tests/overload.sh <image>      e.g. tomato-live-server:latest
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE=${1:-tomato-live-server:latest}
PG_CPUS=${PG_CPUS:-0.6} API_CPUS=${API_CPUS:-0.8} WORKER_CPUS=${WORKER_CPUS:-0.4}
PG=tomato-bench-postgres
cleanup() { docker rm -fv tomato-bench-api tomato-bench-worker $PG >/dev/null 2>&1 || true; }
trap cleanup EXIT; cleanup
docker run -d --name $PG --network tomato-live_default -p 127.0.0.1:55433:5432 -e POSTGRES_USER=tomato -e POSTGRES_PASSWORD=tomato -e POSTGRES_DB=tomato_bench \
  imresamu/postgis:17-3.5-alpine postgres -c max_connections=200 -c shared_buffers=256MB -c jit=off >/dev/null
until docker exec $PG psql -h 127.0.0.1 -qU tomato -d tomato_bench -c 'select 1' >/dev/null 2>&1; do sleep 0.5; done
docker exec tomato-live-redis-1 redis-cli -n 9 flushdb >/dev/null
RUN=(--network tomato-live_default --env-file .env.docker -e DATABASE_URL=postgres://tomato:tomato@$PG:5432/tomato_bench -e REDIS_URL=redis://redis:6379/9)
docker run --rm "${RUN[@]}" "$IMAGE" node dist/migrate.js >/dev/null
docker update --cpus "$PG_CPUS" $PG >/dev/null
docker run -d --name tomato-bench-api "${RUN[@]}" --cpus "$API_CPUS" -p 127.0.0.1:4180:4100 "$IMAGE" node dist/api.js >/dev/null
docker run -d --name tomato-bench-worker "${RUN[@]}" --cpus "$WORKER_CPUS" "$IMAGE" node dist/worker.js >/dev/null
until curl -fs localhost:4180/health/ready >/dev/null; do sleep 0.5; done; sleep 3
API_URL=http://localhost:4180 DATABASE_URL=postgres://tomato:tomato@localhost:55433/tomato_bench node scripts/load-tests/overload.mjs || { docker logs --tail 20 tomato-bench-api; exit 1; }
echo "invariant violations: $(docker exec $PG psql -tAU tomato -d tomato_bench -c "select (select count(*) from (select order_id from rider_assignments where status in ('ACTIVE','COMPLETED') group by 1 having count(*)>1) x) + (select count(*) from riders r where load <> (select count(*) from dispatch_offers d where d.rider_id=r.id and d.status='PENDING') + (select count(*) from rider_assignments a where a.rider_id=r.id and a.status='ACTIVE'))")"
