"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AnimatedNumber } from "@/components/common/metric";
import { ErrorState, LiveStatus, StatusBadge } from "@/components/common/status";
import { Stamp, Ticket } from "@/components/common/ticket";
import { RoleShell } from "@/components/shell/role-shell";
import { api } from "@/lib/api";
import { money, shortId, shortTime } from "@/lib/format";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Order = any;
const NEW_ORDER_LIMIT_MIN = 5;
const minutesSince = (from: string | null, now: number) => (from ? Math.max(0, now - new Date(from).getTime()) / 60000 : 0); // the page clock can trail the server by a second
const mmss = (m: number) => `${Math.floor(m)}:${String(Math.floor((m % 1) * 60)).padStart(2, "0")}`;

type Station = { id: string; title: string; hint: string; has: (o: Order) => boolean; /** Status an order gets when its ticket is dropped here. */ takes?: { from: string; to: string } };
const STATIONS: Station[] = [
  { id: "new", title: "New", hint: "Paid orders are clipped here.", has: (o) => o.status === "PLACED" },
  { id: "prep", title: "Preparing", hint: "Accept an order to start cooking.", has: (o) => o.status === "ACCEPTED", takes: { from: "PLACED", to: "ACCEPTED" } },
  { id: "wait", title: "Need a rider", hint: "Ready food waits here for a rider.", has: (o) => o.status === "READY" && !o.rider_id, takes: { from: "ACCEPTED", to: "READY" } },
  { id: "assigned", title: "Rider coming", hint: "Hand over when the rider arrives.", has: (o) => o.status === "READY" && !!o.rider_id },
];

