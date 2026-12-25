"use client";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { List, ListItem } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useQuery } from "@tanstack/react-query";
import { motion } from "motion/react";
import { useState } from "react";
import { Leaf } from "@/components/common/leaf";
import { AnimatedNumber } from "@/components/common/metric";
import { ErrorState, StatusBadge } from "@/components/common/status";
import { Ticket, TicketPart } from "@/components/common/ticket";
import { OpsShell } from "@/components/shell/ops-shell";
import { SupportChat } from "@/components/support/support-chat";
import { api } from "@/lib/api";
import { ago, num, sentence, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHOWN = 80;

export default function DelaysPage() {
  const token = useRoleSession("ADMIN").session!.token;
  const q = useQuery({ queryKey: ["ops-delays"], queryFn: () => api("/api/ops/delays", { token }), refetchInterval: 10_000 });
  const [filter, setFilter] = useState<string | null>(null);
  const [orderId, setOrderId] = useState("");
  const orders: any[] = q.data?.orders ?? [];
  const reasons = Object.entries((q.data?.counts ?? {}) as Record<string, number>).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const late = orders.filter((o) => o.category !== "ON_TIME").length;
  const rows = orders.filter((o) => (filter ? o.category === filter : o.category !== "ON_TIME"));

  return (
    <OpsShell title="Delays and support">
      <div className="mx-auto grid max-w-[1400px] gap-8 xl:grid-cols-[minmax(0,1fr)_400px]">
        <VStack gap={8} className="min-w-0">
          {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <Skeleton height={220} /> : !reasons.length ? (
            <EmptyState title="No open orders" description="Place an order or start a simulation." actions={<Button label="Open simulation lab" href="/ops/sim" />} />
          ) : (
            <Leaf className="overflow-hidden rounded-lg shadow-med">
              <section aria-label="Reasons" className="grid gap-x-10 gap-y-4 p-6 md:grid-cols-[auto_minmax(0,1fr)]">
                <VStack gap={1}>
                  <span className={`figure text-8xl ${late ? "text-(--tl-turmeric)" : ""}`}><AnimatedNumber value={late} /></span>
                  <span className="text-lg font-semibold leading-tight">of {num(orders.length)} open orders<br />held up</span>
                </VStack>
                <div className="-mx-2 grid content-center">
                  {reasons.map(([c, n]) => (
                    <button key={c} type="button" aria-pressed={filter === c} onClick={() => setFilter(filter === c ? null : c)} className="grid cursor-pointer grid-cols-[minmax(0,1fr)_40px] items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-white/8 focus-visible:outline-2 focus-visible:outline-white aria-pressed:bg-white/14 sm:grid-cols-[210px_minmax(0,1fr)_40px]">
                      <span className="font-semibold">{sentence(c)}</span>
                      <span aria-hidden className="order-3 col-span-2 h-3.5 bg-white/10 sm:order-none sm:col-span-1"><motion.span className={`block h-full origin-left rounded-r-sm ${c === "ON_TIME" ? "bg-(--tl-available)" : "bg-(--tl-turmeric)"}`} initial={{ scaleX: 0 }} animate={{ scaleX: n / orders.length }} transition={{ type: "spring", stiffness: 120, damping: 24 }} /></span>
                      <span className="figure text-right text-xl"><AnimatedNumber value={n} /></span>
                    </button>
                  ))}
                </div>
              </section>
            </Leaf>
          )}

          <VStack gap={3} as="section" aria-label="Orders">
            <HStack hAlign="between" vAlign="center">
              <Heading level={2}>{filter ? sentence(filter) : "Delayed orders"}</Heading>
              {filter && <Button size="sm" variant="ghost" label="Show all delayed" onClick={() => setFilter(null)} />}
            </HStack>
            {!q.isLoading && !rows.length ? <EmptyState isCompact title="Nothing is delayed" /> : (
              <List edge="outset" hasDividers>
                {rows.slice(0, SHOWN).map((o) => (
                  <ListItem
                    key={o.order_id}
                    isSelected={orderId === o.order_id}
                    onClick={() => setOrderId(o.order_id)}
                    label={
                      <HStack gap={2} vAlign="center" wrap="wrap">
                        <Text weight="semibold">{sentence(o.category)}</Text>
                        {o.late && <Badge label="Late" variant="warning" />}
                        <Text type="supporting" hasTabularNumbers>#{shortId(o.order_id)}, {Math.round(o.confidence * 100)}% confidence</Text>
                      </HStack>
                    }
                    description={
                      <VStack gap={0}>
                        <Text type="supporting">{o.evidence?.join(". ")}</Text>
                        {o.suggested_action !== "None." && <Text>{o.suggested_action}</Text>}
                      </VStack>
                    }
                    endContent={
                      <VStack gap={1} hAlign="end">
                        {o.status && <StatusBadge status={o.status} />}
                        <Text type="supporting" hasTabularNumbers>{ago(o.timestamps?.created_at)}</Text>
                      </VStack>
                    }
                  />
                ))}
              </List>
            )}
            {rows.length > SHOWN && <Text type="supporting" hasTabularNumbers>Showing {SHOWN} of {rows.length}.</Text>}
          </VStack>
        </VStack>

        <Ticket className="h-fit xl:sticky xl:top-0" role="complementary" aria-label="Support">
          <TicketPart>
          <VStack gap={3}>
            <Heading level={2}>Ask about an order</Heading>
            <TextInput label="Order ID" placeholder="Pick an order from the list or paste its ID" value={orderId} onChange={(v) => setOrderId(v.trim())} />
            <StackItem>
              {UUID.test(orderId)
                ? <div className="flex h-[28rem] flex-col"><SupportChat key={orderId} token={token} orderId={orderId} /></div>
                : <EmptyState isCompact title="No order picked" description="Answers use the records of one order." />}
            </StackItem>
          </VStack>
          </TicketPart>
        </Ticket>
      </div>
    </OpsShell>
  );
}
