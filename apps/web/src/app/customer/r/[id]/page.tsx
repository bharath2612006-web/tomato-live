"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Minus, Plus } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Line } from "@/components/common/line";
import { ErrorState } from "@/components/common/status";
import { CuisineArt } from "@/components/customer/cuisine-art";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { DropoffPicker } from "@/components/customer/dropoff-picker";
import { BENGALURU, type P } from "@/components/map/map-canvas";
import { api, idempotencyKey } from "@/lib/api";
import { distance, money } from "@/lib/format";
import { haversine } from "@/lib/geo";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";

type MenuItem = { id: string; name: string; description: string | null; category: string | null; price: number; is_veg: boolean; available: boolean };
const DELIVERY_FEE = 3000;
const MAX_TRIP_M = 20_000;

export default function RestaurantPage() {
  const { id } = useParams<{ id: string }>();
  const token = useRoleSession("CUSTOMER").session!.token;
  const router = useRouter();
  const notify = useNotify();
  const me = useMe().data;
  const q = useQuery({ queryKey: ["restaurant", id], queryFn: () => api(`/api/restaurants/${id}`) });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [dropoff, setDropoff] = useState<P | null>(null);
  const [step, setStep] = useState<"idle" | "placing" | "paying">("idle");
  const keyRef = useRef<string | null>(null);
  const cartRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (me && !dropoff) setDropoff(me.location ?? BENGALURU);
  }, [me, dropoff]);
  // A different cart or address is a different request: new idempotency key.
  useEffect(() => {
    keyRef.current = null;
  }, [cart, dropoff]);

  const groups = useMemo(() => {
    const m = new Map<string, MenuItem[]>();
    for (const i of (q.data?.menu ?? []) as MenuItem[]) m.set(i.category ?? "Menu", [...(m.get(i.category ?? "Menu") ?? []), i]);
    return [...m.entries()];
  }, [q.data]);
  const lines = groups.flatMap(([, items]) => items).filter((i) => cart[i.id]).map((i) => ({ ...i, qty: cart[i.id]! }));
  const count = lines.reduce((s, l) => s + l.qty, 0);
  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const total = subtotal + DELIVERY_FEE;
  const add = (item: string, d: number) => setCart((c) => {
    const n = Math.max(0, Math.min(20, (c[item] ?? 0) + d));
    const next = { ...c, [item]: n };
    if (!n) delete next[item];
    return next;
  });
  const tripM = q.data && dropoff ? haversine({ lat: q.data.lat, lng: q.data.lng }, dropoff) : null;
  const tooFar = tripM != null && tripM > MAX_TRIP_M;

  async function checkout() {
    if (!dropoff || !lines.length) return;
    keyRef.current ??= idempotencyKey();
    setStep("placing");
    try {
      const atHome = me?.location && Math.abs(me.location.lat - dropoff.lat) < 1e-5 && Math.abs(me.location.lng - dropoff.lng) < 1e-5;
      const order = await api("/api/orders", {
        token,
        headers: { "Idempotency-Key": keyRef.current },
        body: {
          restaurant_id: id,
          items: lines.map((l) => ({ menu_item_id: l.id, quantity: l.qty })),
          delivery_location: dropoff,
          delivery_address: atHome ? me.address ?? undefined : "Pinned location",
        },
      });
      setStep("paying");
      const pay = await api("/api/payments/mock/checkout", { token, body: { order_id: order.id } });
      if (pay.webhook_status >= 300) notify.error(`The payment was not confirmed (${pay.webhook_status}). You can pay again on the order page.`);
      else notify.info("Payment confirmed");
      router.push(`/customer/orders/${order.id}`);
    } catch (e) {
      notify.error(e);
      setStep("idle");
    }
  }

  if (q.error) return <CustomerShell><ErrorState error={q.error} onRetry={() => q.refetch()} /></CustomerShell>;
  const r = q.data;

  return (
    <CustomerShell>
      <div className="mx-auto grid w-full max-w-6xl gap-6 px-4 py-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <VStack gap={6} className="min-w-0">
          <HStack>
            <Button variant="ghost" size="sm" label="All restaurants" icon={<Icon icon={ArrowLeft} size="sm" />} href="/customer" />
          </HStack>
          {!r ? <Skeleton height={112} /> : (
            <HStack gap={4} vAlign="center">
              <CuisineArt cuisine={r.cuisine} className="size-20 shrink-0 rounded-lg" />
              <VStack gap={1} className="min-w-0">
                <Heading level={1} type="display-3">{r.name}</Heading>
                <Text color="secondary">{r.cuisine}, {r.address}</Text>
                <Text type="supporting" hasTabularNumbers>
                  {[r.rating && `Rated ${Number(r.rating).toFixed(1)}`, `${r.prep_minutes} min to prepare`, tripM != null && `${distance(tripM)} from you`].filter(Boolean).join(", ")}
                </Text>
              </VStack>
            </HStack>
          )}
          {!r && Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={64} />)}
          {r && !r.is_open && <Banner status="warning" title="This restaurant is closed" />}
          {groups.map(([category, items]) => (
            <Card key={category} padding={4}>
              <List hasDividers edge="outset" header={<Heading level={2}>{category}</Heading>}>
                {items.map((i) => (
                  <ListItem
                    key={i.id}
                    startContent={<DietMark veg={i.is_veg} />}
                    label={i.name}
                    description={i.description ?? undefined}
                    endContent={
                      <HStack gap={3} vAlign="center">
                        <Text hasTabularNumbers>{money(i.price)}</Text>
                        {cart[i.id] ? (
                          <HStack gap={1} vAlign="center">
                            <IconButton size="sm" label={`Remove one ${i.name}`} icon={<Icon icon={Minus} size="sm" />} onClick={() => add(i.id, -1)} />
                            <Text weight="semibold" hasTabularNumbers aria-live="polite" className="w-6 text-center">{cart[i.id]}</Text>
                            <IconButton size="sm" label={`Add one ${i.name}`} icon={<Icon icon={Plus} size="sm" />} onClick={() => add(i.id, 1)} />
                          </HStack>
                        ) : (
                          <Button size="sm" label="Add" isDisabled={!i.available || !r?.is_open} onClick={() => add(i.id, 1)} />
                        )}
                      </HStack>
                    }
                  />
                ))}
              </List>
            </Card>
          ))}
        </VStack>

        <div ref={cartRef} className="scroll-mt-20 lg:sticky lg:top-20 lg:self-start">
          <Card padding={4} role="complementary" aria-label="Cart">
            <VStack gap={4}>
              <Heading level={2}>Your order</Heading>
              {lines.length === 0 ? <EmptyState isCompact title="Your cart is empty" description="Add dishes from the menu." /> : (
                <>
                  <VStack gap={2}>
                    {lines.map((l) => <Line key={l.id} label={`${l.qty} × ${l.name}`} value={money(l.price * l.qty)} />)}
                    <Divider />
                    <Line label="Subtotal" value={money(subtotal)} />
                    <Line label="Delivery" value={money(DELIVERY_FEE)} />
                    <Line label="Total" value={money(total)} isStrong />
                  </VStack>
                  <VStack gap={2}>
                    <Text type="label">Deliver to</Text>
                    {r && dropoff && <DropoffPicker restaurant={{ lat: r.lat, lng: r.lng }} value={dropoff} onChange={setDropoff} />}
                    <Text type="supporting" hasTabularNumbers>Tap the map or drag the pin{tripM != null && `. ${distance(tripM)} from the restaurant`}</Text>
                    {tooFar && <Banner status="error" title="Too far away" description="We deliver within 20 km of the restaurant." />}
                  </VStack>
                  <Button
                    variant="primary"
                    size="lg"
                    width="100%"
                    label={step === "placing" ? "Placing order" : step === "paying" ? "Confirming payment" : `Place order & pay ${money(total)}`}
                    isLoading={step !== "idle"}
                    isDisabled={!dropoff || tooFar}
                    onClick={checkout}
                  />
                  <Text type="supporting">This is a mock payment. No real money moves.</Text>
                </>
              )}
            </VStack>
          </Card>
        </div>
      </div>

      {count > 0 && (
        <div className="sticky bottom-0 z-10 border-t border-border bg-surface p-3 lg:hidden">
          <Button
            variant="primary"
            size="lg"
            width="100%"
            label={`Review ${count} item${count === 1 ? "" : "s"}, ${money(total)}`}
            onClick={() => cartRef.current?.scrollIntoView({ behavior: "smooth" })}
          />
        </div>
      )}
    </CustomerShell>
  );
}

/** The square veg / non-veg mark used on food in India. */
function DietMark({ veg }: { veg: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" role="img" aria-label={veg ? "Vegetarian" : "Not vegetarian"} className={veg ? "text-success" : "text-error"}>
      <rect x="1" y="1" width="14" height="14" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="3.5" fill="currentColor" />
    </svg>
  );
}
