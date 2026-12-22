"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { ErrorState, LiveStatus, StatusBadge } from "@/components/common/status";
import { RoleShell } from "@/components/shell/role-shell";
import { api } from "@/lib/api";
import { money, shortId, shortTime } from "@/lib/format";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Order = any;
const NEW_ORDER_LIMIT_MIN = 5;
const minutesSince = (from: string | null, now: number) => (from ? (now - new Date(from).getTime()) / 60000 : 0);
const mmss = (m: number) => `${Math.floor(m)}:${String(Math.floor((m % 1) * 60)).padStart(2, "0")}`;

const COLUMNS: Array<{ id: string; title: string; hint: string; has: (o: Order) => boolean }> = [
  { id: "new", title: "New", hint: "Paid orders appear here.", has: (o) => o.status === "PLACED" },
  { id: "prep", title: "Preparing", hint: "Accepted orders move here.", has: (o) => o.status === "ACCEPTED" },
  { id: "wait", title: "Waiting for rider", hint: "Ready orders wait here for a rider.", has: (o) => o.status === "READY" && !o.rider_id },
  { id: "assigned", title: "Rider coming", hint: "Hand over when the rider arrives.", has: (o) => o.status === "READY" && !!o.rider_id },
  { id: "out", title: "Picked up", hint: "Orders on the way to customers.", has: (o) => o.status === "PICKED_UP" },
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

  return (
    <RoleShell title="Kitchen" height="fill" status={<LiveStatus status={status} />}>
      <VStack gap={0} height="100%">
        <HStack hAlign="between" vAlign="center" paddingInline={4} paddingBlock={3}>
          <Heading level={1} type="display-3">{session!.user.name}</Heading>
          <Text color="secondary" hasTabularNumbers>{orders.length} open order{orders.length === 1 ? "" : "s"}</Text>
        </HStack>
        {active.error ? <ErrorState error={active.error} onRetry={() => active.refetch()} /> : (
          <StackItem size="fill" className="min-h-0 overflow-x-auto px-4 pb-4">
            <HStack gap={3} height="100%" className="min-w-max xl:min-w-0">
              {COLUMNS.map((c) => {
                const items = orders.filter(c.has);
                return (
                  <Column key={c.id} title={c.title} count={items.length}>
                    {active.isLoading && <Skeleton height={112} />}
                    {!active.isLoading && !items.length && <Text type="supporting" className="px-2">{c.hint}</Text>}
                    <AnimatePresence initial={false}>
                      {items.map((o) => (
                        <motion.div key={o.id} layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
                          <Ticket order={o} now={now} busy={busy} onMove={(to) => void move(o, to)} onCancel={() => setCancelling(o)} />
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </Column>
                );
              })}
              <Column title="Finished">
                <List density="compact">
                  {finished.map((o) => (
                    <ListItem key={o.id} label={<Text hasTabularNumbers>#{shortId(o.id)}</Text>} description={shortTime(o.delivered_at ?? o.cancelled_at)} endContent={<StatusBadge status={o.status} />} />
                  ))}
                </List>
              </Column>
            </HStack>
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

function Column({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <VStack as="section" aria-label={title} gap={2} height="100%" className="w-60 shrink-0 rounded-lg bg-muted xl:w-auto xl:min-w-0 xl:flex-1">
      <HStack hAlign="between" vAlign="center" paddingInline={4} paddingBlockStart={3}>
        <Heading level={2} maxLines={1}>{title}</Heading>
        {count != null && <Badge label={String(count)} variant="neutral" />}
      </HStack>
      <VStack gap={2} padding={2} isScrollable className="min-h-0 flex-1">{children}</VStack>
    </VStack>
  );
}

function Ticket({ order: o, now, busy, onMove, onCancel }: { order: Order; now: number; busy: string | null; onMove: (to: string) => void; onCancel: () => void }) {
  const paid = o.payment_status === "PAID";
  const elapsed = minutesSince(o.accepted_at, now);
  const late = o.status === "ACCEPTED" ? elapsed > o.restaurant.prep_minutes : o.status === "PLACED" && paid && minutesSince(o.paid_at, now) > NEW_ORDER_LIMIT_MIN;
  return (
    <Card padding={3}>
      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center">
          <Text weight="semibold" hasTabularNumbers>#{shortId(o.id)}</Text>
          {late ? <Badge label="Late" variant="warning" /> : <Text type="supporting" hasTabularNumbers>{shortTime(o.created_at)}</Text>}
        </HStack>
        <VStack gap={0}>
          {o.items?.map((i: any) => <Text key={i.id} hasTabularNumbers>{i.quantity} × {i.name}</Text>)}
        </VStack>
        <Text type="supporting" hasTabularNumbers maxLines={1}>{o.customer?.name}, {money(o.total)}</Text>
        {o.rider && <Text type="supporting" maxLines={1}>Rider: {o.rider.name}</Text>}
        {o.status === "READY" && !o.rider_id && o.dispatch_attempts > 0 && (
          <Text type="supporting" hasTabularNumbers>{o.dispatch_attempts} rider{o.dispatch_attempts === 1 ? "" : "s"} asked so far</Text>
        )}
        {o.status === "ACCEPTED" && (
          <VStack gap={1}>
            <Text type="supporting" hasTabularNumbers>{mmss(elapsed)} of {o.restaurant.prep_minutes}:00</Text>
            <ProgressBar label="Preparation time" isLabelHidden value={Math.min(elapsed, o.restaurant.prep_minutes)} max={o.restaurant.prep_minutes} variant={late ? "warning" : "success"} />
          </VStack>
        )}
        {(o.status === "PLACED" || o.status === "ACCEPTED" || (o.status === "READY" && !o.rider_id)) && (
          <HStack gap={2} vAlign="center" hAlign="end">
            {o.status === "PLACED" && (paid
              ? <StackItem size="fill"><Button variant="primary" size="sm" width="100%" label="Accept" isLoading={busy === o.id + "ACCEPTED"} onClick={() => onMove("ACCEPTED")} /></StackItem>
              : <StackItem size="fill"><StatusBadge status={o.payment_status} /></StackItem>)}
            {o.status === "ACCEPTED" && <StackItem size="fill"><Button variant="primary" size="sm" width="100%" label="Mark ready" isLoading={busy === o.id + "READY"} onClick={() => onMove("READY")} /></StackItem>}
            <IconButton variant="ghost" size="sm" label={`Cancel order ${shortId(o.id)}`} icon={<Icon icon={X} size="sm" />} onClick={onCancel} />
          </HStack>
        )}
      </VStack>
    </Card>
  );
}
