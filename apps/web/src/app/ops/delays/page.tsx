"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AppShell } from "@/components/shell/app-shell";
import { EmptyState, ErrorState, StatusPill } from "@/components/common/status";
import { SupportChat } from "@/components/support/support-chat";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { ago, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const ORDER = ["ON_TIME", "PAYMENT_PENDING", "RESTAURANT_ACCEPTANCE_DELAY", "RESTAURANT_PREPARATION_DELAY", "NO_RIDERS_AVAILABLE", "OFFER_TIMEOUT", "RIDER_OFFLINE", "PICKUP_DELAY", "DELIVERY_DELAY", "INSUFFICIENT_DATA"];
const label = (c: string) => c.replace(/_/g, " ").toLowerCase().replace(/^\w/, (m) => m.toUpperCase());

export default function DelaysPage() {
  const token = useRoleSession("ADMIN").session!.token;
  const q = useQuery({ queryKey: ["ops-delays"], queryFn: () => api("/api/ops/delays", { token }), refetchInterval: 10_000 });
  const [filter, setFilter] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string>("");
  const counts: Record<string, number> = q.data?.counts ?? {};
  const chart = ORDER.filter((c) => counts[c]).map((c) => ({ c: label(c), n: counts[c], key: c }));
  const rows = (q.data?.orders ?? []).filter((o: any) => (filter ? o.category === filter : o.category !== "ON_TIME"));

  return (
    <AppShell title="Delays & AI support" subtitle="Delay reasons derived from real timestamps and dispatch events">
      <div className="mx-auto grid max-w-7xl gap-4 p-4 sm:p-6 xl:grid-cols-[1fr_400px]">
        <div className="min-w-0 space-y-4">
          <section className="rounded-xl border bg-card">
            <div className="flex h-11 items-center justify-between border-b px-4">
              <h2 className="text-sm font-semibold">Active orders by delay reason</h2>
              <span className="tnum text-xs text-muted-foreground">{q.data?.orders?.length ?? 0} active</span>
            </div>
            {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <Skeleton className="m-4 h-48" /> : chart.length === 0 ? (
              <EmptyState title="No active orders">Run a simulation or place an order to see live classifications.</EmptyState>
            ) : (
              <div className="h-56 px-2 py-3">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chart} layout="vertical" margin={{ left: 8, right: 24 }}>
                    <CartesianGrid horizontal={false} stroke="var(--border)" />
                    <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
                    <YAxis type="category" dataKey="c" width={190} tick={{ fontSize: 12, fill: "var(--foreground)" }} axisLine={false} tickLine={false} />
                    <Tooltip cursor={{ fill: "var(--muted)" }} contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }} />
                    <Bar dataKey="n" name="Orders" radius={[0, 4, 4, 0]} fill="var(--brand)" barSize={14} onClick={(d: any) => setFilter(d.key)} className="cursor-pointer" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </section>

          <section className="rounded-xl border bg-card">
            <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2">
              <button onClick={() => setFilter(null)} className={cn("h-7 rounded-md px-2 text-xs font-medium", !filter ? "bg-muted" : "text-muted-foreground")}>All delayed</button>
              {ORDER.filter((c) => counts[c]).map((c) => (
                <button key={c} onClick={() => setFilter(c)} className={cn("h-7 rounded-md px-2 text-xs font-medium", filter === c ? "bg-muted" : "text-muted-foreground")}>{label(c)} <span className="tnum">{counts[c]}</span></button>
              ))}
            </div>
            {rows.length === 0 ? <EmptyState title="Nothing delayed">Orders that are on time are hidden unless you pick “On time”.</EmptyState> : (
              <ul className="divide-y">
                {rows.slice(0, 80).map((o: any) => (
                  <li key={o.order_id} className="grid gap-1 px-4 py-3 sm:grid-cols-[110px_1fr_auto]">
                    <button onClick={() => setOrderId(o.order_id)} className="text-left font-mono text-xs font-semibold hover:underline">#{shortId(o.order_id)}</button>
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <span className={cn(o.late ? "text-destructive" : o.category === "ON_TIME" ? "text-success" : "text-warning")}>{label(o.category)}</span>
                        <span className="tnum text-xs font-normal text-muted-foreground">{Math.round(o.confidence * 100)}% confidence</span>
                      </p>
                      <p className="truncate text-xs text-muted-foreground">{o.evidence?.join(" · ")}</p>
                      <p className="text-xs"><span className="text-muted-foreground">Action:</span> {o.suggested_action}</p>
                    </div>
                    <div className="flex items-start gap-2 sm:flex-col sm:items-end">
                      {o.status && <StatusPill status={o.status} />}
                      <span className="tnum text-[11px] text-muted-foreground">placed {ago(o.timestamps?.created_at)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="flex h-fit flex-col rounded-xl border bg-card xl:sticky xl:top-4">
          <div className="border-b px-4 py-3">
            <h2 className="text-sm font-semibold">Support console</h2>
            <p className="text-xs text-muted-foreground">Ask as an operator about any order. Same tool layer customers use; customers can only reach their own orders.</p>
            <label className="mt-2 block text-xs font-medium" htmlFor="sup-order">Order id</label>
            <input id="sup-order" value={orderId} onChange={(e) => setOrderId(e.target.value.trim())} placeholder="Click an order on the left or paste a UUID" className="mt-1 h-8 w-full rounded-md border bg-background px-2 font-mono text-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/40" />
          </div>
          {/^[0-9a-f-]{36}$/i.test(orderId) ? <SupportChat key={orderId} token={token} orderId={orderId} className="h-[480px]" /> : <EmptyState title="Pick an order">Support answers are grounded in a specific order&apos;s data.</EmptyState>}
        </aside>
      </div>
    </AppShell>
  );
}
