"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ReceiptText } from "lucide-react";
import { CustomerShell } from "@/components/customer/customer-shell";
import { EmptyState, ErrorState, StatusPill } from "@/components/common/status";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { money, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

export default function Orders() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const q = useQuery({ queryKey: ["my-orders"], queryFn: () => api("/api/orders?limit=50", { token }), refetchInterval: 8000 });
  return (
    <CustomerShell>
      <main className="mx-auto max-w-3xl px-4 py-6">
        <h1 className="mb-4 text-xl font-semibold tracking-tight">Your orders</h1>
        {q.error && <ErrorState error={q.error} onRetry={() => q.refetch()} />}
        {q.isLoading && <div className="space-y-2">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>}
        {q.data?.orders.length === 0 && (
          <EmptyState icon={ReceiptText} title="No orders yet"><Link href="/customer" className="text-brand underline-offset-2 hover:underline">Browse restaurants</Link> to place your first order.</EmptyState>
        )}
        {q.data?.orders.length > 0 && (
          <ul className="divide-y overflow-hidden rounded-xl border bg-card">
            {q.data.orders.map((o: any) => (
              <li key={o.id}>
                <Link href={`/customer/orders/${o.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-muted/40">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{o.restaurant.name}</p>
                    <p className="tnum truncate text-xs text-muted-foreground">
                      #{shortId(o.id)} · {new Date(o.created_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })} · {o.items?.map((i: any) => `${i.quantity}× ${i.name}`).join(", ")}
                    </p>
                  </div>
                  <span className="tnum text-sm">{money(o.total)}</span>
                  <StatusPill status={o.status} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </main>
    </CustomerShell>
  );
}
