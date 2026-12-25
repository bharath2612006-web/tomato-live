"use client";

import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Layout, LayoutContent, LayoutPanel } from "@astryxdesign/core/Layout";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Slider } from "@astryxdesign/core/Slider";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { Leaf } from "@/components/common/leaf";
import { AnimatedNumber } from "@/components/common/metric";
import { LiveStatus, StatusBadge } from "@/components/common/status";
import { Ticket, TicketPart } from "@/components/common/ticket";
import type { P } from "@/components/map/map-canvas";
import { RiderMap } from "@/components/map/rider-map";
import type { Route } from "@/components/map/route";
import { RoleShell } from "@/components/shell/role-shell";
import { api } from "@/lib/api";
import { ago, distance, money, shortId } from "@/lib/format";
import { haversine, remaining } from "@/lib/geo";
import { useNotify } from "@/lib/notify";
import { FAST_FORWARD, useRide, type Stop } from "@/lib/ride";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Offer = { offer_id: string; order_id: string; expires_at: string; seconds_left: number; pickup_distance_m: number; trip_distance_m: number; batch: boolean; order_total: number; restaurant: { name: string; address: string }; pickup: P; dropoff: P; deadline: number };

const OFFER_SECONDS = 30;

export default function RiderApp() {
  const { session } = useRoleSession("RIDER");
  const token = session!.token;
  const id = session!.user.id;
  const notify = useNotify();
  const wide = useMediaQuery("(min-width: 1024px)");
  const { online, setOnline, restored, settings: { source, speedKmh, fast }, setSettings, pos, lastPing, profile, p, orders, stops, path } = useRide();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const fetchOffers = useCallback(async () => {
    try {
      const r = await api<{ offers: Omit<Offer, "deadline">[] }>(`/api/riders/${id}/offers`, { token });
      const t = Date.now();
      setOffers(r.offers.map((o) => ({ ...o, deadline: t + o.seconds_left * 1000 })));
    } catch {
      /* keep the last list; the next poll retries */
    }
  }, [id, token]);

  const status = useEventStream(online ? "/api/events/stream" : null, token, (m) => {
    if (m.event.startsWith("offer_")) void fetchOffers();
    if (["rider_assigned", "rider_unassigned", "order_status", "order_delivered", "order_cancelled", "route_updated"].includes(m.event)) void profile.refetch();
    if (m.event === "rider_unassigned") notify.info(`Order #${shortId(m.data.order_id)} was taken back because your location stopped updating`);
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
    if (v && pos) await api(`/api/riders/${id}/location`, { token, body: { lat: pos.lat, lng: pos.lng } });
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

  const offerViews = (
    <AnimatePresence>
      {(wide ? open : open.slice(0, 1)).map((o) => <OfferTicket key={o.offer_id} offer={o} more={wide ? 0 : open.length - 1} now={now} busy={busy} onRespond={respond} fromBelow={!wide} />)}
    </AnimatePresence>
  );

  const map = (
    <div className="relative h-full">
      <RiderMap className="absolute inset-0" me={pos} online={online} stops={stops} path={path} offer={open[0] ?? null} />
      {source === "sim" && online && <Text type="supporting" className="absolute left-3 top-3 rounded-md bg-popover px-2.5 py-1 shadow-med">Simulated location</Text>}
    </div>
  );

  const [first, ...later] = stops;
  const panel = (
    <VStack gap={0}>
      <Leaf className="px-5 py-4">
        <VStack gap={4}>
          <HStack hAlign="between" vAlign="center" gap={3}>
            <VStack gap={0} className="min-w-0">
              <Heading level={1} type="display-2">{online ? "You're online" : "You're offline"}</Heading>
              <Text type="supporting" hasTabularNumbers maxLines={1}>
                {!online ? "Go online to get offers" : !lastPing ? "Sending your location" : `${lastPing.ok ? "Location sent" : `Location not sent (${lastPing.code})`} ${ago(new Date(lastPing.at).toISOString(), now)}`}
              </Text>
            </VStack>
            <Switch label={online ? "Go offline" : "Go online"} isLabelHidden value={online} onChange={(v) => void toggleOnline(v)} isDisabled={!restored} isLoading={busy === "online"} />
          </HStack>
          <HStack gap={8} vAlign="end">
            <VStack gap={1.5}>
              <HStack gap={1} aria-hidden>
                {Array.from({ length: p?.capacity ?? 0 }, (_, i) => (
                  <motion.span key={i} className="h-3 w-9 rounded-sm" initial={false} animate={{ backgroundColor: i < orders.length ? "var(--color-accent)" : i < orders.length + held ? "var(--tl-turmeric)" : "rgb(255 255 255 / 0.18)" }} />
                ))}
              </HStack>
              <Text hasTabularNumbers>
                {orders.length} of {p?.capacity ?? "–"} slots full{held > 0 && `, ${held} held for ${held === 1 ? "an offer" : "offers"}`}
              </Text>
            </VStack>
            <HStack gap={2} vAlign="end">
              <span className="figure text-3xl"><AnimatedNumber value={p?.stats.delivered_today} /></span>
              <Text>delivered today</Text>
            </HStack>
          </HStack>
        </VStack>
      </Leaf>

      {wide && offerViews}

      <VStack gap={4} padding={5}>
        <Heading level={2} type="display-3">{p?.route?.batched ? "Your stops, two orders" : "Your stops"}</Heading>
        {!first && <Text color="secondary">{online ? "Waiting for an offer. Stay close to restaurants." : "Nothing to deliver."}</Text>}
        <AnimatePresence mode="popLayout" initial={false}>
          {first && <NextStop key={first.order_id + first.kind} stop={first} order={orders.find((x) => x.id === first.order_id)} pos={pos} path={path} busy={busy} onDone={complete} />}
        </AnimatePresence>
        {later.length > 0 && (
          <ol>
            {later.map((s, i) => {
              const o = orders.find((x) => x.id === s.order_id);
              if (!o) return null;
              return (
                <li key={s.order_id + s.kind} className="flex items-center gap-4 border-t border-border py-3">
                  <span className="figure w-6 text-center text-2xl text-secondary">{i + 2}</span>
                  <VStack gap={0} className="min-w-0 flex-1">
                    <Text weight="semibold" maxLines={1}>{stopName(s, o)}</Text>
                    <Text type="supporting" hasTabularNumbers>#{shortId(o.id)}{pos && `, ${distance(haversine(pos, s))} in a straight line`}</Text>
                  </VStack>
                  {s.kind === "PICKUP" && <StatusBadge status={o.status} />}
                </li>
              );
            })}
          </ol>
        )}
        {p?.route?.batched && p.route.extra_distance_m != null && <Text type="supporting" hasTabularNumbers>The second order adds {distance(p.route.extra_distance_m)} to the trip.</Text>}
      </VStack>

      <VStack gap={4} padding={5} className="border-t border-border">
        <Heading level={2}>Location</Heading>
        <SegmentedControl label="Location source" value={source} onChange={(v) => setSettings((s) => ({ ...s, source: v as "sim" | "gps" }))} layout="fill">
          <SegmentedControlItem value="sim" label="Simulated" />
          <SegmentedControlItem value="gps" label="This device" />
        </SegmentedControl>
        {source === "sim" && (
          <>
            <Slider label="Speed" value={speedKmh} onChange={(v: number) => setSettings((s) => ({ ...s, speedKmh: v }))} min={10} max={45} step={5} formatValue={(v: number) => `${v} km/h`} valueDisplay="text" />
            <Switch label="Fast-forward simulated movement" description={`${FAST_FORWARD} times faster, for demos`} value={fast} onChange={(v) => setSettings((s) => ({ ...s, fast: v }))} labelSpacing="spread" labelPosition="start" />
            <Text type="supporting">The simulated position follows the route to your next stop. It goes to the server every 5 seconds, as from a phone, also while this tab is in the background.</Text>
          </>
        )}
      </VStack>
    </VStack>
  );

  return (
    <RoleShell title="Rider" height={wide ? "fill" : "auto"} status={online ? <LiveStatus status={status} /> : undefined}>
      {wide ? (
        <Layout height="fill" content={<LayoutContent padding={0} isScrollable={false}>{map}</LayoutContent>} end={<LayoutPanel width={420} padding={0} hasDivider isScrollable label="Your work" className="bg-body">{panel}</LayoutPanel>} />
      ) : (
        <>
          <div className="h-[40svh]">{map}</div>
          {panel}
          <div className="pointer-events-none fixed inset-x-0 bottom-0 z-20 mx-auto max-w-xl">{offerViews}</div>
        </>
      )}
    </RoleShell>
  );
}

const stopName = (s: Stop, o: any) => (s.kind === "PICKUP" ? `Pick up at ${o.restaurant_name}` : `Deliver to ${o.dropoff_address ?? "the customer"}`);

/** The stop the rider is heading to now, with its one action. */
function NextStop({ stop: s, order: o, pos, path, busy, onDone }: { stop: Stop; order: any; pos: P | null; path: Route | null; busy: string | null; onDone: (orderId: string, to: "PICKED_UP" | "DELIVERED") => Promise<void> }) {
  const isPresent = useIsPresent();
  if (!o) return null;
  const byRoad = path?.basis === "road_route";
  const away = pos && (byRoad ? remaining(pos, s, path) : haversine(pos, s));
  const pickup = s.kind === "PICKUP";
  const [to, label] = pickup ? (["PICKED_UP", "Picked up"] as const) : (["DELIVERED", "Mark delivered"] as const);
  const canComplete = pickup ? o.status === "READY" : o.status === "PICKED_UP";
  return (
    <motion.div inert={!isPresent} initial={{ x: 60, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: -60, opacity: 0 }} transition={{ type: "spring", stiffness: 320, damping: 30 }}>
      <Ticket>
        <TicketPart>
          <VStack gap={3}>
            <HStack hAlign="between" vAlign="center">
              <Text type="supporting" hasTabularNumbers>Order #{shortId(o.id)}</Text>
              {pickup && <StatusBadge status={o.status} />}
            </HStack>
            <Heading level={3} type="display-3">{stopName(s, o)}</Heading>
            {away != null && (
              <HStack gap={2} vAlign="end">
                <span className="figure text-5xl text-accent">{distance(away)}</span>
                <Text color="secondary">{byRoad ? "by road" : "in a straight line"}</Text>
              </HStack>
            )}
          </VStack>
        </TicketPart>
        {canComplete && (
          <TicketPart torn>
            <Button variant="primary" size="lg" width="100%" elevation="med" label={label} isLoading={busy === o.id + to} isDisabled={!!busy} onClick={() => void onDone(o.id, to)} />
          </TicketPart>
        )}
      </Ticket>
    </motion.div>
  );
}

const RING = 2 * Math.PI * 44;

/** An incoming offer. The ring empties at the server's deadline; the ticket drops away when it is answered or expires. */
function OfferTicket({ offer: o, more, now, busy, onRespond, fromBelow }: { offer: Offer; more: number; now: number; busy: string | null; onRespond: (o: Offer, action: "accept" | "reject") => Promise<void>; fromBelow: boolean }) {
  const isPresent = useIsPresent();
  const left = Math.max(0, (o.deadline - now) / 1000);
  const hurry = left < 8;
  const away = fromBelow ? { y: "105%" } : { y: -40, opacity: 0 };
  return (
    <motion.div
      role={isPresent ? "alert" : undefined}
      aria-label={isPresent ? `Incoming offer for order #${shortId(o.order_id)}` : undefined}
      inert={!isPresent}
      // On a phone the page behind must not show through the ticket's torn edge.
      className={`pointer-events-auto relative p-3 ${fromBelow ? "before:absolute before:inset-x-0 before:bottom-0 before:h-14 before:bg-body" : ""}`}
      initial={away}
      animate={{ y: 0, opacity: 1 }}
      exit={away}
      transition={{ type: "spring", stiffness: 340, damping: 32 }}
    >
      <Ticket>
        <TicketPart>
          <HStack gap={4} vAlign="center">
            {/* The countdown changes every second: keep it out of the alert's announcements. */}
            <div aria-live="off" className={`relative size-28 shrink-0 ${hurry ? "text-accent" : ""}`}>
              <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden>
                <circle cx="50" cy="50" r="44" fill="none" strokeWidth="9" stroke="var(--color-background-muted)" />
                <circle cx="50" cy="50" r="44" fill="none" strokeWidth="9" strokeLinecap="round" stroke={hurry ? "var(--color-accent)" : "var(--tl-available)"} strokeDasharray={RING} strokeDashoffset={RING * (1 - Math.min(1, left / OFFER_SECONDS))} style={{ transition: "stroke-dashoffset 250ms linear, stroke 300ms" }} />
              </svg>
              <span className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="figure text-4xl">{Math.ceil(left)}</span>
                <span className="text-xs">seconds</span>
              </span>
            </div>
            <VStack gap={1} className="min-w-0">
              <Text type="supporting">{o.batch ? "Second order on your route" : "New offer"}{more > 0 && `, ${more} more waiting`}</Text>
              <Heading level={2} type="display-3" maxLines={2}>{o.restaurant.name}</Heading>
              <Text color="secondary" maxLines={1}>{o.restaurant.address}</Text>
            </VStack>
          </HStack>
        </TicketPart>
        <TicketPart torn>
          <HStack gap={6}>
            <Leg value={distance(o.pickup_distance_m)} label="to the restaurant" />
            <Leg value={distance(o.trip_distance_m)} label="to the customer" />
            <Leg value={money(o.order_total)} label="order value" />
          </HStack>
          <Text type="supporting" className="pt-2">Distances are in straight lines.</Text>
        </TicketPart>
        <TicketPart>
          <HStack gap={2}>
            <Button size="lg" label="Decline" isDisabled={!!busy} isLoading={busy === o.offer_id + "reject"} onClick={() => void onRespond(o, "reject")} />
            <StackItem size="fill"><Button variant="primary" size="lg" width="100%" elevation="med" label="Accept" isDisabled={!!busy} isLoading={busy === o.offer_id + "accept"} onClick={() => void onRespond(o, "accept")} /></StackItem>
          </HStack>
        </TicketPart>
      </Ticket>
    </motion.div>
  );
}

function Leg({ value, label }: { value: string; label: string }) {
  return (
    <VStack gap={1}>
      <span className="figure text-2xl">{value}</span>
      <Text type="supporting">{label}</Text>
    </VStack>
  );
}
