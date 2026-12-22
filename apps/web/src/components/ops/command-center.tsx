"use client";

import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuDivider, DropdownMenuGroup } from "@astryxdesign/core/DropdownMenu";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { LayoutPanel } from "@astryxdesign/core/Layout";
import { Section } from "@astryxdesign/core/Section";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Typeahead, type SearchableItem } from "@astryxdesign/core/Typeahead";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { useQuery } from "@tanstack/react-query";
import { Layers as LayersIcon, Maximize, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Metric } from "@/components/common/metric";
import { LiveStatus, statusLabel } from "@/components/common/status";
import { Interpolator, MapCanvas, fitTo, useMap, type P } from "@/components/map/map-canvas";
import { OpsShell } from "@/components/shell/ops-shell";
import { api } from "@/lib/api";
import { fromOutbox, fromStream, type FeedEvent } from "@/lib/events";
import { duration, sentence, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { DetailPanel } from "./detail-panel";
import { EventFeed } from "./event-feed";
import { OpsMapLayers } from "./ops-map";
import { DEFAULT_LAYERS, type Layers, type MapData, type Selection } from "./types";

const SCOPES = [["all", "All"], ["real", "Demo"], ["sim", "Simulation"], ["eval", "Evaluation"]] as const;
const STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] as const;
const LAYER_LABELS: Array<[keyof Layers, string]> = [
  ["available", "Available riders"], ["busy", "Busy riders"], ["offline", "Offline riders"],
  ["restaurants", "Restaurants with orders"], ["orders", "Orders"], ["routes", "Routes"], ["zones", "Demand zones"],
];

