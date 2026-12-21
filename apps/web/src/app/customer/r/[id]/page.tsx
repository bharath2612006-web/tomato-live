"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, Clock, Loader2, Minus, Plus, ShieldCheck, ShoppingBag, Star } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { CuisineArt } from "@/components/customer/cuisine-art";
import { DropoffPicker } from "@/components/customer/dropoff-picker";
import { EmptyState, ErrorState } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, idempotencyKey } from "@/lib/api";
import { distance, money } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { cn } from "@/lib/utils";

type MenuItem = { id: string; name: string; description: string | null; category: string | null; price: number; is_veg: boolean; available: boolean };
const DELIVERY_FEE = 3000;

function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export default function RestaurantPage() {
  const { id } = useParams<{ id: string }>();
  const token = useRoleSession("CUSTOMER").session!.token;
  const router = useRouter();
  const me = useMe().data;
  const q = useQuery({ queryKey: ["restaurant", id], queryFn: () => api(`/api/restaurants/${id}`) });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [dropoff, setDropoff] = useState<{ lat: number; lng: number } | null>(null);
  const [step, setStep] = useState<"idle" | "placing" | "paying">("idle");
  const keyRef = useRef<string | null>(null);

  useEffect(() => {
    if (me && !dropoff) setDropoff(me.location ?? { lat: 12.9716, lng: 77.5946 });
  }, [me, dropoff]);
  // A different cart or address is a different request: new idempotency key.
  useEffect(() => {
    keyRef.current = null;
  }, [cart, dropoff]);

  const menu: MenuItem[] = q.data?.menu ?? [];
  const groups = useMemo(() => {
    const m = new Map<string, MenuItem[]>();
    for (const i of menu) m.set(i.category ?? "Menu", [...(m.get(i.category ?? "Menu") ?? []), i]);
    return [...m.entries()];
  }, [menu]);
  const lines = menu.filter((i) => cart[i.id]).map((i) => ({ ...i, qty: cart[i.id]! }));
  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const add = (id: string, d: number) => setCart((c) => {
    const n = Math.max(0, Math.min(20, (c[id] ?? 0) + d));
    const next = { ...c, [id]: n };
    if (!n) delete next[id];
    return next;
  });
  const tripM = q.data && dropoff ? haversine({ lat: q.data.lat, lng: q.data.lng }, dropoff) : null;

  async function checkout() {
    if (!dropoff || !lines.length) return;
    keyRef.current ??= idempotencyKey();
    setStep("placing");
    try {
      const order = await api("/api/orders", {
        token,
        headers: { "Idempotency-Key": keyRef.current },
        body: {
          restaurant_id: id,
          items: lines.map((l) => ({ menu_item_id: l.id, quantity: l.qty })),
          delivery_location: dropoff,
          delivery_address: me?.location && Math.abs(me.location.lat - dropoff.lat) < 1e-5 && Math.abs(me.location.lng - dropoff.lng) < 1e-5 ? me.address ?? undefined : "Pinned location",
        },
      });
      setStep("paying");
      const pay = await api("/api/payments/mock/checkout", { token, body: { order_id: order.id } });
      if (pay.webhook_status >= 300) toast.error(`Payment webhook returned ${pay.webhook_status}`);
      else toast.success("Payment verified via signed webhook");
      router.push(`/customer/orders/${order.id}`);
    } catch (e) {
      const err = e as ApiError;
      toast.error(err.message, { description: err.code });
      setStep("idle");
    }
  }

  if (q.error) return <CustomerShell><ErrorState error={q.error} onRetry={() => q.refetch()} /></CustomerShell>;
  const r = q.data;

  return (
    <CustomerShell>
      <main className="mx-auto grid max-w-6xl gap-6 px-4 pb-28 pt-4 lg:grid-cols-[1fr_360px] lg:pb-12">
        <div className="min-w-0">
          <Link href="/customer" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> All restaurants
          </Link>
          {!r ? <Skeleton className="h-36 rounded-xl" /> : (
            <div className="flex overflow-hidden rounded-xl border bg-card">
              <CuisineArt cuisine={r.cuisine} className="hidden w-40 shrink-0 sm:flex" />
              <div className="p-4">
                <h1 className="text-xl font-semibold tracking-tight">{r.name}</h1>
                <p className="text-sm text-muted-foreground">{r.cuisine} · {r.address}</p>
                <div className="tnum mt-2 flex flex-wrap items-center gap-3 text-sm">
                  {r.rating && <span className="inline-flex items-center gap-1 font-medium"><Star className="size-3.5 fill-success text-success" /> {Number(r.rating).toFixed(1)}</span>}
                  <span className="inline-flex items-center gap-1 text-muted-foreground"><Clock className="size-3.5" /> {r.prep_minutes} min prep</span>
                  {tripM != null && <span className="text-muted-foreground">{distance(tripM)} to you</span>}
                </div>
              </div>
            </div>
          )}

          <div className="mt-6 space-y-6">
            {!r && Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20 rounded-lg" />)}
            {groups.map(([cat, items]) => (
              <section key={cat} aria-labelledby={`cat-${cat}`}>
                <h2 id={`cat-${cat}`} className="mb-2 text-sm font-semibold text-muted-foreground">{cat}</h2>
                <ul className="divide-y rounded-xl border bg-card">
                  {items.map((i) => (
                    <li key={i.id} className="flex items-center gap-3 p-3.5">
                      <span className={cn("flex size-4 shrink-0 items-center justify-center rounded-sm border-[1.5px]", i.is_veg ? "border-success" : "border-destructive")} aria-label={i.is_veg ? "Vegetarian" : "Non-vegetarian"}>
                        <span className={cn("size-1.5 rounded-full", i.is_veg ? "bg-success" : "bg-destructive")} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{i.name}</p>
                        {i.description && <p className="line-clamp-1 text-sm text-muted-foreground">{i.description}</p>}
                        <p className="tnum mt-0.5 text-sm">{money(i.price)}</p>
                      </div>
                      {cart[i.id] ? (
                        <div className="flex items-center rounded-lg border">
                          <Button variant="ghost" size="icon-sm" onClick={() => add(i.id, -1)} aria-label={`Remove one ${i.name}`}><Minus /></Button>
                          <span className="tnum w-6 text-center text-sm font-semibold" aria-live="polite">{cart[i.id]}</span>
                          <Button variant="ghost" size="icon-sm" onClick={() => add(i.id, 1)} aria-label={`Add one ${i.name}`}><Plus /></Button>
                        </div>
                      ) : (
                        <Button variant="outline" size="sm" disabled={!i.available || !r?.is_open} onClick={() => add(i.id, 1)}>
                          <Plus /> Add
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </div>

        <aside className="lg:sticky lg:top-20 lg:self-start" aria-label="Cart">
          <div className="rounded-xl border bg-card">
            <div className="flex items-center justify-between border-b px-4 py-3">
              <h2 className="font-semibold">Your order</h2>
              <ShoppingBag className="size-4 text-muted-foreground" />
            </div>
            {lines.length === 0 ? (
              <EmptyState title="Cart is empty">Add dishes from the menu.</EmptyState>
            ) : (
              <div className="space-y-3 p-4">
                <ul className="space-y-1.5 text-sm">
                  {lines.map((l) => (
                    <li key={l.id} className="flex justify-between gap-2">
                      <span className="min-w-0 truncate"><span className="tnum text-muted-foreground">{l.qty}×</span> {l.name}</span>
                      <span className="tnum">{money(l.price * l.qty)}</span>
                    </li>
                  ))}
                </ul>
                <div className="tnum space-y-1 border-t pt-2 text-sm">
                  <div className="flex justify-between text-muted-foreground"><span>Subtotal</span><span>{money(subtotal)}</span></div>
                  <div className="flex justify-between text-muted-foreground"><span>Delivery</span><span>{money(DELIVERY_FEE)}</span></div>
                  <div className="flex justify-between font-semibold"><span>Total</span><span>{money(subtotal + DELIVERY_FEE)}</span></div>
                </div>
                <div>
                  <p className="mb-1.5 text-xs font-medium text-muted-foreground">Deliver to · tap the map or drag the pin</p>
                  {r && dropoff && <DropoffPicker restaurant={{ lat: r.lat, lng: r.lng }} value={dropoff} onChange={setDropoff} />}
                  <p className="tnum mt-1 text-xs text-muted-foreground">{dropoff ? `${dropoff.lat.toFixed(5)}, ${dropoff.lng.toFixed(5)}` : ""}{tripM != null && ` · ${distance(tripM)} from restaurant`}</p>
                  {tripM != null && tripM > 20000 && <p className="mt-1 text-xs text-destructive">Too far: we deliver within 20 km.</p>}
                </div>
                <Button size="lg" className="w-full" disabled={step !== "idle" || !dropoff || (tripM ?? 0) > 20000} onClick={checkout}>
                  {step === "idle" ? <>Place order & pay {money(subtotal + DELIVERY_FEE)}</> : <><Loader2 className="size-4 animate-spin" /> {step === "placing" ? "Placing order…" : "Verifying payment…"}</>}
                </Button>
                <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
                  <ShieldCheck className="mt-px size-3.5 shrink-0" /> Mock payment provider: the server sends an HMAC-signed webhook to /api/payments/webhook. The kitchen can only accept after it verifies.
                </p>
              </div>
            )}
          </div>
        </aside>
      </main>

      {lines.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t bg-card p-3 lg:hidden">
          <a href="#cart-top" onClick={(e) => { e.preventDefault(); document.querySelector('[aria-label="Cart"]')?.scrollIntoView({ behavior: "smooth" }); }} className="flex h-11 items-center justify-between rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground">
            <span className="tnum">{lines.reduce((s, l) => s + l.qty, 0)} items · {money(subtotal + DELIVERY_FEE)}</span>
            <span className="inline-flex items-center gap-1">Checkout <Check className="size-4" /></span>
          </a>
        </div>
      )}
    </CustomerShell>
  );
}
