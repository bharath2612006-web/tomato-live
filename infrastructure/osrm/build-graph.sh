#!/usr/bin/env bash
# Turn the road extract into an OSRM routing graph (MLD). Rerun after fetch-roads.sh.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p data; cd data
IMG=ghcr.io/project-osrm/osrm-backend:v6.0.0
run() { docker run --rm -v "$PWD:/data" "$IMG" "$@"; }
[ -f bengaluru-roads.osrm.mldgr ] && { echo "graph already built"; exit 0; }
run osrm-extract -t 4 -p /opt/car.lua /data/bengaluru-roads.osm
run osrm-partition -t 4 /data/bengaluru-roads.osrm
run osrm-customize -t 4 /data/bengaluru-roads.osrm
ls -lh | tail -30