export function CommandCenter() {
  const token = useRoleSession("ADMIN").session!.token;
  const wide = useMediaQuery("(min-width: 1200px)");
  const [scope, setScope] = useState<string>("all");
  const [layers, setLayers] = useState<Layers>(DEFAULT_LAYERS);
  const [statuses, setStatuses] = useState<Set<string>>(new Set(STATUSES));
  const [selection, setSelection] = useState<Selection>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedEvent[]>([]);
  const [pingRate, setPingRate] = useState(0);
  const interp = useRef(new Interpolator()).current;
  const seq = useRef(0);
  const pings = useRef(0);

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
      interp.set(m.data.rider_id, m.data.lng, m.data.lat);
      pings.current++;
      return;
    }
    const e = fromStream(m.event, m.data, ++seq.current);
    if (e) setFeed((cur) => [e, ...cur].slice(0, 200));
  });

  // Location pings a second that reach this page, over 5 s windows.
  useQuery({
    queryKey: ["loc-rate"],
    queryFn: () => {
      setPingRate(Math.round((pings.current / 5) * 10) / 10);
      pings.current = 0;
      return Date.now();
    },
    refetchInterval: 5000,
  });

  const o = overview.data;
  const data = mapQ.data;
  const close = () => { setSelection(null); setFollow(null); };
  const select = (s: Selection) => { setSelection(s); if (s?.kind !== "rider") setFollow(null); };

  const detail = selection && <DetailPanel selection={selection} data={data} token={token} follow={follow} onFollow={setFollow} onClose={close} onSelect={select} />;
  const events = (
    <VStack gap={2} padding={4}>
      <Heading level={2}>Live events</Heading>
      <EventFeed events={feed} onOrder={(id) => select({ kind: "order", id })} />
    </VStack>
  );

  const map = (
    <div className="flex h-full flex-col">
      <MapCanvas className="relative min-h-0 flex-1" zoom={12}>
        <OpsMapLayers data={data} layers={layers} statuses={statuses} interp={interp} selection={selection} follow={follow} onSelect={select} />
        <MapTools data={data} layers={layers} setLayers={setLayers} statuses={statuses} setStatuses={setStatuses} onPick={select} />
      </MapCanvas>
      <Legend data={data} />
    </div>
  );

  return (
    <OpsShell
      title="Command center"
      flush
      isScrollable={!wide}
      status={<LiveStatus status={status} />}
      actions={
        <SegmentedControl label="Which data to show" size="sm" value={scope} onChange={setScope}>
          {SCOPES.map(([value, label]) => <SegmentedControlItem key={value} value={value} label={label} />)}
        </SegmentedControl>
      }
      end={wide && <LayoutPanel width={360} padding={0} hasDivider isScrollable role="complementary" label={selection ? "Details" : "Live events"}>{detail ?? events}</LayoutPanel>}
    >
      <VStack gap={0} height={wide ? "100%" : undefined}>
        <Section dividers={["bottom"]} padding={4}>
          <Grid columns={{ minWidth: 108, max: 5 }} gap={4}>
            <Metric label="Active orders" value={o?.orders.active} hint={o && `${o.orders.last_hour} this hour`} />
            <Metric label="No rider yet" value={o?.orders.unassigned} alert={o?.orders.unassigned > 20 && "warning"} hint="Food is ready" />
            <Metric label="Offers out" value={o?.dispatch.pending_offers} hint={o && `${o.dispatch.expired_1h} expired this hour`} />
            <Metric label="Riders available" value={o?.riders.available} hint={o && `${o.riders.busy} busy, ${o.riders.offline} off`} />
            <Metric label="Slots in use" value={o?.riders.utilization_pct} digits={1} suffix="%" hint="Riders online" />
            <Metric label="Time to assign" value={o?.dispatch.avg_assignment_s} digits={1} suffix=" s" hint={o && `95% in ${duration(o.dispatch.p95_assignment_s)}`} />
            <Metric label="On time" value={o?.rates.on_time_pct} digits={1} suffix="%" hint={o && `Within ${o.rates.sla_minutes} min`} />
            <Metric label="Payments OK" value={o?.rates.payment_success_pct} digits={1} suffix="%" hint="Last 24 hours" />
            <Metric label="Completed" value={o?.rates.completion_pct} digits={1} suffix="%" hint={o && `${o.orders.delivered_24h} delivered`} />
            <Metric label="Delivery time" value={o?.avg_delivery_min} digits={1} suffix=" min" hint={`${pingRate} pings/s`} />
          </Grid>
        </Section>
        {wide ? <StackItem size="fill" className="min-h-0">{map}</StackItem> : <div className="h-[60svh]">{map}</div>}
        {!wide && events}
      </VStack>
      {!wide && (
        <BottomSheet isOpen={!!selection} onOpenChange={(open) => !open && close()} label="Details">{detail}</BottomSheet>
      )}
    </OpsShell>
  );
}

type FoundKind = "order" | "rider" | "restaurant";
type Found = SearchableItem<{ kind: FoundKind; id: string; at: P }>;

