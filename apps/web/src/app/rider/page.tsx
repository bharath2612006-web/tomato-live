"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Layout, LayoutContent, LayoutPanel } from "@astryxdesign/core/Layout";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Section } from "@astryxdesign/core/Section";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Slider } from "@astryxdesign/core/Slider";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { Metric } from "@/components/common/metric";
import { LiveStatus, StatusBadge } from "@/components/common/status";
import { BENGALURU, type P } from "@/components/map/map-canvas";
import { RiderMap } from "@/components/map/rider-map";
import type { Route } from "@/components/map/route";
import { RoleShell } from "@/components/shell/role-shell";
import { api, type ApiError } from "@/lib/api";
import { ago, distance, money, shortId } from "@/lib/format";
import { advance, bearing, haversine, remaining } from "@/lib/geo";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Offer = { offer_id: string; order_id: string; expires_at: string; seconds_left: number; pickup_distance_m: number; trip_distance_m: number; batch: boolean; order_total: number; restaurant: { name: string; address: string }; pickup: P; dropoff: P; deadline: number };
type Stop = P & { kind: "PICKUP" | "DROPOFF"; order_id: string };

const PING_MS = 5000;
const OFFER_SECONDS = 30;
const FAST_FORWARD = 4;

export default function RiderApp() {
  const { session } = useRoleSession("RIDER");
  const token = session!.token;
  const id = session!.user.id;
  const notify = useNotify();
  const wide = useMediaQuery("(min-width: 1024px)");
  const [online, setOnline] = useState(false);
  const [source, setSource] = useState<"sim" | "gps">("sim");
  const [speedKmh, setSpeedKmh] = useState(25);
  const [fast, setFast] = useState(false);
  const [pos, setPos] = useState<P | null>(null);
  const [lastPing, setLastPing] = useState<{ at: number; ok: boolean; code?: string } | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const posRef = useRef<P | null>(null);
  posRef.current = pos;

  const profile = useQuery({ queryKey: ["rider", id], queryFn: () => api(`/api/riders/${id}`, { token }), refetchInterval: 3000 });
  const p = profile.data;

  // Start from the last stored position, else the city centre. Restore the server's availability once,
  // on first load only: re-applying it on every refetch could undo a switch the rider just made.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (!p) return;
    if (!posRef.current) setPos(p.location ? { lat: p.location.lat, lng: p.location.lng } : BENGALURU);
    if (!restored) {
      setRestored(true); // in the same update as `online`: the switch unlocks only with the saved state in place
      if (p.availability === "ONLINE" && p.online) setOnline(true);
    }
  }, [p, restored]);

  const fetchOffers = useCallback(async () => {
    try {
      const r = await api<{ offers: Omit<Offer, "deadline">[] }>(`/api/riders/${id}/offers`, { token });
      const t = Date.now();
      setOffers(r.offers.map((o) => ({ ...o, deadline: t + o.seconds_left * 1000 })));
    } catch {
      /* keep the last list; the next poll retries */
    }
  }, [id, token]);

  // Next planned stops, first one first.
  const orders: any[] = p?.active_orders ?? [];
  const planned = ((p?.route?.stops ?? []) as Stop[]).filter((s) => orders.some((o) => o.id === s.order_id));
  const stops: Stop[] = planned.length ? planned : orders.map((o) => (o.status === "PICKED_UP" ? { kind: "DROPOFF", ...o.dropoff, order_id: o.id } : { kind: "PICKUP", ...o.pickup, order_id: o.id }));
  const target = stops[0] ?? null;

  // The road path to the next stop, refreshed now and then in case the rider leaves it.
  const nav = useQuery<{ path: Route | null }>({
    queryKey: ["navigation", id, target?.order_id, target?.kind],
    queryFn: () => api(`/api/riders/${id}/navigation`, { token }),
    enabled: online && !!target,
    refetchInterval: 15_000,
  });
  const path = target ? nav.data?.path ?? null : null;
  const goal = useRef({ target, path });
  goal.current = { target, path };

  const status = useEventStream(online ? "/api/events/stream" : null, token, (m) => {
    if (m.event.startsWith("offer_")) void fetchOffers();
    if (["rider_assigned", "order_status", "order_delivered", "order_cancelled", "route_updated"].includes(m.event)) void profile.refetch();
    if (m.event === "order_cancelled") notify.info(`Order #${shortId(m.data.order_id)} was cancelled`);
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

  // Device GPS.
  useEffect(() => {
    if (!online || source !== "gps") return;
    if (!("geolocation" in navigator)) {
      notify.error("This browser can't share your location");
      setSource("sim");
      return;
    }
    const w = navigator.geolocation.watchPosition(
      (g) => setPos({ lat: g.coords.latitude, lng: g.coords.longitude }),
      (err) => { notify.error(`Location is not available: ${err.message}`); setSource("sim"); },
      { enableHighAccuracy: true, maximumAge: 2000 },
    );
    return () => navigator.geolocation.clearWatch(w);
  }, [online, source, notify]);

  // Simulated ride: one step a second along the path.
  useEffect(() => {
    if (!online || source !== "sim") return;
    const t = setInterval(() => {
      const { target, path } = goal.current;
      if (posRef.current && target) setPos(advance(posRef.current, target, path, (speedKmh / 3.6) * (fast ? FAST_FORWARD : 1)));
    }, 1000);
    return () => clearInterval(t);
  }, [online, source, speedKmh, fast]);

  // Location pings to the API every 5 s while online.
  const lastSent = useRef<P | null>(null);
  useEffect(() => {
    if (!online) return;
    const send = async () => {
      const cur = posRef.current;
      if (!cur) return;
      const prev = lastSent.current;
      const moved = prev ? haversine(prev, cur) : 0;
      try {
        await api(`/api/riders/${id}/location`, {
          token,
          body: { lat: cur.lat, lng: cur.lng, recorded_at: new Date().toISOString(), ...(prev && moved > 2 ? { heading: Math.round(bearing(prev, cur)), speed: moved / (PING_MS / 1000) } : {}) },
        });
        lastSent.current = cur;
        setLastPing({ at: Date.now(), ok: true });
      } catch (e) {
        setLastPing({ at: Date.now(), ok: false, code: (e as ApiError).code });
      }
    };
    void send();
    const t = setInterval(send, PING_MS);
    return () => clearInterval(t);
  }, [online, id, token]);

  async function run(key: string, fn: () => Promise<string | void>) {
    setBusy(key);
    try {
      const said = await fn();
      if (said) notify.info(said);
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
      void profile.refetch();
    }
  }
  const toggleOnline = (v: boolean) => run("online", async () => {
    if (v && posRef.current) await api(`/api/riders/${id}/location`, { token, body: { lat: posRef.current.lat, lng: posRef.current.lng } });
    await api(`/api/riders/${id}/availability`, { token, body: { online: v } });
    setOnline(v);
    if (!v) setOffers([]);
  });
  const respond = (o: Offer, action: "accept" | "reject") => run(o.offer_id + action, async () => {
    try {
      await api(`/api/riders/${id}/offers/${o.offer_id}/${action}`, { token, body: {} });
    } finally {
      void fetchOffers();
    }
    return action === "accept" ? "The order is yours" : "Offer declined";
  });
  const complete = (orderId: string, to: "PICKED_UP" | "DELIVERED") => run(orderId + to, async () => {
    await api(`/api/orders/${orderId}/status`, { token, body: { status: to } });
    return to === "PICKED_UP" ? "Picked up. Head to the customer." : "Delivered";
  });

  const open = online ? offers.filter((o) => o.deadline > now) : [];
  // A pending offer holds a slot on the server, so the load can be higher than the number of orders.
  const held = Math.max(0, (p?.load ?? 0) - orders.length);

  const map = (
    <div className="relative h-full">
      <RiderMap className="absolute inset-0" me={pos} online={online} stops={stops} path={path} offer={open[0] ?? null} />
      {source === "sim" && online && <Text type="supporting" className="absolute left-3 top-3 rounded-sm bg-popover px-2 py-1">Simulated location</Text>}
    </div>
  );

  const panel = (
    <VStack gap={0}>
      <Section dividers={["bottom"]} padding={4}>
        <VStack gap={4}>
          <HStack hAlign="between" vAlign="center" gap={3}>
            <VStack gap={0} className="min-w-0">
              <Heading level={1} type="display-3">{online ? "You're online" : "You're offline"}</Heading>
              <Text type="supporting" hasTabularNumbers maxLines={1}>
                {!online ? "Go online to get offers" : !lastPing ? "Sending your location" : `${lastPing.ok ? "Location sent" : `Location not sent (${lastPing.code})`} ${ago(new Date(lastPing.at).toISOString(), now)}`}
              </Text>
            </VStack>
            <Switch label={online ? "Go offline" : "Go online"} isLabelHidden value={online} onChange={(v) => void toggleOnline(v)} isDisabled={!restored} isLoading={busy === "online"} />
          </HStack>
          <HStack gap={6}>
            <Metric label="Orders carried" value={orders.length} hint={held ? `${held} slot${held === 1 ? "" : "s"} held for ${held === 1 ? "an offer" : "offers"}` : `of ${p?.capacity ?? "–"} at a time`} />
            <Metric label="Delivered today" value={p?.stats.delivered_today} />
          </HStack>
        </VStack>
      </Section>

      {open.map((o) => <OfferCard key={o.offer_id} offer={o} now={now} busy={busy} onRespond={respond} />)}

      <Section dividers={["bottom"]} padding={4}>
        <VStack gap={3}>
          <Heading level={2}>{p?.route?.batched ? "Your stops (two orders on one trip)" : "Your stops"}</Heading>
          {stops.length === 0 && <Text color="secondary">{online ? "Waiting for an offer. Stay close to restaurants." : "Nothing to deliver."}</Text>}
          {stops.map((s, i) => {
            const o = orders.find((x) => x.id === s.order_id);
            if (!o) return null;
            const byRoad = i === 0 && path?.basis === "road_route";
            const away = pos && (byRoad ? remaining(pos, s, path) : haversine(pos, s));
            const [to, label] = s.kind === "PICKUP" ? (["PICKED_UP", "Picked up"] as const) : (["DELIVERED", "Mark delivered"] as const);
            const canComplete = i === 0 && (s.kind === "PICKUP" ? o.status === "READY" : o.status === "PICKED_UP");
            return (
              <Card key={s.order_id + s.kind} padding={3} variant={i === 0 ? "default" : "muted"}>
                <VStack gap={3}>
                  <HStack gap={3} vAlign="center">
                    <Badge label={String(i + 1)} variant="neutral" />
                    <StackItem size="fill">
                      <Text weight="semibold">{s.kind === "PICKUP" ? `Pick up at ${o.restaurant_name}` : `Deliver to ${o.dropoff_address ?? "the customer"}`}</Text>
                      <Text type="supporting" display="block" hasTabularNumbers>#{shortId(o.id)}{away != null && `, ${distance(away)} ${byRoad ? "by road" : "in a straight line"}`}</Text>
                    </StackItem>
                    {s.kind === "PICKUP" && <StatusBadge status={o.status} />}
                  </HStack>
                  {canComplete && <Button variant="primary" size="lg" width="100%" label={label} isLoading={busy === o.id + to} isDisabled={!!busy} onClick={() => void complete(o.id, to)} />}
                </VStack>
              </Card>
            );
          })}
          {p?.route?.batched && p.route.extra_distance_m != null && <Text type="supporting" hasTabularNumbers>The second order adds {distance(p.route.extra_distance_m)} to the trip.</Text>}
        </VStack>
      </Section>

      <Section padding={4}>
        <VStack gap={4}>
          <Heading level={2}>Location</Heading>
          <SegmentedControl label="Location source" value={source} onChange={(v) => setSource(v as "sim" | "gps")} layout="fill">
            <SegmentedControlItem value="sim" label="Simulated" />
            <SegmentedControlItem value="gps" label="This device" />
          </SegmentedControl>
          {source === "sim" && (
            <>
              <Slider label="Speed" value={speedKmh} onChange={setSpeedKmh} min={10} max={45} step={5} formatValue={(v: number) => `${v} km/h`} valueDisplay="text" />
              <Switch label="Fast-forward simulated movement" description={`${FAST_FORWARD} times faster, for demos`} value={fast} onChange={setFast} labelSpacing="spread" labelPosition="start" />
              <Text type="supporting">The simulated position follows the route to your next stop. It goes to the server every 5 seconds, as from a phone.</Text>
            </>
          )}
        </VStack>
      </Section>
    </VStack>
  );

  return (
    <RoleShell title="Rider" height={wide ? "fill" : "auto"} status={online ? <LiveStatus status={status} /> : undefined}>
      {wide ? (
        <Layout height="fill" content={<LayoutContent padding={0} isScrollable={false}>{map}</LayoutContent>} end={<LayoutPanel width={400} padding={0} hasDivider isScrollable label="Your work">{panel}</LayoutPanel>} />
      ) : (
        <>
          <div className="h-[36svh]">{map}</div>
          {panel}
        </>
      )}
    </RoleShell>
  );
}

function OfferCard({ offer: o, now, busy, onRespond }: { offer: Offer; now: number; busy: string | null; onRespond: (o: Offer, action: "accept" | "reject") => Promise<void> }) {
  const left = Math.max(0, (o.deadline - now) / 1000);
  return (
    <Section variant="muted" dividers={["bottom"]} padding={4} role="alert" aria-label={`Incoming offer for order #${shortId(o.order_id)}`}>
      <VStack gap={3}>
        <VStack gap={0}>
          <HStack hAlign="between" vAlign="center" gap={2}>
            <Heading level={2}>{o.restaurant.name}</Heading>
            {o.batch && <Badge label="On your route" variant="purple" />}
          </HStack>
          <Text color="secondary" maxLines={1}>{o.restaurant.address}</Text>
        </VStack>
        <Text hasTabularNumbers>
          {distance(o.pickup_distance_m)} to the restaurant, then {distance(o.trip_distance_m)} to the customer, in straight lines. Order value {money(o.order_total)}.
        </Text>
        {/* The countdown changes every second: keep it out of the alert's announcements. */}
        <div aria-live="off">
          <VStack gap={1}>
            <Text weight="semibold" hasTabularNumbers>{Math.ceil(left)} seconds to accept</Text>
            <ProgressBar label="Time left" isLabelHidden value={left} max={OFFER_SECONDS} variant={left < 8 ? "error" : "accent"} />
          </VStack>
        </div>
        <HStack gap={2}>
          <Button size="lg" label="Decline" isDisabled={!!busy} isLoading={busy === o.offer_id + "reject"} onClick={() => void onRespond(o, "reject")} />
          <StackItem size="fill"><Button variant="primary" size="lg" width="100%" label="Accept" isDisabled={!!busy} isLoading={busy === o.offer_id + "accept"} onClick={() => void onRespond(o, "accept")} /></StackItem>
        </HStack>
      </VStack>
    </Section>
  );
}
