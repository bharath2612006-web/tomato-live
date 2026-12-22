"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutPanel } from "@astryxdesign/core/Layout";
import { Section } from "@astryxdesign/core/Section";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Line } from "@/components/common/line";
import { ErrorState, LiveStatus, StatusBadge } from "@/components/common/status";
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
      {o ? <TrackingMap className="absolute inset-0" pickup={o.pickup} dropoff={o.dropoff} rider={terminal ? null : rider} route={terminal ? null : route} stale={stale} /> : <Skeleton height="100%" />}
      <HStack gap={2} vAlign="center" className="absolute left-3 top-3 rounded-md bg-popover pr-3 shadow-low">
        <Button variant="ghost" size="sm" label="Orders" icon={<Icon icon={ArrowLeft} size="sm" />} href="/customer/orders" />
        {!terminal && <LiveStatus status={status} />}
      </HStack>
      {route && !terminal && (
        <Text type="supporting" className="absolute bottom-2 left-3 rounded-sm bg-popover px-2 py-0.5">
          {road ? "Road route" : "Dashed line: straight-line estimate, not a road route"}
        </Text>
      )}
    </div>
  );

  const details = !o ? <VStack gap={3} padding={5}><Skeleton height={32} width="60%" /><Skeleton height={200} /></VStack> : (
    <VStack gap={0}>
      <Section dividers={["bottom"]} padding={5}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center">
            <Text type="supporting" hasTabularNumbers>Order #{shortId(o.id)}</Text>
            <StatusBadge status={o.status} />
          </HStack>
          <Headline order={o} eta={eta} />
          {eta && !terminal && o.payment_status === "PAID" && <EtaBasis eta={eta} />}
          {o.payment_status === "PENDING" && o.status === "PLACED" && (
            <Button variant="primary" size="lg" width="100%" label={`Pay ${money(o.total)}`} isLoading={busy === "pay"} onClick={pay} />
          )}
        </VStack>
      </Section>

      {o.rider && !terminal && (
        <Section dividers={["bottom"]} padding={5}>
          <HStack gap={3} vAlign="center">
            <Avatar name={o.rider.name} size="md" />
            <VStack gap={0}>
              <Text weight="semibold">{o.rider.name}</Text>
              <Text type="supporting" hasTabularNumbers>{lastPing ? `Location updated ${ago(new Date(lastPing).toISOString(), now)}` : "Waiting for the first location"}</Text>
            </VStack>
          </HStack>
          {stale && <Banner status="warning" title="The rider's position may be out of date" className="mt-3" />}
        </Section>
      )}

      <Section dividers={["bottom"]} padding={5}>
        {o.status === "CANCELLED" && (
          <Banner status="info" title={`Cancelled${o.cancelled_by ? ` by ${String(o.cancelled_by).toLowerCase()}` : ""}`} description={o.cancel_reason ?? undefined} className="mb-4" />
        )}
        <OrderProgress order={o} />
      </Section>

      <Section dividers={["bottom"]} padding={5}>
        <VStack gap={2}>
          <Heading level={2}>{o.restaurant.name}</Heading>
          {o.items?.map((i: any) => <Line key={i.id} label={`${i.quantity} × ${i.name}`} value={money(i.unit_price * i.quantity)} />)}
          <Line label="Delivery" value={money(o.delivery_fee)} />
          <Line label="Total" value={money(o.total)} isStrong />
          <Line label="Payment" value={<StatusBadge status={o.payment_status} />} />
          {o.dropoff.address && <Text type="supporting">Delivering to {o.dropoff.address}</Text>}
        </VStack>
      </Section>

      <Section dividers={["bottom"]} padding={5}>
        <Collapsible trigger="Help with this order" defaultIsOpen={false}>
          <div className="h-96"><SupportChat token={token} orderId={id} /></div>
        </Collapsible>
      </Section>

      {(o.status === "PLACED" || o.status === "ACCEPTED") && (
        <VStack gap={2} padding={5}>
          <Button variant="destructive" width="100%" label="Cancel order" onClick={() => setCancelOpen(true)} />
          <Text type="supporting">You can cancel until the food is ready.</Text>
        </VStack>
      )}
    </VStack>
  );

  return (
    <CustomerShell height={wide ? "fill" : "auto"}>
      {wide ? (
        <Layout height="fill" content={<LayoutContent padding={0} isScrollable={false}>{map}</LayoutContent>} end={<LayoutPanel width={420} padding={0} hasDivider isScrollable label="Order status">{details}</LayoutPanel>} />
      ) : (
        <>
          <div className="h-[46svh]">{map}</div>
          {details}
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
  const title = (t: string) => <Heading level={1} type="display-3">{t}</Heading>;
  if (o.status === "DELIVERED") return title(`Delivered at ${shortTime(o.delivered_at)}`);
  if (o.status === "CANCELLED") return title("Order cancelled");
  if (o.payment_status !== "PAID") return title(o.payment_status === "FAILED" ? "Payment failed" : "Waiting for payment");
  return (
    <VStack gap={0}>
      <Text color="secondary">{STAGE_COPY[eta?.stage ?? "AWAITING_RESTAURANT"]}</Text>
      {eta?.eta_minutes == null ? title("No arrival time yet") : (
        <HStack gap={2} vAlign="end">
          <Heading level={1} type="display-2">{eta.eta_minutes} min</Heading>
          <Text color="secondary" hasTabularNumbers className="pb-1">arriving {shortTime(eta.eta_at ?? new Date(Date.now() + eta.eta_minutes * 60_000).toISOString())}</Text>
        </HStack>
      )}
    </VStack>
  );
}

/** Says what the arrival time is based on, so an estimate never looks like a measured route. */
function EtaBasis({ eta }: { eta: Eta }) {
  if (eta.remaining_m == null) return eta.note ? <Text type="supporting">{eta.note}</Text> : null;
  return (
    <VStack gap={0}>
      <Text type="supporting" hasTabularNumbers>
        {distance(eta.remaining_m)} left {eta.basis === "road_route" ? "by road" : "(estimated from the straight-line distance)"}{eta.batched && ", on a shared trip"}
      </Text>
      {/* The heading already states the stage; the note only adds something when the time is uncertain. */}
      {eta.confidence !== "high" && <Text type="supporting">{eta.note}</Text>}
    </VStack>
  );
}
