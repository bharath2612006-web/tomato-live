"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { useQuery } from "@tanstack/react-query";
import { Crosshair, X } from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { ErrorState, StatusBadge } from "@/components/common/status";
import { Ticket, TicketPart } from "@/components/common/ticket";
import { api } from "@/lib/api";
import { ago, clock, distance, duration, money, sentence, shortId } from "@/lib/format";
import type { MapData, Selection } from "./types";

type Select = (s: Selection) => void;

export function DetailPanel({ selection, data, token, follow, onFollow, onClose, onSelect }: {
  selection: NonNullable<Selection>;
  data: MapData | undefined;
  token: string;
  follow: string | null;
  onFollow: (id: string | null) => void;
  onClose: () => void;
  onSelect: Select;
}) {
  const close = <IconButton variant="ghost" size="sm" label="Close details" icon={<Icon icon={X} size="sm" />} onClick={onClose} />;
  const { kind, id } = selection;
  return (
    <motion.div key={kind + id} className="p-3" initial={{ opacity: 0, y: -18 }} animate={{ opacity: 1, y: 0 }} transition={{ type: "spring", stiffness: 380, damping: 32 }}>
      <Ticket>
        {kind === "rider" ? <RiderDetail id={id} token={token} follow={follow === id} onFollow={onFollow} onSelect={onSelect} close={close} />
          : kind === "order" ? <OrderDetail id={id} token={token} onSelect={onSelect} close={close} />
          : kind === "restaurant" ? <RestaurantDetail id={id} data={data} onSelect={onSelect} close={close} />
          : <ZoneDetail id={id} data={data} close={close} />}
      </Ticket>
    </motion.div>
  );
}

function Top({ title, subtitle, badge, close, children }: { title: string; subtitle?: string; badge?: ReactNode; close: ReactNode; children?: ReactNode }) {
  return (
    <TicketPart>
      <VStack gap={3}>
        <HStack hAlign="between" vAlign="start" gap={2}>
          <VStack gap={0} className="min-w-0">
            <Heading level={2} type="display-2" maxLines={2}>{title}</Heading>
            {subtitle && <Text type="supporting" hasTabularNumbers>{subtitle}</Text>}
          </VStack>
          <HStack gap={2} vAlign="center">{badge}{close}</HStack>
        </HStack>
        {children}
      </VStack>
    </TicketPart>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <TicketPart torn>
      <VStack gap={2}>
        <Heading level={3}>{title}</Heading>
        {children}
      </VStack>
    </TicketPart>
  );
}

const Loading = () => <VStack gap={3} padding={4}><Skeleton height={28} width="60%" /><Skeleton height={16} /><Skeleton height={96} /></VStack>;
const None = ({ children }: { children: string }) => <Text color="secondary">{children}</Text>;

function OrderList({ orders, onSelect }: { orders: Array<{ id: string; label: string; status: string }>; onSelect: Select }) {
  if (!orders.length) return <None>No open orders.</None>;
  return (
    <List edge="outset" density="compact" hasDividers>
      {orders.map((o) => <ListItem key={o.id} label={o.label} endContent={<StatusBadge status={o.status} />} onClick={() => onSelect({ kind: "order", id: o.id })} />)}
    </List>
  );
}

