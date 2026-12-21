"use client";

import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { Check, Loader2, LocateFixed, MapPin, Navigation, PackageCheck, Power, Store, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { SimpleHeader } from "@/components/shell/simple-header";
import { LiveDot, StatusPill } from "@/components/common/status";
import { RiderMap } from "@/components/map/rider-map";
import { BENGALURU } from "@/components/map/map-canvas";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { api, type ApiError } from "@/lib/api";
import { ago, distance, money, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { cn } from "@/lib/utils";

type P = { lat: number; lng: number };
type Offer = { offer_id: string; order_id: string; expires_at: string; seconds_left: number; pickup_distance_m: number; trip_distance_m: number; batch: boolean; order_total: number; restaurant: { name: string; address: string }; pickup: P; dropoff: P; deadline: number };

const PING_MS = 5000;
const R = 6371000;
function dist(a: P, b: P) {
  const toR = Math.PI / 180, dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function step(from: P, to: P, meters: number): P {
  const d = dist(from, to);
  if (d <= meters || d === 0) return to;
  const k = meters / d;
  return { lat: from.lat + (to.lat - from.lat) * k, lng: from.lng + (to.lng - from.lng) * k };
}
function bearing(a: P, b: P) {
  const toR = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * toR) * Math.cos(b.lat * toR);
  const x = Math.cos(a.lat * toR) * Math.sin(b.lat * toR) - Math.sin(a.lat * toR) * Math.cos(b.lat * toR) * Math.cos((b.lng - a.lng) * toR);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

export default function RiderApp() {
  const { session } = useRoleSession("RIDER");
  const token = session!.token;
  const id = session!.user.id;
  const [online, setOnline] = useState(false);
  const [source, setSource] = useState<"sim" | "gps">("sim");
  const [speedKmh, setSpeedKmh] = useState(25);
  const [fast, setFast] = useState(false);
  const [pos, setPos] = useState<P | null>(null);
  const [lastPing, setLastPing] = useState<{ at: number; ok: boolean; note?: string } | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const posRef = useRef<P | null>(null);
  posRef.current = pos;

  const profile = useQuery({ queryKey: ["rider", id], queryFn: () => api(`/api/riders/${id}`, { token }), refetchInterval: 3000 });
  const p = profile.data;

  // Initial position: last stored fix, else city centre.
  // Restore the server's availability once, on first load only: re-applying it on
  // every refetch could undo a toggle the rider just made.
  const restored = useRef(false);
  useEffect(() => {
    if (!p) return;
    if (!posRef.current) setPos(p.location ? { lat: p.location.lat, lng: p.location.lng } : BENGALURU);
    if (!restored.current) {
      restored.current = true;
      if (p.availability === "ONLINE" && p.online) setOnline(true);
    }
  }, [p]);

  const fetchOffers = useCallback(async () => {
    try {
      const r = await api<{ offers: Omit<Offer, "deadline">[] }>(`/api/riders/${id}/offers`, { token });
      const t = Date.now();
      setOffers(r.offers.map((o) => ({ ...o, deadline: t + o.seconds_left * 1000 })));
    } catch {
      /* keep last list; next poll retries */
    }
  }, [id, token]);

  const status = useEventStream(online ? "/api/events/stream" : null, token, (m) => {
    if (m.event.startsWith("offer_")) void fetchOffers();
    if (["rider_assigned", "order_status", "order_delivered", "order_cancelled", "route_updated"].includes(m.event)) void profile.refetch();
    if (m.event === "order_cancelled") toast.warning(`Order #${shortId(m.data.order_id)} was cancelled`);
  });

  useEffect(() => {
    if (!online) return;
    void fetchOffers();
    const t = setInterval(fetchOffers, 3000);
    return () => clearInterval(t);
  }, [online, fetchOffers]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  // Device GPS source.
  useEffect(() => {
    if (!online || source !== "gps") return;
    if (!("geolocation" in navigator)) {
      toast.error("Geolocation is not available in this browser");
      setSource("sim");
      return;
    }
    const w = navigator.geolocation.watchPosition(
      (g) => setPos({ lat: g.coords.latitude, lng: g.coords.longitude }),
      (err) => { toast.error(`Location permission: ${err.message}`); setSource("sim"); },
      { enableHighAccuracy: true, maximumAge: 2000 },
    );
    return () => navigator.geolocation.clearWatch(w);
  }, [online, source]);

  // Route target for the simulated movement: next planned stop.
  const stops = (p?.route?.stops ?? []) as Array<{ kind: "PICKUP" | "DROPOFF"; lat: number; lng: number; order_id: string }>;
  const activeIds = new Set((p?.active_orders ?? []).map((o: any) => o.id));
  const liveStops = stops.filter((s) => activeIds.has(s.order_id));
  type PlanStop = { kind: "PICKUP" | "DROPOFF"; lat: number; lng: number; order_id: string };
  const fallbackStops: PlanStop[] = (p?.active_orders ?? []).map((o: any) => (o.status === "PICKED_UP" ? { kind: "DROPOFF" as const, ...o.dropoff, order_id: o.id } : { kind: "PICKUP" as const, ...o.pickup, order_id: o.id }));
  const plan: PlanStop[] = liveStops.length ? liveStops : fallbackStops;
  const target = plan[0] ?? null;
  const targetRef = useRef(target);
  targetRef.current = target;

  // Simulated movement (1 Hz) along the planned stops.
  useEffect(() => {
    if (!online || source !== "sim") return;
    const t = setInterval(() => {
      const cur = posRef.current, tgt = targetRef.current;
      if (!cur || !tgt) return;
      const mps = (speedKmh * 1000) / 3600 * (fast ? 4 : 1);
      setPos(step(cur, tgt, mps));
    }, 1000);
    return () => clearInterval(t);
  }, [online, source, speedKmh, fast]);

  // Real location pings every 5 s while online.
  const lastSent = useRef<P | null>(null);
  useEffect(() => {
    if (!online) return;
    const send = async () => {
      const cur = posRef.current;
      if (!cur) return;
      const prev = lastSent.current;
      try {
        const r = await api(`/api/riders/${id}/location`, {
          token,
          body: { lat: cur.lat, lng: cur.lng, recorded_at: new Date().toISOString(), ...(prev && dist(prev, cur) > 2 ? { heading: Math.round(bearing(prev, cur)), speed: dist(prev, cur) / (PING_MS / 1000) } : {}) },
        });
        lastSent.current = cur;
        setLastPing({ at: Date.now(), ok: true, note: r.came_online ? "back online" : undefined });
      } catch (e) {
        setLastPing({ at: Date.now(), ok: false, note: (e as ApiError).code });
      }
    };
    void send();
    const t = setInterval(send, PING_MS);
    return () => clearInterval(t);
  }, [online, id, token]);

  async function toggleOnline(v: boolean) {
    setBusy("online");
    try {
      if (v && posRef.current) await api(`/api/riders/${id}/location`, { token, body: { lat: posRef.current.lat, lng: posRef.current.lng } });
      await api(`/api/riders/${id}/availability`, { token, body: { online: v } });
      setOnline(v);
      if (!v) setOffers([]);
      void profile.refetch();
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }

  async function respond(o: Offer, action: "accept" | "reject") {
    setBusy(o.offer_id + action);
    try {
      await api(`/api/riders/${id}/offers/${o.offer_id}/${action}`, { token, body: {} });
      toast.success(action === "accept" ? "Order assigned to you" : "Offer declined");
    } catch (e) {
      const err = e as ApiError;
      toast.error(err.message, { description: err.code });
    } finally {
      setBusy(null);
      void fetchOffers();
      void profile.refetch();
    }
  }

  async function advance(orderId: string, to: "PICKED_UP" | "DELIVERED") {
    setBusy(orderId + to);
    try {
      await api(`/api/orders/${orderId}/status`, { token, body: { status: to } });
      toast.success(to === "PICKED_UP" ? "Picked up — head to the customer" : "Delivered");
      void profile.refetch();
    } catch (e) {
      toast.error((e as ApiError).message, { description: (e as ApiError).code });
    } finally {
      setBusy(null);
    }
  }

  const visibleOffers = offers.filter((o) => o.deadline > now);
  const firstOffer = visibleOffers[0] ?? null;

  return (
    <div className="flex h-svh flex-col bg-background">
      <SimpleHeader title={<span>Rider <span className="font-normal text-muted-foreground">· {session!.user.name}</span></span>} status={online ? <LiveDot status={status} /> : undefined} />
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="relative h-[36svh] shrink-0 lg:h-auto lg:flex-1">
          <RiderMap className="absolute inset-0" me={pos} online={online} stops={plan} offer={firstOffer ? { pickup: firstOffer.pickup, dropoff: firstOffer.dropoff } : null} />
          {source === "sim" && online && <span className="absolute left-3 top-3 rounded-md border bg-card/95 px-2 py-1 text-[11px] font-medium text-muted-foreground shadow-xs">Simulated location · sent to the real API</span>}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto border-l bg-card scrollbar-thin lg:max-w-md">
          <div className="flex items-center gap-3 border-b px-4 py-3.5">
            <span className={cn("flex size-10 items-center justify-center rounded-full", online ? "bg-success-soft text-success" : "bg-muted text-muted-foreground")}><Power className="size-5" /></span>
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{online ? "You're online" : "You're offline"}</p>
              <p className="tnum truncate text-xs text-muted-foreground">
                {online ? (lastPing ? `${lastPing.ok ? "Location sent" : `Ping failed (${lastPing.note})`} ${ago(new Date(lastPing.at).toISOString(), now)}` : "Sending first location…") : "Go online to receive offers"}
              </p>
            </div>
            {busy === "online" || !p ? <Loader2 className="size-4 animate-spin" aria-label="Loading availability" /> : <Switch checked={online} onCheckedChange={toggleOnline} aria-label={online ? "Go offline" : "Go online"} />}
          </div>

          <div className="grid grid-cols-3 divide-x border-b text-center">
            <div className="px-2 py-2.5">
              <p className="text-[11px] text-muted-foreground">Capacity</p>
              {(() => {
                // A pending offer reserves a slot (the server's capacity hold), so load can exceed active orders.
                const load = p?.load ?? 0;
                const carrying = p?.active_orders.length ?? 0;
                const held = Math.max(0, load - carrying);
                return (
                  <>
                    <div className="mt-1 flex justify-center gap-1" aria-label={`${load} of ${p?.capacity ?? 0} slots used${held ? `, ${held} held for an offer` : ""}`}>
                      {Array.from({ length: p?.capacity ?? 2 }).map((_, i) => <span key={i} className={cn("h-2 w-5 rounded-full", i < carrying ? "bg-brand" : i < load ? "bg-brand/35" : "bg-muted")} />)}
                    </div>
                    {held > 0 && <p className="mt-0.5 text-[10px] text-muted-foreground">{held} held for offer</p>}
                  </>
                );
              })()}
            </div>
            <div className="px-2 py-2.5"><p className="text-[11px] text-muted-foreground">Active</p><p className="tnum text-base font-semibold">{p?.active_orders.length ?? 0}</p></div>
            <div className="px-2 py-2.5"><p className="text-[11px] text-muted-foreground">Delivered today</p><p className="tnum text-base font-semibold">{p?.stats.delivered_today ?? 0}</p></div>
          </div>

          <AnimatePresence>
            {online && visibleOffers.map((o) => {
              const left = Math.max(0, (o.deadline - now) / 1000);
              const total = 30;
              return (
                <motion.section key={o.offer_id} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} className="border-b bg-info-soft/40 px-4 py-4" aria-label={`Incoming offer for order #${shortId(o.order_id)}`} role="alert">
                  <div className="flex items-start gap-3">
                    <div className="relative size-14 shrink-0" aria-label={`${Math.ceil(left)} seconds left`}>
                      <svg viewBox="0 0 36 36" className="size-14 -rotate-90">
                        <circle cx="18" cy="18" r="15.5" fill="none" stroke="var(--border)" strokeWidth="3" />
                        <circle cx="18" cy="18" r="15.5" fill="none" stroke={left < 8 ? "var(--destructive)" : "var(--info)"} strokeWidth="3" strokeLinecap="round" strokeDasharray={`${(left / total) * 97.4} 97.4`} />
                      </svg>
                      <span className="tnum absolute inset-0 flex items-center justify-center text-base font-semibold">{Math.ceil(left)}</span>
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-info">New delivery offer{o.batch && " · batch on your route"}</p>
                      <p className="truncate font-semibold">{o.restaurant.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{o.restaurant.address}</p>
                      <p className="tnum mt-1 text-xs"><span className="font-medium">{distance(o.pickup_distance_m)}</span> to pickup · <span className="font-medium">{distance(o.trip_distance_m)}</span> to customer · {money(o.order_total)}</p>
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-[auto_1fr] gap-2">
                    <Button variant="outline" size="lg" onClick={() => respond(o, "reject")} disabled={!!busy}><X className="size-4" /> Decline</Button>
                    <Button size="lg" onClick={() => respond(o, "accept")} disabled={!!busy}>
                      {busy === o.offer_id + "accept" ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} Accept
                    </Button>
                  </div>
                  <p className="mt-1.5 text-[11px] text-muted-foreground">Expires {new Date(o.expires_at).toLocaleTimeString("en-IN", { hour12: false })} (server time). Late accepts are rejected by the server.</p>
                </motion.section>
              );
            })}
          </AnimatePresence>

          <section className="border-b px-4 py-3" aria-labelledby="active-h">
            <h2 id="active-h" className="mb-2 text-sm font-semibold">{p?.route?.batched ? "Batched route" : "Current deliveries"}</h2>
            {(p?.active_orders ?? []).length === 0 ? (
              <p className="py-3 text-sm text-muted-foreground">{online ? "Waiting for an offer. Stay near restaurants." : "No active deliveries."}</p>
            ) : (
              <ol className="space-y-2">
                {plan.map((s, i) => {
                  const o = p.active_orders.find((x: any) => x.id === s.order_id);
                  if (!o) return null;
                  const here = pos ? dist(pos, s) : null;
                  const isNext = i === 0;
                  return (
                    <li key={`${s.order_id}${s.kind}`} className={cn("rounded-lg border p-3", isNext && "border-foreground/30")}>
                      <div className="flex items-center gap-2">
                        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white", s.kind === "PICKUP" ? "bg-foreground" : "bg-brand")}>{i + 1}</span>
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-1.5 text-sm font-medium">{s.kind === "PICKUP" ? <Store className="size-3.5" /> : <MapPin className="size-3.5" />}{s.kind === "PICKUP" ? `Pick up at ${o.restaurant_name}` : `Deliver ${o.dropoff_address ? `to ${o.dropoff_address}` : "to customer"}`}</p>
                          <p className="tnum text-xs text-muted-foreground">#{shortId(o.id)} · {here != null ? `${distance(here)} away` : ""}</p>
                        </div>
                        <StatusPill status={o.status} />
                      </div>
                      {isNext && (
                        <div className="mt-2.5">
                          {s.kind === "PICKUP" && o.status === "READY" && (
                            <Button className="w-full" onClick={() => advance(o.id, "PICKED_UP")} disabled={!!busy}>
                              {busy === o.id + "PICKED_UP" ? <Loader2 className="size-4 animate-spin" /> : <PackageCheck className="size-4" />} Picked up
                            </Button>
                          )}
                          {s.kind === "DROPOFF" && o.status === "PICKED_UP" && (
                            <Button className="w-full" onClick={() => advance(o.id, "DELIVERED")} disabled={!!busy}>
                              {busy === o.id + "DELIVERED" ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} Mark delivered
                            </Button>
                          )}
                          {here != null && here > 150 && <p className="mt-1 text-center text-[11px] text-muted-foreground">{source === "sim" ? "Simulated ride in progress…" : "Head to the marked stop"}</p>}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
            {p?.route?.batched && p.route.extra_distance_m != null && <p className="mt-2 text-xs text-muted-foreground">Batch adds {distance(p.route.extra_distance_m)} versus separate trips. Estimated straight-segment route.</p>}
          </section>

          <section className="space-y-3 px-4 py-3" aria-labelledby="loc-h">
            <h2 id="loc-h" className="text-sm font-semibold">Location source</h2>
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Location source">
              {([["sim", "Simulated", Navigation], ["gps", "Device GPS", LocateFixed]] as const).map(([v, label, Icon]) => (
                <button key={v} role="radio" aria-checked={source === v} onClick={() => setSource(v)} className={cn("inline-flex h-8 items-center justify-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground", source === v && "bg-card text-foreground shadow-xs")}>
                  <Icon className="size-3.5" /> {label}
                </button>
              ))}
            </div>
            {source === "sim" && (
              <div className="space-y-2 text-sm">
                <label className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Speed</span>
                  <input type="range" min={10} max={45} step={5} value={speedKmh} onChange={(e) => setSpeedKmh(Number(e.target.value))} className="flex-1 accent-[var(--brand)]" aria-label="Simulated speed in km/h" />
                  <span className="tnum w-14 text-right">{speedKmh} km/h</span>
                </label>
                <label className="flex items-center justify-between">
                  <span className="text-muted-foreground">Fast-forward ×4 (demo)</span>
                  <Switch checked={fast} onCheckedChange={setFast} aria-label="Fast-forward simulated movement" />
                </label>
                <p className="text-xs text-muted-foreground">The simulated position moves toward your next stop and is sent to POST /api/riders/:id/location every 5 s, exactly like a phone would.</p>
              </div>
            )}
            {pos && <p className="tnum font-mono text-[11px] text-muted-foreground">{pos.lat.toFixed(5)}, {pos.lng.toFixed(5)}</p>}
          </section>
        </div>
      </div>
    </div>
  );
}
