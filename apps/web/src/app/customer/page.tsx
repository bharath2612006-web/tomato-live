"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Clock, Star } from "lucide-react";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { CuisineArt } from "@/components/customer/cuisine-art";
import { ErrorState, StatusPill } from "@/components/common/status";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { distance, money } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

export default function CustomerHome() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const me = useMe().data;
  const loc = me?.location;
  const rest = useQuery({
    queryKey: ["restaurants", loc?.lat, loc?.lng],
    queryFn: () => api(`/api/restaurants${loc ? `?lat=${loc.lat}&lng=${loc.lng}` : ""}`),
    enabled: !!me,
  });
  const active = useQuery({ queryKey: ["my-active"], queryFn: () => api("/api/orders?active=true&limit=5", { token }), refetchInterval: 5000 });

  return (
    <CustomerShell>
      <main className="mx-auto max-w-6xl px-4 pb-16 pt-6">
        {active.data?.orders?.length > 0 && (
          <section aria-label="Active orders" className="mb-6 space-y-2">
            {active.data.orders.map((o: any) => (
              <Link key={o.id} href={`/customer/orders/${o.id}`} className="flex items-center gap-3 rounded-xl border bg-card px-4 py-3 hover:bg-muted/40">
                <span className="relative flex size-2.5"><span className="pulse-ring absolute inset-0 rounded-full bg-brand" /><span className="relative size-2.5 rounded-full bg-brand" /></span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{o.restaurant.name}</p>
                  <p className="tnum text-xs text-muted-foreground">{money(o.total)} · {o.items?.length ?? 0} item{o.items?.length === 1 ? "" : "s"}</p>
                </div>
                <StatusPill status={o.payment_status === "PENDING" ? "PENDING" : o.status}>{o.payment_status === "PENDING" ? "Awaiting payment" : undefined}</StatusPill>
                <span className="hidden items-center gap-1 text-sm font-medium text-brand sm:inline-flex">Track <ArrowRight className="size-4" /></span>
              </Link>
            ))}
          </section>
        )}

        <div className="mb-4 flex items-end justify-between">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Restaurants near you</h1>
            <p className="text-sm text-muted-foreground">{me?.address ? `Delivering to ${me.address}` : "Bengaluru"}</p>
          </div>
        </div>

        {rest.error && <ErrorState error={rest.error} onRetry={() => rest.refetch()} />}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rest.isLoading || !me
            ? Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-56 rounded-xl" />)
            : rest.data?.restaurants.map((r: any) => (
                <Link key={r.id} href={`/customer/r/${r.id}`} className="group overflow-hidden rounded-xl border bg-card outline-none transition-shadow hover:shadow-sm focus-visible:ring-3 focus-visible:ring-ring/40">
                  <CuisineArt cuisine={r.cuisine} className="h-32 transition-transform duration-300 group-hover:scale-[1.02]" />
                  <div className="p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="font-semibold leading-tight">{r.name}</h2>
                      {r.rating && (
                        <span className="tnum inline-flex shrink-0 items-center gap-0.5 rounded-md bg-success px-1.5 py-0.5 text-[11px] font-semibold text-white">
                          {Number(r.rating).toFixed(1)} <Star className="size-2.5 fill-current" />
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-sm text-muted-foreground">{r.cuisine}</p>
                    <div className="tnum mt-2 flex items-center gap-3 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1"><Clock className="size-3.5" /> {r.prep_minutes} min prep</span>
                      {r.distance_m != null && <span>{distance(r.distance_m)}</span>}
                      {r.min_price != null && <span>from {money(r.min_price)}</span>}
                      {!r.is_open && <span className="text-destructive">Closed</span>}
                    </div>
                  </div>
                </Link>
              ))}
        </div>
      </main>
    </CustomerShell>
  );
}
