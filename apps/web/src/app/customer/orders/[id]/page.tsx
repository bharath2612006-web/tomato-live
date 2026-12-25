"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useParams } from "next/navigation";
import { ViewTransition, useEffect, useState } from "react";
import { Leaf } from "@/components/common/leaf";
import { Line } from "@/components/common/line";
import { AnimatedNumber } from "@/components/common/metric";
import { ErrorState, LiveStatus, StatusBadge, statusLabel } from "@/components/common/status";
import { Stamp, Ticket, TicketPart } from "@/components/common/ticket";
import { CustomerShell } from "@/components/customer/customer-shell";
import { OrderProgress } from "@/components/customer/order-progress";
import { TrackingMap } from "@/components/customer/tracking-map";
import type { Route } from "@/components/map/route";
import { SupportChat } from "@/components/support/support-chat";
import { api } from "@/lib/api";
import { ago, distance, money, shortId, shortTime } from "@/lib/format";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Eta = { stage: string; eta_minutes: number | null; eta_at?: string | null; remaining_m: number | null; confidence: string; note: string; stale_location: boolean; location_age_s: number | null; batched: boolean; basis: string };
type RiderLoc = { rider_id: string; name?: string; lat: number; lng: number; last_seen?: string };

// Room for the ticket that floats over the map.
const WIDE_FRAME = { top: 90, bottom: 60, left: 70, right: 500 };
const NARROW_FRAME = { top: 110, bottom: 60, left: 60, right: 50 };

const STAGE_COPY: Record<string, string> = {
  AWAITING_RESTAURANT: "Waiting for the restaurant",
  PREPARING: "Your food is being prepared",
  FINDING_RIDER: "Finding a rider nearby",
  TO_RESTAURANT: "Rider is heading to the restaurant",
  TO_CUSTOMER: "Rider is on the way to you",
};