function MapTools({ data, layers, setLayers, statuses, setStatuses, onPick }: {
  data: MapData | undefined;
  layers: Layers;
  setLayers: (l: Layers) => void;
  statuses: Set<string>;
  setStatuses: (s: Set<string>) => void;
  onPick: (s: Selection) => void;
}) {
  const map = useMap()!;
  const latest = useRef(data);
  latest.current = data;
  const source = useMemo(() => ({
    bootstrap: (): Found[] => [],
    search: (q: string): Found[] => {
      const t = q.trim().toLowerCase().replace(/^#/, "");
      const d = latest.current;
      if (t.length < 2 || !d) return [];
      const found = (kind: FoundKind, id: string, label: string, at: P): Found => ({ id: `${kind}:${id}`, label, auxiliaryData: { kind, id, at } });
      return [
        ...d.orders.filter((o) => o.id.startsWith(t) || o.restaurant_name.toLowerCase().includes(t)).slice(0, 5).map((o) => found("order", o.id, `#${shortId(o.id)}, ${o.restaurant_name}`, { lat: o.pickup_lat, lng: o.pickup_lng })),
        ...d.riders.filter((r) => r.name.toLowerCase().includes(t)).slice(0, 5).map((r) => found("rider", r.id, r.name, r)),
        ...d.restaurants.filter((r) => r.name.toLowerCase().includes(t)).slice(0, 4).map((r) => found("restaurant", r.id, r.name, r)),
      ];
    },
  }), []);

  const fitAll = () => {
    if (!data) return;
    fitTo(map, [...data.orders.flatMap((o) => [{ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.dropoff_lat, lng: o.dropoff_lng }]), ...data.riders.filter((r) => r.online)], { padding: 70 });
  };
  const toggleStatus = (s: string) => {
    const next = new Set(statuses);
    if (!next.delete(s)) next.add(s);
    setStatuses(next);
  };

  return (
    <HStack gap={2} wrap="wrap" className="absolute inset-x-3 top-3">
      <div className="w-60 rounded-md bg-popover shadow-low">
        <Typeahead<Found>
          label="Search the map"
          isLabelHidden
          size="sm"
          placeholder="Order, rider or restaurant"
          startIcon={Search}
          searchSource={source}
          value={null}
          renderItem={(i) => <HStack gap={2} hAlign="between"><Text maxLines={1}>{i.label}</Text><Text type="supporting">{sentence(i.auxiliaryData!.kind)}</Text></HStack>}
          onChange={(i) => {
            if (!i?.auxiliaryData) return;
            const { kind, id, at } = i.auxiliaryData;
            onPick({ kind, id });
            map.easeTo({ center: [at.lng, at.lat], zoom: Math.max(map.getZoom(), 14) });
          }}
        />
      </div>
      <div className="rounded-md bg-popover shadow-low">
        <DropdownMenu button={{ label: "Show", size: "sm", variant: "ghost", icon: <Icon icon={LayersIcon} size="sm" /> }}>
          <DropdownMenuGroup title="On the map">
            {LAYER_LABELS.map(([k, label]) => <DropdownMenuCheckboxItem key={k} label={label} value={layers[k]} hasCloseOnSelect={false} onChange={(on) => setLayers({ ...layers, [k]: on })} />)}
          </DropdownMenuGroup>
          <DropdownMenuDivider />
          <DropdownMenuGroup title="Orders by status">
            {STATUSES.map((s) => <DropdownMenuCheckboxItem key={s} label={statusLabel(s)} value={statuses.has(s)} hasCloseOnSelect={false} onChange={() => toggleStatus(s)} />)}
          </DropdownMenuGroup>
        </DropdownMenu>
      </div>
      <div className="rounded-md bg-popover shadow-low">
        <Button size="sm" variant="ghost" label="Fit to activity" icon={<Icon icon={Maximize} size="sm" />} onClick={fitAll} />
      </div>
    </HStack>
  );
}

function Legend({ data }: { data: MapData | undefined }) {
  const waiting = data?.orders.filter((o) => o.status === "READY" && !o.rider_id) ?? [];
  const offered = waiting.filter((o) => o.offer_pending).length;
  const key = (dot: React.ReactNode, text: string) => <HStack key={text} gap={1.5} vAlign="center">{dot}<Text type="supporting" hasTabularNumbers>{text}</Text></HStack>;
  const swatch = (cls: string) => <span aria-hidden className={`size-2 rounded-full ${cls}`} />;
  return (
    <HStack gap={3} wrap="wrap" className="border-t border-border px-4 py-2">
      {key(<StatusDot variant="success" label="" aria-hidden />, "Available rider")}
      {key(<StatusDot variant="accent" label="" aria-hidden />, "Busy rider")}
      {key(swatch("bg-(--color-data-categorical-orange)"), `${waiting.length - offered} waiting for a rider`)}
      {key(swatch("bg-(--color-info)"), `${offered} offered`)}
      {key(<span aria-hidden className="h-0.5 w-4 bg-(--color-data-categorical-purple)" />, `${data?.routes.filter((r) => r.batched).length ?? 0} shared trips`)}
    </HStack>
  );
}
