#!/usr/bin/env bash
# Several API and worker instances behind a balancer, on one machine.
#   scripts/load-tests/multi-instance.sh checks    cross-instance checks (~20 s)
#   scripts/load-tests/multi-instance.sh eval      100 riders / 300 orders through the balancer
#   scripts/load-tests/multi-instance.sh failover  the same, killing one worker and one API instance mid-run
#   scripts/load-tests/multi-instance.sh down      back to the normal single-instance app
# INSTANCES=1 runs the same setup with one of each, for comparison. Every run gets a fresh database
# (tomato_bench) and Redis DB 9, so runs cannot affect each other or your data.
set -euo pipefail
cd "$(dirname "$0")/../.."
export INSTANCES=${INSTANCES:-2}
export MULTI_DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato_bench MULTI_REDIS_URL=redis://redis:6379/9
DC=(docker compose -f docker-compose.yml -f docker-compose.multi.yml --profile app)
up() {
  "${DC[@]}" rm -sf balancer api worker >/dev/null 2>&1
  docker exec tomato-live-postgres-1 psql -qU tomato -c 'drop database if exists tomato_bench with (force)' -c 'create database tomato_bench' 2>/dev/null
  docker exec tomato-live-redis-1 redis-cli -n 9 flushdb >/dev/null
  "${DC[@]}" run --rm --no-deps -e DATABASE_URL="$MULTI_DATABASE_URL" migrate 2>&1 | grep -i error || true
  docker exec tomato-live-postgres-1 psql -qU tomato -d tomato_bench -c 'analyze'
  "${DC[@]}" up -d --no-build --no-deps api worker balancer 2>&1 | grep -iE "error" || true
  until [ "$(curl -s localhost:4100/__balancer | grep -o '"up":true' | wc -l | tr -d ' ')" = "$INSTANCES" ]; do sleep 0.5; done; sleep 2
}
SIM=
trap '[ -n "$SIM" ] && kill "$SIM" 2>/dev/null || true' EXIT
sim() { (cd apps/server && exec node --import tsx --env-file-if-exists=../../.env ../../scripts/simulator/cli.ts --preset eval) & SIM=$!; }
finish() { local ok=0; wait "$SIM" || ok=$?; SIM=; curl -s localhost:4100/__balancer; echo; return $ok; }
case "${1:-checks}" in
  checks) up; docker run --rm --network tomato-live_default --env-file .env.docker -v "$PWD/scripts/load-tests/multi-checks.mjs:/checks.mjs:ro" tomato-live-server node /checks.mjs ;;
  eval) up; sim; finish ;;
  failover)
    up; sim
    # SIGKILL: no clean shutdown, no released locks, no finished jobs.
    sleep 40; docker kill tomato-live-worker-1 >/dev/null; echo ">>> killed worker 1"
    sleep 25; docker kill tomato-live-api-2 >/dev/null; echo ">>> killed api 2"
    sleep 25; docker start tomato-live-worker-1 tomato-live-api-2 >/dev/null; echo ">>> restarted both"
    finish ;;
  down) "${DC[@]}" rm -sf balancer api worker >/dev/null 2>&1; docker compose --profile app up -d --no-build 2>&1 | grep -iE "error" || true ;;
esac
