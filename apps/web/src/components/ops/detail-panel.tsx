"use client";

import { useQuery } from "@tanstack/react-query";
import { Crosshair, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState, StatusPill } from "@/components/common/status";
import { api } from "@/lib/api";
import { ago, clock, distance, duration, money, shortId } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MapData, Selection } from "./types";

export function DetailPanel({ selection, data, token, follow, onFollow, onClose, onSelect }: {
  selection: NonNullable<Selection>;
  data: MapData | undefined;
  token: string;
  follow: string | null;
  onFollow: (id: string | null) => void;
  onClose: () => void;
  onSelect: (s: Selection) => void;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
        <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{selection.kind}</span>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close details">
          <X className="size-4" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        {selection.kind === "rider" && <RiderDetail id={selection.id} token={token} follow={follow === selection.id} onFollow={onFollow} onSelect={onSelect} />}
        {selection.kind === "order" && <OrderDetail id={selection.id} token={token} onSelect={onSelect} />}
        {selection.kind === "restaurant" && <RestaurantDetail id={selection.id} data={data} onSelect={onSelect} />}
        {selection.kind === "zone" && <ZoneDetail id={selection.id} data={data} />}
      </div>
    </div>
  );
}

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("border-b px-4 py-3", className)}>
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-0.5 text-[13px]">
      <span className="text-muted-foreground">{k}</span>
      <span className="tnum min-w-0 truncate text-right font-medium">{v}</span>
    </div>
  );
}