export default function Kitchen() {
  const { session } = useRoleSession("RESTAURANT");
  const token = session!.token;
  const notify = useNotify();
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<Order | null>(null);
  const active = useQuery({ queryKey: ["kitchen-active"], queryFn: () => api("/api/orders?active=true&limit=200", { token }), refetchInterval: 15_000 });
  const done = useQuery({ queryKey: ["kitchen-done"], queryFn: () => api("/api/orders?status=DELIVERED,CANCELLED&limit=12", { token }), refetchInterval: 30_000 });
  const status = useEventStream("/api/events/stream", token, (m) => {
    if (m.event === "heartbeat" || m.event === "ready") return;
    if (m.event === "order_created") notify.info(`New order #${shortId(m.data.order_id)}`);
    void active.refetch();
    if (m.event === "order_delivered" || m.event === "order_cancelled") void done.refetch();
  });
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  async function move(o: Order, to: string, reason?: string) {
    setBusy(o.id + to);
    try {
      await api(`/api/orders/${o.id}/status`, { token, body: { status: to, ...(reason ? { reason } : {}) } });
      await active.refetch();
      if (to === "CANCELLED") { setCancelling(null); void done.refetch(); }
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
    }
  }

  const orders: Order[] = active.data?.orders ?? [];
  const finished: Order[] = done.data?.orders ?? [];
  const out = orders.filter((o) => o.status === "PICKED_UP");

  // Dropping a ticket on the next station does the same as its button.
  function drop(o: Order, x: number, y: number) {
    const station = document.elementsFromPoint(x, y).map((el) => (el as HTMLElement).dataset?.station).find(Boolean);
    const takes = STATIONS.find((s) => s.id === station)?.takes;
    if (takes?.from !== o.status) return;
    if (o.status === "PLACED" && o.payment_status !== "PAID") return notify.error("This order is not paid yet");
    void move(o, takes!.to);
  }

  return (
    <RoleShell title="Kitchen" height="fill" status={<LiveStatus status={status} />}>
      <VStack gap={0} height="100%">
        <HStack hAlign="between" vAlign="end" gap={4} paddingInline={5} paddingBlock={4}>
          <Heading level={1} type="display-1" maxLines={2}>{session!.user.name}</Heading>
          <HStack gap={2} vAlign="end" className="shrink-0">
            <span className="figure text-4xl"><AnimatedNumber value={orders.length} /></span>
            <Text weight="semibold">open order{orders.length === 1 ? "" : "s"}</Text>
          </HStack>
        </HStack>
        {active.error ? <ErrorState error={active.error} onRetry={() => active.refetch()} /> : (
          <StackItem size="fill" className="min-h-0 overflow-auto px-5 pb-8">
            <div className="grid min-w-[1180px] grid-cols-[repeat(4,minmax(0,1fr))_230px] gap-x-4">
              <div className="rail sticky top-0 z-2 col-span-4" aria-hidden />
              <div aria-hidden />
              {STATIONS.map((s) => {
                const items = orders.filter(s.has);
                return (
                  <section key={s.id} aria-label={s.title} data-station={s.id} className="min-h-[60vh] pb-6">
                    <HStack gap={2} vAlign="center" className="pb-2 pt-3">
                      <Heading level={2} type="display-3" maxLines={1}>{s.title}</Heading>
                      {items.length > 0 && <span className="figure rounded-sm bg-(--tl-leaf) px-2 pb-0.5 pt-1.5 text-lg text-(--color-on-dark)"><AnimatedNumber value={items.length} /></span>}
                    </HStack>
                    {active.isLoading && <Skeleton height={160} />}
                    {!active.isLoading && !items.length && <Text color="secondary">{s.hint}</Text>}
                    <VStack gap={4}>
                      <AnimatePresence initial={false}>
                        {items.map((o) => <OrderTicket key={o.id} order={o} now={now} busy={busy} onMove={(to) => void move(o, to)} onCancel={() => setCancelling(o)} onDrop={drop} />)}
                      </AnimatePresence>
                    </VStack>
                  </section>
                );
              })}
              <section aria-label="Gone out">
                <Heading level={2} type="display-3" className="pb-2 pt-3">Gone out</Heading>
                {!out.length && !finished.length && <Text color="secondary">Picked-up orders are listed here.</Text>}
                <List density="compact">
                  {[...out, ...finished].map((o) => (
                    <ListItem key={o.id} label={<Text hasTabularNumbers>#{shortId(o.id)}</Text>} description={shortTime(o.delivered_at ?? o.cancelled_at ?? o.picked_up_at)} endContent={<StatusBadge status={o.status} />} />
                  ))}
                </List>
              </section>
            </div>
          </StackItem>
        )}
      </VStack>

      <AlertDialog
        isOpen={!!cancelling}
        onOpenChange={(open) => !open && setCancelling(null)}
        title={`Cancel order #${shortId(cancelling?.id)}?`}
        description={`The customer is told right away${cancelling?.payment_status === "PAID" ? " and the payment is marked for refund" : ""}. You can't undo this.`}
        cancelLabel="Keep order"
        actionLabel="Cancel order"
        isActionLoading={busy === cancelling?.id + "CANCELLED"}
        onAction={() => void move(cancelling, "CANCELLED", "Cancelled by restaurant")}
      />
    </RoleShell>
  );
}

function OrderTicket({ order: o, now, busy, onMove, onCancel, onDrop }: { order: Order; now: number; busy: string | null; onMove: (to: string) => void; onCancel: () => void; onDrop: (o: Order, x: number, y: number) => void }) {
  const isPresent = useIsPresent();
  const mouse = useMediaQuery("(pointer: fine)");
  const dragged = useRef(false);
  const paid = o.payment_status === "PAID";
  const elapsed = minutesSince(o.accepted_at, now);
  const waited = minutesSince(o.ready_at, now);
  const late = o.status === "ACCEPTED" ? elapsed > o.restaurant.prep_minutes : o.status === "PLACED" && paid && minutesSince(o.paid_at, now) > NEW_ORDER_LIMIT_MIN;
  const canMove = o.status === "ACCEPTED" || (o.status === "PLACED" && paid);
  const cancel = <IconButton variant="ghost" label={`Cancel order ${shortId(o.id)}`} icon={<Icon icon={X} size="sm" />} onClick={onCancel} />;
  return (
    <motion.div
      layoutId={o.id}
      inert={!isPresent}
      style={{ originY: 0, zIndex: 1 }}
      initial={{ opacity: 0, y: -46, rotate: -3 }}
      animate={{ opacity: 1, y: 0, rotate: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.12 } }}
      transition={{ type: "spring", stiffness: 300, damping: 26 }}
      drag={canMove && mouse && !busy}
      dragSnapToOrigin
      dragElastic={1}
      onPointerDownCapture={() => { dragged.current = false; }}
      onDragStart={() => { dragged.current = true; }}
      // A ticket dragged by its button carries the button along, so letting go would also press it.
      onClickCapture={(e) => { if (dragged.current && e.detail > 0) { e.preventDefault(); e.stopPropagation(); } }}
      whileDrag={{ rotate: 2.5, scale: 1.03, zIndex: 20, cursor: "grabbing" }}
      onDragEnd={(e) => { const p = e as PointerEvent; onDrop(o, p.clientX, p.clientY); }}
      className={canMove && mouse ? "cursor-grab select-none" : ""}
    >
      <Ticket>
        {/* The clip that holds the ticket on the rail. */}
        <div aria-hidden className="absolute -top-1.5 left-1/2 h-4 w-9 -translate-x-1/2 rounded-sm bg-(--tl-steel) shadow-low" />
        <div className={`flex items-baseline justify-between px-4 pb-1.5 pt-4 ${late ? "bg-(--tl-turmeric) text-black" : ""}`}>
          <span className="figure text-2xl">#{shortId(o.id).slice(0, 4)}<span className="text-base opacity-60">{shortId(o.id).slice(4)}</span></span>
          <span className="font-semibold tabular-nums">{late ? "Late" : shortTime(o.created_at)}</span>
        </div>
        <VStack gap={3} className="px-4 pb-4 pt-2">
          <ul className="text-lg font-semibold leading-snug">
            {o.items?.map((i: any) => <li key={i.id} className="flex items-baseline gap-2"><span className="figure w-5 shrink-0 text-2xl text-accent">{i.quantity}</span>{i.name}</li>)}
          </ul>
          <HStack hAlign="between" vAlign="center" gap={2}>
            <Text type="supporting" hasTabularNumbers maxLines={1}>{o.customer?.name}, {money(o.total)}</Text>
            {o.status === "READY" && !o.rider_id && cancel}
          </HStack>
          {o.status === "ACCEPTED" && (
            <VStack gap={1.5}>
              <HStack hAlign="between" vAlign="end">
                <span className="figure text-4xl">{mmss(elapsed)}</span>
                <Text type="supporting" hasTabularNumbers>of {o.restaurant.prep_minutes}:00</Text>
              </HStack>
              <ProgressBar label="Preparation time" isLabelHidden value={Math.min(elapsed, o.restaurant.prep_minutes)} max={o.restaurant.prep_minutes} variant={late ? "warning" : "success"} />
            </VStack>
          )}
          {o.status === "READY" && (
            <HStack hAlign="between" vAlign="end" gap={2}>
              <VStack gap={0.5} className="min-w-0">
                <Text weight="semibold" maxLines={1}>{o.rider ? o.rider.name : "No rider yet"}</Text>
                <Text type="supporting" hasTabularNumbers>
                  {o.rider ? "is on the way here" : o.dispatch_attempts > 0 ? `${o.dispatch_attempts} rider${o.dispatch_attempts === 1 ? "" : "s"} asked so far` : `Waiting ${mmss(waited)}`}
                </Text>
              </VStack>
              <Stamp label="Ready" ink="success" />
            </HStack>
          )}
          {(o.status === "PLACED" || o.status === "ACCEPTED") && (
            <HStack gap={2} vAlign="center" hAlign="end">
              {o.status === "PLACED" && (paid
                ? <StackItem size="fill"><Button variant="primary" width="100%" label="Accept" isLoading={busy === o.id + "ACCEPTED"} onClick={() => onMove("ACCEPTED")} /></StackItem>
                : <StackItem size="fill"><StatusBadge status={o.payment_status} /></StackItem>)}
              {o.status === "ACCEPTED" && <StackItem size="fill"><Button variant="primary" width="100%" label="Mark ready" isLoading={busy === o.id + "READY"} onClick={() => onMove("READY")} /></StackItem>}
              {cancel}
            </HStack>
          )}
        </VStack>
      </Ticket>
    </motion.div>
  );
}