function RiderDetail({ id, token, follow, onFollow, onSelect, close }: { id: string; token: string; follow: boolean; onFollow: (id: string | null) => void; onSelect: Select; close: ReactNode }) {
  const q = useQuery({ queryKey: ["ops-rider", id], queryFn: () => api(`/api/ops/riders/${id}`, { token }), refetchInterval: 3000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const r = q.data;
  const [state, variant] = !r.online ? (["Offline", "neutral"] as const) : r.load > 0 ? (["Busy", "orange"] as const) : (["Available", "green"] as const);
  return (
    <>
      <Top title={r.name} subtitle={`${shortId(r.id)}, ${r.vehicle ?? "bike"}`} badge={<Badge label={state} variant={variant} />} close={close}>
        <HStack>
          <ToggleButton size="sm" label={follow ? "Following on the map" : "Follow on the map"} icon={<Icon icon={Crosshair} size="sm" />} isPressed={follow} onPressedChange={(on) => onFollow(on ? id : null)} />
        </HStack>
      </Top>
      <Part title="Now">
        <MetadataList>
          <MetadataListItem label="Slots in use">{r.load} of {r.capacity}</MetadataListItem>
          <MetadataListItem label="Last location">{r.location ? ago(r.location.last_seen) : "Never"}</MetadataListItem>
          <MetadataListItem label="Position">{r.location ? `${r.location.lat.toFixed(5)}, ${r.location.lng.toFixed(5)}` : "Unknown"}</MetadataListItem>
          <MetadataListItem label="Delivered today">{r.stats.delivered_today}</MetadataListItem>
        </MetadataList>
      </Part>
      <Part title="Orders"><OrderList orders={r.active_orders.map((o: any) => ({ id: o.id, label: o.restaurant_name, status: o.status }))} onSelect={onSelect} /></Part>
      {r.route?.stops?.length > 0 && (
        <Part title={r.route.batched ? "Shared trip" : "Trip"}>
          <List edge="outset" density="compact" hasDividers>
            {r.route.stops.map((s: any, i: number) => (
              <ListItem
                key={i}
                startContent={<Badge label={String(i + 1)} variant="neutral" />}
                label={s.kind === "PICKUP" ? "Pick up" : "Drop off"}
                description={`#${shortId(s.order_id)}`}
                endContent={<Text type="supporting" hasTabularNumbers>{distance(s.at_m)}, {s.at_min} min</Text>}
              />
            ))}
          </List>
          <Text type="supporting" hasTabularNumbers>
            {distance(r.route.total_distance_m)} in total{r.route.batched && r.route.extra_distance_m != null && `, ${distance(r.route.extra_distance_m)} more because of the second order`}.{" "}
            {r.route.basis === "road_route" ? "Distances are by road." : "Distances are estimated from straight lines."}
          </Text>
        </Part>
      )}
    </>
  );
}

/** The dispatcher prefers the nearest rider who is idle or whose trip the order fits. */
function whyText(d: { tier?: string; distance_m: number; batch?: { extra_m: number } }) {
  if (d.tier === "batch_compatible") return `The order fits this rider's current trip${d.batch ? `, with ${distance(d.batch.extra_m)} more to drive` : ""}.`;
  if (d.tier === "capacity_fallback") return "The nearest rider with a free slot. No idle rider was in range.";
  return `The nearest free rider, ${distance(d.distance_m)} from the restaurant.`;
}

const OFFER_VARIANT = { ACCEPTED: "green", PENDING: "blue", EXPIRED: "yellow", REJECTED: "yellow" } as const;

function OrderDetail({ id, token, onSelect, close }: { id: string; token: string; onSelect: Select; close: ReactNode }) {
  const q = useQuery({ queryKey: ["ops-order", id], queryFn: () => api(`/api/ops/orders/${id}`, { token }), refetchInterval: 3000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const { order: o, offers, history, delay } = q.data;
  const why = offers.at(-1)?.decision;
  return (
    <>
      <Top title={`Order #${shortId(o.id)}`} subtitle={`${money(o.total)}, placed ${ago(o.created_at)}`} badge={<StatusBadge status={o.status} />} close={close}>
        <MetadataList>
          <MetadataListItem label="Restaurant">{o.restaurant.name}</MetadataListItem>
          <MetadataListItem label="Customer">{o.customer?.name}</MetadataListItem>
          <MetadataListItem label="Payment"><StatusBadge status={o.payment_status} /></MetadataListItem>
          <MetadataListItem label="Rider">
            {o.rider ? <Link onClick={() => onSelect({ kind: "rider", id: o.rider.id })}>{o.rider.name}</Link> : `None yet, ${o.dispatch_attempts} asked`}
          </MetadataListItem>
        </MetadataList>
      </Top>
      {delay && (
        <Part title={delay.category === "ON_TIME" ? "On time" : sentence(delay.category)}>
          {delay.evidence.map((e: string, i: number) => <Text key={i} type="supporting" display="block">{e}</Text>)}
          {delay.suggested_action !== "None." && <Text>{delay.suggested_action}</Text>}
          <Text type="supporting" hasTabularNumbers>{Math.round(delay.confidence * 100)}% confidence</Text>
        </Part>
      )}
      <Part title="Offers">
        {!offers.length ? <None>No rider has been asked yet.</None> : (
          <List edge="outset" density="compact" hasDividers>
            {offers.map((f: any) => (
              <ListItem
                key={f.id}
                label={f.rider_name}
                description={`${distance(f.distance_m)} away at ${clock(f.created_at)}${f.is_batch ? ", second order on the trip" : ""}`}
                endContent={<Badge label={sentence(f.status)} variant={OFFER_VARIANT[f.status as keyof typeof OFFER_VARIANT] ?? "neutral"} />}
              />
            ))}
          </List>
        )}
      </Part>
      {why && (
        <Part title="Why this rider">
          <Text hasTabularNumbers>
            {whyText(why)} {why.candidates_considered} rider{why.candidates_considered === 1 ? "" : "s"} considered within {distance(why.radius_m)}.
          </Text>
          {why.surge && <Text type="supporting">{sentence(why.surge.level)} demand: {why.surge.explanation}</Text>}
        </Part>
      )}
      <Part title="History">
        <List edge="outset" density="compact">
          {history.map((h: any, i: number) => (
            <ListItem key={i} label={<StatusBadge status={h.to_status} />} endContent={<Text type="supporting" hasTabularNumbers>{String(h.actor_role ?? "system").toLowerCase()}, {clock(h.created_at)}</Text>} />
          ))}
        </List>
        {o.ready_at && o.assigned_at && (
          <Text type="supporting" hasTabularNumbers>A rider accepted {duration((new Date(o.assigned_at).getTime() - new Date(o.ready_at).getTime()) / 1000)} after the food was ready.</Text>
        )}
      </Part>
    </>
  );
}

function RestaurantDetail({ id, data, onSelect, close }: { id: string; data: MapData | undefined; onSelect: Select; close: ReactNode }) {
  const r = data?.restaurants.find((x) => x.id === id);
  if (!data) return <Loading />;
  if (!r) return <Top title="Restaurant not shown" close={close} />;
  const orders = data.orders.filter((o) => o.restaurant_id === id).map((o) => ({ id: o.id, label: `#${shortId(o.id)}, ${money(o.total)}`, status: o.status }));
  return (
    <>
      <Top title={r.name} subtitle={r.cuisine ?? "Restaurant"} close={close} />
      <Part title="Open orders"><OrderList orders={orders} onSelect={onSelect} /></Part>
    </>
  );
}

function ZoneDetail({ id, data, close }: { id: string; data: MapData | undefined; close: ReactNode }) {
  const z = data?.zones.find((x) => x.zone === id);
  if (!z) return <><Top title="Zone" close={close} /><EmptyState isCompact title="This zone has no activity now" /></>;
  return (
    <>
      <Top
        title={`Zone ${z.zone.slice(-7)}`}
        badge={<Badge label={`${sentence(z.level)} demand`} variant={z.level === "HIGH" ? "red" : z.level === "ELEVATED" ? "orange" : "green"} />}
        close={close}
      >
        <Text>{z.explanation}</Text>
      </Top>
      <Part title="Demand and supply">
        <MetadataList>
          <MetadataListItem label="Orders waiting">{z.waiting_orders}</MetadataListItem>
          <MetadataListItem label="Offers out">{z.pending_offers}</MetadataListItem>
          <MetadataListItem label="Free slots nearby">{z.available_capacity}</MetadataListItem>
          <MetadataListItem label="Idle riders">{z.idle_riders}</MetadataListItem>
          <MetadataListItem label="New orders a minute">{z.arrivals_per_min}</MetadataListItem>
          <MetadataListItem label="Average wait">{duration(z.avg_dispatch_delay_s)}</MetadataListItem>
          <MetadataListItem label="Demand to supply">{z.ratio}</MetadataListItem>
          <MetadataListItem label="Search radius">{distance(z.radius_m)}</MetadataListItem>
        </MetadataList>
      </Part>
      {z.suggestion && <Part title="Suggestion"><Text>{z.suggestion}</Text></Part>}
    </>
  );
}
