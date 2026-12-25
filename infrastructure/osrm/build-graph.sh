#!/usr/bin/env bash
# Turn the road extract into an OSRM routing graph (MLD). Rerun after fetch-roads.sh.
# OSRM's car profile looks for the fastest road, which often means a longer way over a big one. Riders get the
# shortest way instead: the same profile, with metres as the weight.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p data; cd data
IMG=ghcr.io/project-osrm/osrm-backend:v6.0.0
BUILT=shortest.built # a graph from before this file existed looked for the fastest road
[ -f bengaluru-roads.osrm.mldgr ] && [ -f "$BUILT" ] && { echo "graph already built"; exit 0; }
docker run --rm -v "$PWD:/data" --entrypoint sh "$IMG" -ec "
  sed \"s/weight_name  *= 'routability'/weight_name = 'distance'/\" /opt/car.lua > /opt/shortest.lua
  grep -q \"weight_name = 'distance'\" /opt/shortest.lua
  osrm-extract -t 4 -p /opt/shortest.lua /data/bengaluru-roads.osm
  osrm-partition -t 4 /data/bengaluru-roads.osrm
  osrm-customize -t 4 /data/bengaluru-roads.osrm"
touch "$BUILT"
echo "graph built. If the routing server is already running: docker compose --profile routing restart osrm api worker"
ls -lh | tail -30