function Loading() {
  return (
    <div className="space-y-2 p-4">
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

function CapacityBar({ load, capacity }: { load: number; capacity: number }) {
  return (
    <div className="flex items-center gap-1" aria-label={`${load} of ${capacity} slots used`}>
      {Array.from({ length: capacity }).map((_, i) => (
        <span key={i} className={cn("h-1.5 w-6 rounded-full", i < load ? "bg-brand" : "bg-muted")} />
      ))}
      <span className="tnum ml-1 text-xs text-muted-foreground">
        {load}/{capacity}
      </span>
    </div>
  );
}

function RiderDetail({ id, token, follow, onFollow, onSelect }: { id: string; token: string; follow: boolean; onFollow: (id: string | null) => void; onSelect: (s: Selection) => void }) {
  const q = useQuery({ queryKey: ["ops-rider", id], queryFn: () => api(`/api/ops/riders/${id}`, { token }), refetchInterval: 3000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const r = q.data;
  return (
    <>
      <div className="px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-base font-semibold">{r.name}</p>
            <p className="font-mono text-xs text-muted-foreground">{shortId(r.id)} · {r.vehicle ?? "bike"}</p>
          </div>
          <StatusPill status={r.online ? (r.load > 0 ? "PICKED_UP" : "DELIVERED") : "CANCELLED"}>{r.online ? (r.load > 0 ? "Busy" : "Available") : "Offline"}</StatusPill>
        </div>
        <div className="mt-3 flex items-center justify-between">
          <CapacityBar load={r.load} capacity={r.capacity} />
          <Button size="sm" variant={follow ? "default" : "outline"} onClick={() => onFollow(follow ? null : id)}>
            <Crosshair className="size-3.5" /> {follow ? "Following" : "Follow"}
          </Button>
        </div>
      </div>
      <Section title="Location">
        <Row k="Last ping" v={r.location ? ago(r.location.last_seen) : "never"} />
        <Row k="Coordinates" v={r.location ? `${r.location.lat.toFixed(5)}, ${r.location.lng.toFixed(5)}` : "—"} />
        <Row k="Delivered today" v={r.stats.delivered_today} />
      </Section>
      <Section title={`Active orders (${r.active_orders.length})`}>
        {r.active_orders.length === 0 ? <p className="text-sm text-muted-foreground">No active orders.</p> : (
          <ul className="space-y-1.5">
            {r.active_orders.map((o: any) => (
              <li key={o.id}>
                <button onClick={() => onSelect({ kind: "order", id: o.id })} className="flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-[13px] hover:bg-muted">
                  <span className="min-w-0 truncate">{o.restaurant_name}</span>
                  <StatusPill status={o.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {r.route?.stops?.length > 0 && (
        <Section title={r.route.batched ? "Batched route" : "Route"}>
          <ol className="space-y-1.5">
            {r.route.stops.map((s: any, i: number) => (
              <li key={i} className="flex items-center gap-2 text-[13px]">
                <span className={cn("flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white", s.kind === "PICKUP" ? "bg-foreground" : "bg-brand")}>{i + 1}</span>
                <span className="flex-1">{s.kind === "PICKUP" ? "Pick up" : "Drop off"} <span className="font-mono text-xs text-muted-foreground">#{shortId(s.order_id)}</span></span>
                <span className="tnum text-xs text-muted-foreground">{distance(s.at_m)} · {s.at_min}m</span>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-xs text-muted-foreground">
            {distance(r.route.total_distance_m)} total
            {r.route.batched && r.route.extra_distance_m != null && <> · +{distance(r.route.extra_distance_m)} detour for batching</>}. Estimated straight-segment route, not a routed path.
          </p>
        </Section>
      )}
    </>
  );
}

function OrderDetail({ id, token, onSelect }: { id: string; token: string; onSelect: (s: Selection) => void }) {
  const q = useQuery({ queryKey: ["ops-order", id], queryFn: () => api(`/api/ops/orders/${id}`, { token }), refetchInterval: 3000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const { order: o, offers, history, delay } = q.data;
  const lastDecision = offers.at(-1)?.decision;
  return (
    <>
      <div className="px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <p className="font-mono text-sm font-semibold">#{shortId(o.id)}</p>
          <div className="flex gap-1">
            <StatusPill status={o.status} />
            <StatusPill status={o.payment_status} />
          </div>
        </div>
        <p className="mt-1 text-sm">{o.restaurant.name} → {o.customer?.name}</p>
        <p className="tnum text-xs text-muted-foreground">{money(o.total)} · placed {ago(o.created_at)}</p>
      </div>
      {delay && (
        <Section title="Delay classification">
          <div className="flex items-center justify-between">
            <span className={cn("text-[13px] font-semibold", delay.category === "ON_TIME" ? "text-success" : delay.late ? "text-destructive" : "text-warning")}>{delay.category.replace(/_/g, " ").toLowerCase()}</span>
            <span className="tnum text-xs text-muted-foreground">confidence {Math.round(delay.confidence * 100)}%</span>
          </div>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
            {delay.evidence.map((e: string, i: number) => <li key={i}>{e}</li>)}
          </ul>
          <p className="mt-1.5 text-xs"><span className="text-muted-foreground">Action:</span> {delay.suggested_action}</p>
        </Section>
      )}
      <Section title="Rider">
        {o.rider ? (
          <button onClick={() => onSelect({ kind: "rider", id: o.rider.id })} className="text-[13px] font-medium hover:underline">{o.rider.name}</button>
        ) : <p className="text-sm text-muted-foreground">Not assigned yet · {o.dispatch_attempts} dispatch attempt{o.dispatch_attempts === 1 ? "" : "s"}</p>}
      </Section>
      <Section title={`Offers (${offers.length})`}>
        {offers.length === 0 ? <p className="text-sm text-muted-foreground">No offers issued.</p> : (
          <table className="w-full text-[12px]">
            <thead className="text-left text-muted-foreground">
              <tr><th className="pb-1 font-normal">Rider</th><th className="pb-1 font-normal">Dist.</th><th className="pb-1 font-normal">Result</th><th className="pb-1 text-right font-normal">At</th></tr>
            </thead>
            <tbody className="tnum">
              {offers.map((f: any) => (
                <tr key={f.id} className="border-t">
                  <td className="max-w-24 truncate py-1">{f.rider_name}</td>
                  <td className="py-1">{distance(f.distance_m)}{f.is_batch && <span className="ml-1 text-brand">batch</span>}</td>
                  <td className="py-1"><StatusPill status={f.status === "ACCEPTED" ? "DELIVERED" : f.status === "PENDING" ? "READY" : "CANCELLED"}>{f.status.toLowerCase()}</StatusPill></td>
                  <td className="py-1 text-right font-mono text-muted-foreground">{clock(f.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {lastDecision && (
          <div className="mt-2 rounded-md bg-muted px-2.5 py-2 text-xs">
            <p className="font-medium">Why this rider</p>
            <p className="text-muted-foreground">
              {lastDecision.reason ?? "nearest eligible rider"} · {lastDecision.candidates_considered} candidates within {distance(lastDecision.radius_m)}
              {lastDecision.tier && <> · tier {String(lastDecision.tier).replace(/_/g, " ")}</>}
            </p>
            {lastDecision.surge && <p className="mt-1 text-muted-foreground">Surge {String(lastDecision.surge.level).toLowerCase()}: {lastDecision.surge.explanation}</p>}
          </div>
        )}
      </Section>
      <Section title="Timeline" className="border-b-0">
        <ol className="space-y-1">
          {history.map((h: any, i: number) => (
            <li key={i} className="flex items-center justify-between text-[12px]">
              <span><StatusPill status={h.to_status} /> <span className="text-muted-foreground">by {String(h.actor_role ?? "system").toLowerCase()}</span></span>
              <span className="tnum font-mono text-muted-foreground">{clock(h.created_at)}</span>
            </li>
          ))}
        </ol>
        {o.ready_at && o.assigned_at && (
          <p className="mt-2 text-xs text-muted-foreground">Ready → assigned in {duration((new Date(o.assigned_at).getTime() - new Date(o.ready_at).getTime()) / 1000)}</p>
        )}
      </Section>
    </>
  );
}

function RestaurantDetail({ id, data, onSelect }: { id: string; data: MapData | undefined; onSelect: (s: Selection) => void }) {
  const r = data?.restaurants.find((x) => x.id === id);
  if (!r) return <Loading />;
  const orders = data!.orders.filter((o) => o.restaurant_id === id);
  return (
    <>
      <div className="px-4 py-3">
        <p className="text-base font-semibold">{r.name}</p>
        <p className="text-xs text-muted-foreground">{r.cuisine ?? "Restaurant"} · {r.lat.toFixed(4)}, {r.lng.toFixed(4)}</p>
      </div>
      <Section title={`Active orders (${orders.length})`} className="border-b-0">
        {orders.length === 0 ? <p className="text-sm text-muted-foreground">No active orders.</p> : (
          <ul className="space-y-1.5">
            {orders.map((o) => (
              <li key={o.id}>
                <button onClick={() => onSelect({ kind: "order", id: o.id })} className="flex w-full items-center justify-between rounded-md border px-2.5 py-1.5 text-[13px] hover:bg-muted">
                  <span className="font-mono text-xs">#{shortId(o.id)}</span>
                  <span className="flex items-center gap-2"><span className="tnum text-xs text-muted-foreground">{money(o.total)}</span><StatusPill status={o.status} /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function ZoneDetail({ id, data }: { id: string; data: MapData | undefined }) {
  const z = data?.zones.find((x) => x.zone === id);
  if (!z) return <p className="p-4 text-sm text-muted-foreground">Zone no longer active.</p>;
  return (
    <>
      <div className="px-4 py-3">
        <div className="flex items-center justify-between">
          <p className="font-mono text-sm font-semibold">H3 {z.zone.slice(-7)}</p>
          <StatusPill status={z.level === "HIGH" ? "FAILED" : z.level === "ELEVATED" ? "PENDING" : "PAID"}>{z.level.toLowerCase()}</StatusPill>
        </div>
        <p className="mt-1 text-sm">{z.explanation}</p>
      </div>
      <Section title="Demand vs supply">
        <Row k="Waiting READY orders" v={z.waiting_orders} />
        <Row k="Pending offers" v={z.pending_offers} />
        <Row k="Free rider slots (zone + ring)" v={z.available_capacity} />
        <Row k="Idle riders" v={z.idle_riders} />
        <Row k="Arrivals / min" v={z.arrivals_per_min} />
        <Row k="Avg dispatch delay" v={duration(z.avg_dispatch_delay_s)} />
        <Row k="Demand / supply ratio" v={z.ratio} />
        <Row k="Search radius used" v={distance(z.radius_m)} />
      </Section>
      {z.suggestion && <Section title="Repositioning suggestion" className="border-b-0"><p className="text-sm">{z.suggestion}</p></Section>}
    </>
  );
}
