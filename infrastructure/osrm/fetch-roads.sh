#!/usr/bin/env bash
# Download the drivable road network around Bengaluru from OpenStreetMap (Overpass API).
# Data (c) OpenStreetMap contributors, ODbL. Output: infrastructure/osrm/data/bengaluru-roads.osm
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p data; cd data
BBOX="${ROUTING_BBOX:-12.80,77.44,13.14,77.80}"   # south,west,north,east
OUT=bengaluru-roads.osm
[ -s "$OUT" ] && { echo "$OUT already present"; exit 0; }
curl -fsS --compressed --max-time 600 -A "road-extract-script" -o "$OUT.part" --data-urlencode "data=
[out:xml][timeout:300][maxsize:1073741824];
way[highway~\"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)\$\"]($BBOX)->.w;
(.w; node(w.w); rel(bw.w)[type=restriction];);
out body;" "${OVERPASS_URL:-https://overpass-api.de/api/interpreter}"
grep -q '</osm>' <(tail -c 200 "$OUT.part") || { echo "incomplete download" >&2; exit 1; }
if grep -q '<remark>' "$OUT.part"; then grep '<remark>' "$OUT.part" >&2; exit 1; fi
mv "$OUT.part" "$OUT"; ls -lh "$OUT"
