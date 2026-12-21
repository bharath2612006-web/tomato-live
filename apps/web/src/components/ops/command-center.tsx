"use client";

import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { Expand, Layers as LayersIcon, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/shell/app-shell";
import { LiveDot, ORDER_STATUSES, STATUS_LABEL } from "@/components/common/status";
import { Metric } from "@/components/common/metric";
import { Interpolator, MapCanvas, fitTo, useMap } from "@/components/map/map-canvas";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { fromOutbox, fromStream, type FeedEvent } from "@/lib/events";
import { duration } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { DetailPanel } from "./detail-panel";
import { EventFeed } from "./event-feed";
import { OpsMapLayers } from "./ops-map";
import { DEFAULT_LAYERS, type Layers, type MapData, type Selection } from "./types";

const SCOPES = [
  { id: "all", label: "All" },
  { id: "real", label: "Demo" },
  { id: "sim", label: "Simulation" },
  { id: "eval", label: "Eval" },
] as const;

export function CommandCenter() {
  const token = useRoleSession("ADMIN").session!.token;
  const [scope, setScope] = useState<string>("all");
  const [layers, setLayers] = useState<Layers>(DEFAULT_LAYERS);
  const [statuses, setStatuses] = useState<Set<string>>(new Set(ORDER_STATUSES));
  const [selection, setSelection] = useState<Selection>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedEvent[]>([]);
  const [locRate, setLocRate] = useState(0);
  const interp = useRef(new Interpolator()).current;
  const seq = useRef(0);
  const locCount = useRef(0);

  const overview = useQuery({ queryKey: ["ops-overview", scope], queryFn: () => api(`/api/ops/overview?scope=${scope}`, { token }), refetchInterval: 3000 });
  const mapQ = useQuery<MapData>({ queryKey: ["ops-map", scope], queryFn: () => api(`/api/ops/map?scope=${scope}`, { token }), refetchInterval: 4000 });
  useQuery({
    queryKey: ["ops-events-initial"],
    queryFn: async () => {
      const r = await api<{ events: any[] }>("/api/ops/events?limit=60", { token });
      setFeed((cur) => (cur.length ? cur : r.events.map(fromOutbox)));
      return r;
    },
    staleTime: Infinity,
  });

  const status = useEventStream("/api/ops/stream", token, (m) => {
    if (m.event === "rider_location") {
      const d = m.data;
      interp.set(d.rider_id, d.lng, d.lat);
      locCount.current++;
      return;
    }
    const e = fromStream(m.event, m.data, ++seq.current);
    if (e) setFeed((cur) => [e, ...cur].slice(0, 200));
  });

  // Location ingest rate seen by this dashboard (pings / s over 5 s windows).
  useQuery({
    queryKey: ["loc-rate"],
    queryFn: () => {
      setLocRate(Math.round((locCount.current / 5) * 10) / 10);
      locCount.current = 0;
      return Date.now();
    },
    refetchInterval: 5000,
  });

  const o = overview.data;
  const toggle = (k: keyof Layers) => setLayers((l) => ({ ...l, [k]: !l[k] }));

  return (
    <AppShell
      title="Command center"
      subtitle="Bengaluru · live dispatch"
      flush
      status={<LiveDot status={status} />}
      actions={
        <div className="hidden items-center rounded-lg border bg-muted p-0.5 md:flex" role="group" aria-label="Data scope">
          {SCOPES.map((s) => (
            <button
              key={s.id}
              onClick={() => setScope(s.id)}
              aria-pressed={scope === s.id}
              className={cn("h-7 rounded-md px-2.5 text-xs font-medium text-muted-foreground", scope === s.id && "bg-card text-foreground shadow-xs")}
            >
              {s.label}
            </button>
          ))}
        </div>
      }
    >
      <div className="flex h-full min-h-0 flex-col overflow-y-auto lg:overflow-hidden">
        <div className="grid shrink-0 grid-cols-2 divide-x divide-y border-b bg-card sm:grid-cols-5 sm:divide-y-0 xl:grid-cols-10">
          <Metric label="Active orders" value={o?.orders.active} hint={o ? `${o.orders.last_hour} in last hour` : undefined} />
          <Metric label="Unassigned" value={o?.orders.unassigned} tone={o?.orders.unassigned > 20 ? "warn" : "default"} hint="READY, no rider" />
          <Metric label="Pending offers" value={o?.dispatch.pending_offers} hint={o ? `${o.dispatch.expired_1h} expired / 1h` : undefined} />
          <Metric label="Available riders" value={o?.riders.available} tone="good" hint={o ? <span title="Available: online, fresh location, a free slot. Busy: carrying at least one order (can still be available). Offline: silent for 60 s or switched off.">{o.riders.busy} busy · {o.riders.offline} offline</span> : undefined} />
          <Metric label="Utilization" value={o?.riders.utilization_pct} digits={1} suffix="%" hint="slots in use, online" />
          <Metric label="Avg assignment" value={o?.dispatch.avg_assignment_s} digits={1} suffix="s" hint={o ? `p95 ${duration(o.dispatch.p95_assignment_s)}` : "READY → assigned"} />
          <Metric label="On-time rate" value={o?.rates.on_time_pct} digits={1} suffix="%" hint={o ? `≤ ${o.rates.sla_minutes} min, 24h` : undefined} />
          <Metric label="Payment success" value={o?.rates.payment_success_pct} digits={1} suffix="%" hint="24h" />
          <Metric label="Completion" value={o?.rates.completion_pct} digits={1} suffix="%" hint={o ? `${o.orders.delivered_24h} delivered 24h` : undefined} />
          <Metric label="Avg delivery" value={o?.avg_delivery_min} digits={1} suffix=" min" hint={`${locRate} pings/s live`} />
        </div>

        <div className="flex flex-col lg:min-h-0 lg:flex-1 lg:flex-row">
          <div className="relative h-[70vh] min-h-[420px] shrink-0 lg:h-auto lg:min-h-0 lg:flex-1 lg:shrink">
            <MapCanvas className="absolute inset-0" zoom={12}>
              <OpsMapLayers data={mapQ.data} layers={layers} statuses={statuses} interp={interp} selection={selection} follow={follow} onSelect={(s) => { setSelection(s); if (s?.kind !== "rider") setFollow(null); }} />
              <MapToolbar
                data={mapQ.data}
                layers={layers}
                toggle={toggle}
                statuses={statuses}
                setStatuses={setStatuses}
                onPick={setSelection}
              />
            </MapCanvas>
            <Legend data={mapQ.data} />
          </div>

          <aside className="flex h-[70vh] shrink-0 flex-col border-t bg-card lg:h-auto lg:w-[360px] lg:border-l lg:border-t-0 xl:w-[390px]">
            <AnimatePresence mode="wait" initial={false}>
              {selection ? (
                <motion.div key={`${selection.kind}-${selection.id}`} initial={{ x: 16, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 16, opacity: 0 }} transition={{ duration: 0.16 }} className="h-full min-h-0">
                  <DetailPanel selection={selection} data={mapQ.data} token={token} follow={follow} onFollow={setFollow} onClose={() => { setSelection(null); setFollow(null); }} onSelect={setSelection} />
                </motion.div>
              ) : (
                <motion.div key="feed" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} className="flex h-full min-h-0 flex-col">
                  <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
                    <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Live events</span>
                    <span className="tnum text-xs text-muted-foreground">{feed.length}</span>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
                    <EventFeed events={feed} onOrder={(id) => setSelection({ kind: "order", id })} />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </aside>
        </div>
      </div>
    </AppShell>
  );
}

function MapToolbar({ data, layers, toggle, statuses, setStatuses, onPick }: {
  data: MapData | undefined;
  layers: Layers;
  toggle: (k: keyof Layers) => void;
  statuses: Set<string>;
  setStatuses: (s: Set<string>) => void;
  onPick: (s: Selection) => void;
}) {
  const map = useMap()!;
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (t.length < 2 || !data) return [];
    return [
      ...data.orders.filter((o) => o.id.startsWith(t) || o.restaurant_name.toLowerCase().includes(t)).slice(0, 5).map((o) => ({ kind: "order" as const, id: o.id, label: `#${o.id.slice(0, 8)} · ${o.restaurant_name}`, at: { lat: o.pickup_lat, lng: o.pickup_lng } })),
      ...data.riders.filter((r) => r.name.toLowerCase().includes(t)).slice(0, 5).map((r) => ({ kind: "rider" as const, id: r.id, label: r.name, at: { lat: r.lat, lng: r.lng } })),
      ...data.restaurants.filter((r) => r.name.toLowerCase().includes(t)).slice(0, 4).map((r) => ({ kind: "restaurant" as const, id: r.id, label: r.name, at: { lat: r.lat, lng: r.lng } })),
    ];
  }, [q, data]);

  const chip = (k: keyof Layers, label: string, dot?: string) => (
    <button
      key={k}
      onClick={() => toggle(k)}
      aria-pressed={layers[k]}
      className={cn("inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors", layers[k] ? "border-border bg-card text-foreground" : "border-transparent bg-transparent text-muted-foreground hover:bg-card/60")}
    >
      {dot && <span className={cn("size-2 rounded-full", dot, !layers[k] && "opacity-40")} />}
      {label}
    </button>
  );

  const fitActive = () => {
    if (!data) return;
    fitTo(map, [...data.orders.flatMap((o) => [{ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.dropoff_lat, lng: o.dropoff_lng }]), ...data.riders.filter((r) => r.online)], { padding: 70 });
  };

  return (
    <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-col gap-2">
      <div className="pointer-events-auto flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            value={q}
            onChange={(e) => { setQ(e.target.value); setOpen(true); }}
            onFocus={() => setOpen(true)}
            onBlur={() => setTimeout(() => setOpen(false), 150)}
            placeholder="Order id, rider, restaurant"
            aria-label="Search the map"
            className="h-8 w-44 rounded-lg sm:w-60 border bg-card pl-8 pr-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
          />
          {open && results.length > 0 && (
            <ul className="absolute left-0 top-9 z-10 w-72 overflow-hidden rounded-lg border bg-popover py-1 shadow-md" role="listbox">
              {results.map((r) => (
                <li key={`${r.kind}${r.id}`}>
                  <button
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => { onPick({ kind: r.kind, id: r.id }); map.easeTo({ center: [r.at.lng, r.at.lat], zoom: Math.max(map.getZoom(), 14) }); setOpen(false); }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted"
                  >
                    <span className="w-16 text-[11px] uppercase tracking-wide text-muted-foreground">{r.kind}</span>
                    <span className="truncate">{r.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-lg border bg-card/90 p-0.5 backdrop-blur-sm">
          <LayersIcon className="mx-1 size-3.5 text-muted-foreground" aria-hidden />
          {chip("available", "Available", "bg-success")}
          {chip("busy", "Busy", "bg-brand")}
          {chip("offline", "Offline", "bg-muted-foreground")}
          {chip("restaurants", "Restaurants", "bg-foreground")}
          {chip("orders", "Orders", "bg-warning")}
          {chip("routes", "Routes")}
          {chip("zones", "Demand zones")}
        </div>
        <Button variant="outline" size="sm" className="bg-card" onClick={fitActive}>
          <Expand className="size-3.5" /> Fit active
        </Button>
      </div>
      <div className="pointer-events-auto flex flex-wrap items-center gap-1 self-start rounded-lg border bg-card/90 p-0.5 backdrop-blur-sm" role="group" aria-label="Filter orders by status">
        {ORDER_STATUSES.filter((s) => s !== "DELIVERED").map((s) => {
          const on = statuses.has(s);
          return (
            <button
              key={s}
              aria-pressed={on}
              onClick={() => { const n = new Set(statuses); if (on) n.delete(s); else n.add(s); setStatuses(n); }}
              className={cn("h-6 rounded-md px-2 text-[11px] font-medium", on ? "bg-muted text-foreground" : "text-muted-foreground")}
            >
              {STATUS_LABEL[s]}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Legend({ data }: { data: MapData | undefined }) {
  const waiting = data?.orders.filter((o) => o.status === "READY" && !o.rider_id).length ?? 0;
  const offering = data?.orders.filter((o) => o.status === "READY" && !o.rider_id && o.offer_pending).length ?? 0;
  const batched = data?.routes.filter((r) => r.batched).length ?? 0;
  const hot = data?.zones.filter((z) => z.level !== "NORMAL").length ?? 0;
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 rounded-lg border bg-card/95 px-3 py-2 text-[11px] text-muted-foreground backdrop-blur-sm">
      <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-warning" />{waiting - offering} awaiting rider</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-info" />{offering} offer out</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-0.5 w-3 bg-brand" />{batched} batched routes</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-sm bg-warning/40 ring-1 ring-warning" />{hot} surge zones</span>
      </div>
    </div>
  );
}