export default function TrackOrder() {
  const { id } = useParams<{ id: string }>();
  const token = useRoleSession("CUSTOMER").session!.token;
  const qc = useQueryClient();
  const notify = useNotify();
  const wide = useMediaQuery("(min-width: 1024px)");
  const order = useQuery({ queryKey: ["order", id], queryFn: () => api(`/api/orders/${id}`, { token }) });
  const [rider, setRider] = useState<RiderLoc | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [eta, setEta] = useState<Eta | null>(null);
  const [lastPing, setLastPing] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [cancelOpen, setCancelOpen] = useState(false);
  const [busy, setBusy] = useState<"cancel" | "pay" | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const status = useEventStream(`/api/orders/${id}/track`, token, (m) => {
    switch (m.event) {
      case "snapshot":
        qc.setQueryData(["order", id], m.data.order);
        setRider(m.data.rider_location);
        setRoute(m.data.route);
        setEta(m.data.eta);
        if (m.data.rider_location?.last_seen) setLastPing(new Date(m.data.rider_location.last_seen).getTime());
        break;
      case "rider_location":
        setRider((r) => ({ ...(r ?? {}), ...m.data }));
        setLastPing(Date.now());
        break;
      case "rider_unassigned":
        setRider(null);
        setRoute(null);
        void qc.invalidateQueries({ queryKey: ["order", id] });
        break;
      case "route_updated":
        setRoute(m.data.route);
        break;
      case "eta_updated":
        setEta(m.data);
        break;
      case "order_delivered":
      case "order_cancelled":
        setRider(null);
        setRoute(null);
        void qc.invalidateQueries({ queryKey: ["order", id] });
        break;
      case "heartbeat":
        break;
      default:
        void qc.invalidateQueries({ queryKey: ["order", id] });
    }
  }, { endOn: ["order_delivered", "order_cancelled"] });

  async function run(action: "cancel" | "pay", fn: () => Promise<void>) {
    setBusy(action);
    try {
      await fn();
      void order.refetch();
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
    }
  }
  const cancel = () => run("cancel", async () => {
    await api(`/api/orders/${id}/status`, { token, body: { status: "CANCELLED", reason: "Cancelled by customer" } });
    setCancelOpen(false);
    notify.info("Order cancelled");
  });
  const pay = () => run("pay", async () => {
    const r = await api("/api/payments/mock/checkout", { token, body: { order_id: id } });
    if (r.webhook_status >= 300) notify.error(`The payment was not confirmed (${r.webhook_response?.error?.code ?? r.webhook_status})`);
    else notify.info("Payment confirmed");
  });

  if (order.error) return <CustomerShell><ErrorState error={order.error} onRetry={() => order.refetch()} /></CustomerShell>;

  const o = order.data;
  const terminal = o?.status === "DELIVERED" || o?.status === "CANCELLED";
  const stale = !!rider && lastPing != null && now - lastPing > 20_000;
  const road = route?.basis === "road_route";

  const map = (
    <div className="relative h-full">
      {o ? <TrackingMap className="absolute inset-0" padding={wide ? WIDE_FRAME : NARROW_FRAME} pickup={o.pickup} dropoff={o.dropoff} rider={terminal ? null : rider} route={terminal ? null : route} stale={stale} /> : <Skeleton height="100%" />}
      <VStack gap={2} hAlign="start" className="absolute left-3 top-3">
      <HStack gap={2} vAlign="center" className="rounded-md bg-popover pr-3 shadow-med">
        <Button variant="ghost" size="sm" label="Orders" icon={<Icon icon={ArrowLeft} size="sm" />} href="/customer/orders" />
        {!terminal && <LiveStatus status={status} />}
      </HStack>
      {route && !terminal && (
        <Text type="supporting" className="rounded-md bg-popover px-2.5 py-1 shadow-med">
          {road ? "Road route" : "Dashed line: straight-line estimate, not a road route"}
        </Text>
      )}
      </VStack>
    </div>
  );

  const details = !o ? <Ticket><TicketPart><VStack gap={3}><Skeleton height={64} width="60%" /><Skeleton height={240} /></VStack></TicketPart></Ticket> : (
    <Ticket>
      <TicketPart>
        <VStack gap={4}>
          <HStack hAlign="between" vAlign="center">
            <Text type="supporting" hasTabularNumbers>Order #{shortId(o.id)}</Text>
            {!terminal && <StatusBadge status={o.status} />}
          </HStack>
          <Headline order={o} eta={eta} />
          {!terminal && o.payment_status === "PAID" && <Stages order={o} />}
          {eta && !terminal && o.payment_status === "PAID" && <EtaBasis eta={eta} />}
          {o.payment_status === "PENDING" && o.status === "PLACED" && (
            <Button variant="primary" size="lg" width="100%" elevation="med" label={`Pay ${money(o.total)}`} isLoading={busy === "pay"} onClick={pay} />
          )}
        </VStack>
      </TicketPart>

      <AnimatePresence initial={false}>
        {o.rider && !terminal && (
          <motion.div key="rider" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
            <Leaf className="px-5 py-4">
              <HStack gap={3} vAlign="center">
                <Avatar name={o.rider.name} size="md" />
                <VStack gap={0}>
                  <Heading level={2}>{o.rider.name}</Heading>
                  <Text type="supporting" hasTabularNumbers>{lastPing ? `Location updated ${ago(new Date(lastPing).toISOString(), now)}` : "Waiting for the first location"}</Text>
                </VStack>
              </HStack>
              {stale && <Banner status="warning" title="The rider's position may be out of date" className="mt-3" />}
            </Leaf>
          </motion.div>
        )}
      </AnimatePresence>

      <TicketPart>
        {o.status === "CANCELLED" && (
          <Banner status="info" title={`Cancelled${o.cancelled_by ? ` ${o.cancelled_by === "SYSTEM" ? "automatically" : `by ${String(o.cancelled_by).toLowerCase()}`}` : ""}`} description={o.cancel_reason ?? undefined} className="mb-4" />
        )}
        <OrderProgress order={o} />
      </TicketPart>

      <TicketPart torn>
        <VStack gap={2}>
          <Heading level={2} type="display-3">{o.restaurant.name}</Heading>
          {o.items?.map((i: any) => <Line key={i.id} label={`${i.quantity} × ${i.name}`} value={money(i.unit_price * i.quantity)} />)}
          <Line label="Delivery" value={money(o.delivery_fee)} />
          <HStack hAlign="between" vAlign="center" className="pt-2">
            <VStack gap={1}>
              <Text weight="bold">Total</Text>
              <span className="figure text-3xl">{money(o.total)}</span>
            </VStack>
            <Stamp label={statusLabel(o.payment_status)} ink={o.payment_status === "PAID" ? "success" : o.payment_status === "FAILED" ? "accent" : "muted"} />
          </HStack>
          {o.dropoff.address && <Text type="supporting">Delivering to {o.dropoff.address}</Text>}
        </VStack>
      </TicketPart>

      <TicketPart torn>
        <Collapsible trigger="Help with this order" defaultIsOpen={false}>
          <div className="flex h-96 flex-col"><SupportChat token={token} orderId={id} /></div>
        </Collapsible>
      </TicketPart>

      {(o.status === "PLACED" || o.status === "ACCEPTED") && (
        <TicketPart torn>
          <VStack gap={2}>
            <Button variant="destructive" width="100%" label="Cancel order" onClick={() => setCancelOpen(true)} />
            <Text type="supporting">You can cancel until the food is ready.</Text>
          </VStack>
        </TicketPart>
      )}
    </Ticket>
  );

  return (
    <CustomerShell height={wide ? "fill" : "auto"}>
      {wide ? (
        <div className="relative h-full overflow-hidden">
          <div className="absolute inset-0">{map}</div>
          <div role="complementary" aria-label="Order status" className="pointer-events-none absolute inset-y-0 right-0 w-[440px] overflow-y-auto px-4 pb-10 pt-5 [scrollbar-width:none]">
            <ViewTransition name="order-ticket" share="sheet" default="none"><div className="pointer-events-auto">{details}</div></ViewTransition>
          </div>
        </div>
      ) : (
        <>
          <div className="h-[52svh]">{map}</div>
          <div className="relative z-1 mx-auto -mt-2 max-w-xl px-3 pb-8">{details}</div>
        </>
      )}
      <AlertDialog
        isOpen={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Cancel this order?"
        description={`${o?.payment_status === "PAID" ? `Your payment of ${money(o?.total)} will be marked for refund.` : "You have not been charged."} You can't undo this.`}
        cancelLabel="Keep order"
        actionLabel="Cancel order"
        isActionLoading={busy === "cancel"}
        onAction={cancel}
      />
    </CustomerShell>
  );
}

function Headline({ order: o, eta }: { order: any; eta: Eta | null }) {
  const title = (t: string) => <Heading level={1} type="display-2">{t}</Heading>;
  if (o.status === "DELIVERED") return <VStack gap={3} hAlign="start"><Stamp label="Delivered" ink="success" className="mt-1" />{title(`Delivered at ${shortTime(o.delivered_at)}`)}</VStack>;
  if (o.status === "CANCELLED") return title("Order cancelled");
  if (o.payment_status !== "PAID") return title(o.payment_status === "FAILED" ? "Payment failed" : "Waiting for payment");
  return (
    <VStack gap={2}>
      <Text weight="semibold">{STAGE_COPY[eta?.stage ?? "AWAITING_RESTAURANT"]}</Text>
      {eta?.eta_minutes == null ? title("No arrival time yet") : (
        <HStack gap={3} vAlign="end">
          <h1 className="figure text-7xl text-accent"><AnimatedNumber value={eta.eta_minutes} /><span className="sr-only"> minutes to go</span></h1>
          <VStack gap={0} className="pb-0.5">
            <Text weight="bold">min</Text>
            <Text color="secondary" hasTabularNumbers>arriving {shortTime(eta.eta_at ?? new Date(Date.now() + eta.eta_minutes * 60_000).toISOString())}</Text>
          </VStack>
        </HStack>
      )}
    </VStack>
  );
}

/** Four stretches of the trip. Each fills when its real event has happened; the current one is half full. */
function Stages({ order: o }: { order: any }) {
  const done = [o.accepted_at, o.ready_at, o.picked_up_at, o.delivered_at];
  const current = done.findIndex((d) => !d);
  return (
    <HStack gap={1} aria-hidden>
      {done.map((d, i) => (
        <div key={i} className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
          <motion.div className="h-full origin-left rounded-full bg-(--color-accent)" initial={false} animate={{ scaleX: d ? 1 : i === current ? 0.45 : 0 }} transition={{ type: "spring", stiffness: 120, damping: 22 }} />
        </div>
      ))}
    </HStack>
  );
}

/** Says what the arrival time is based on, so an estimate never looks like a measured route. */
function EtaBasis({ eta }: { eta: Eta }) {
  if (eta.remaining_m == null) return eta.note ? <Text type="supporting">{eta.note}</Text> : null;
  return (
    <VStack gap={0}>
      <Text type="supporting" hasTabularNumbers>
        {distance(eta.remaining_m)} left {eta.basis === "road_route" ? "by road" : "(estimated from the straight-line distance)"}{eta.batched && ". This trip is shared, so your rider may make another stop."}
      </Text>
      {/* The heading already states the stage; the note only adds something when the time is uncertain. */}
      {eta.confidence !== "high" && <Text type="supporting">{eta.note}</Text>}
    </VStack>
  );
}
