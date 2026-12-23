"use client";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Minus, Plus } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useParams, useRouter } from "next/navigation";
import { ViewTransition, useEffect, useMemo, useRef, useState } from "react";
import { Leaf } from "@/components/common/leaf";
import { Line } from "@/components/common/line";
import { AnimatedNumber } from "@/components/common/metric";
import { ErrorState } from "@/components/common/status";
import { Ticket, TicketPart } from "@/components/common/ticket";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { DropoffPicker } from "@/components/customer/dropoff-picker";
import { FoodPhoto } from "@/components/customer/food-photo";
import { reducedMotion } from "@/components/map/basemap";
import { BENGALURU, type P } from "@/components/map/map-canvas";
import { api, idempotencyKey } from "@/lib/api";
import { dishPhoto, restaurantDish, restaurantPhoto } from "@/lib/dishes";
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
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["restaurant", id], queryFn: () => api(`/api/restaurants/${id}`),
    // The list already knows the name and address: show them at once while the menu loads.
    placeholderData: () => qc.getQueriesData<any>({ queryKey: ["restaurants"] }).flatMap(([, d]) => d?.restaurants ?? []).find((r) => r.id === id),
  });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [dropoff, setDropoff] = useState<P | null>(null);
  const [step, setStep] = useState<"idle" | "placing" | "paying">("idle");
  const keyRef = useRef<string | null>(null);
  const cartRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [section, setSection] = useState<string | null>(null);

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
  // Marks the menu section being read.
  useEffect(() => {
    const seen = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) setSection((e.target as HTMLElement).dataset.section ?? null);
    }, { rootMargin: "-25% 0px -65% 0px" });
    document.querySelectorAll("[data-section]").forEach((el) => seen.observe(el));
    return () => seen.disconnect();
  }, [groups]);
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

  function addDish(i: MenuItem, from: HTMLElement) {
    add(i.id, 1);
    const photo = from.closest("[data-dish]")?.querySelector("img");
    const target = [cartRef.current, barRef.current].find((el) => el && el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().top < window.innerHeight);
    if (photo && target) flyTo(photo, target);
  }

  return (
    <CustomerShell>
      <Leaf>
        <div className="mx-auto grid w-full max-w-[1240px] md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <VStack gap={2} className="order-2 px-4 pb-6 pt-4 md:order-1 md:px-6 md:py-8">
            <HStack className="-ml-2">
              <Button variant="ghost" size="sm" label="All restaurants" icon={<Icon icon={ArrowLeft} size="sm" />} href="/customer" />
            </HStack>
            {!r ? <Skeleton height={110} /> : (
              <>
                <Heading level={1} type="display-1">{r.name}</Heading>
                <Text type="large" color="secondary">{r.cuisine}, {r.address}</Text>
                <HStack gap={6} wrap="wrap" className="pt-4">
                  {r.rating && <Fact value={Number(r.rating).toFixed(1)} label="rating" />}
                  <Fact value={`${r.prep_minutes} min`} label="to prepare" />
                  {tripM != null && <Fact value={distance(tripM)} label="from you" />}
                </HStack>
              </>
            )}
          </VStack>
          <ViewTransition name={`food-${id}`} share="photo" default="none">
            <FoodPhoto src={r ? restaurantPhoto(r.name) : null} alt={(r && restaurantDish(r.name)) ?? "Food"} eager className="order-1 h-52 md:order-2 md:h-auto md:min-h-72" />
          </ViewTransition>
        </div>
      </Leaf>

      {groups.length > 1 && (
        <div className="sticky top-(--appshell-header-height,48px) z-10 border-b border-border bg-body">
          <HStack gap={1} className="mx-auto w-full max-w-[1240px] overflow-x-auto px-2 py-2 md:px-4" role="navigation" aria-label="Menu sections">
            {groups.map(([category]) => (
              <Button key={category} size="sm" variant={(section ?? groups[0]?.[0]) === category ? "secondary" : "ghost"} label={category} onClick={() => document.getElementById(sectionId(category))?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth" })} />
            ))}
          </HStack>
        </div>
      )}

      <div className="mx-auto grid w-full max-w-[1240px] gap-8 px-4 py-6 md:px-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <VStack gap={8} className="min-w-0">
          {!r?.menu && Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={128} />)}
          {r && !r.is_open && <Banner status="warning" title="This restaurant is closed" />}
          {groups.map(([category, items]) => (
            <section key={category} id={sectionId(category)} data-section={category} className="scroll-mt-32">
              <VStack gap={3}>
                <Heading level={2} type="display-3">{category}</Heading>
                {items.map((i) => (
                  <Dish key={i.id} item={i} quantity={cart[i.id] ?? 0} canOrder={!!i.available && !!r?.is_open} onAdd={(el) => addDish(i, el)} onRemove={() => add(i.id, -1)} />
                ))}
              </VStack>
            </section>
          ))}
        </VStack>

        <div ref={cartRef} className="scroll-mt-32 lg:sticky lg:top-32 lg:self-start">
          <ViewTransition name="order-ticket" share="sheet" default="none">
            <Ticket role="complementary" aria-label="Cart">
              <TicketPart><Heading level={2} type="display-3">Your order</Heading></TicketPart>
              {lines.length === 0 ? <TicketPart torn><Text color="secondary">Nothing here yet. Add a dish and it prints on this ticket.</Text></TicketPart> : (
                <>
                  <TicketPart torn>
                    <AnimatePresence initial={false}>
                      {lines.map((l) => (
                        <motion.div key={l.id} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }} className="overflow-hidden">
                          <div className="pb-2"><Line label={`${l.qty} × ${l.name}`} value={money(l.price * l.qty)} /></div>
                        </motion.div>
                      ))}
                    </AnimatePresence>
                    <Line label="Delivery" value={money(DELIVERY_FEE)} />
                    <HStack hAlign="between" vAlign="end" className="pt-4">
                      <Text weight="bold">Total</Text>
                      <span className="figure text-4xl"><AnimatedNumber value={total} format={(v) => money(Math.round(v / 100) * 100)} /></span>
                    </HStack>
                  </TicketPart>
                  <TicketPart torn>
                    <VStack gap={2}>
                      <Text weight="bold">Deliver to</Text>
                      {r && dropoff && <DropoffPicker restaurant={{ lat: r.lat, lng: r.lng }} value={dropoff} onChange={setDropoff} />}
                      <Text type="supporting" hasTabularNumbers>Tap the map or drag the pin{tripM != null && `. ${distance(tripM)} from the restaurant`}</Text>
                      {tooFar && <Banner status="error" title="Too far away" description="We deliver within 20 km of the restaurant." />}
                    </VStack>
                  </TicketPart>
                  <TicketPart>
                    <VStack gap={2}>
                      <Button
                        variant="primary"
                        size="lg"
                        width="100%"
                        elevation="med"
                        label={step === "placing" ? "Placing order" : step === "paying" ? "Confirming payment" : `Place order & pay ${money(total)}`}
                        isLoading={step !== "idle"}
                        isDisabled={!dropoff || tooFar}
                        onClick={checkout}
                      />
                      <Text type="supporting">This is a mock payment. No real money moves.</Text>
                    </VStack>
                  </TicketPart>
                </>
              )}
            </Ticket>
          </ViewTransition>
        </div>
      </div>

      <AnimatePresence>
        {count > 0 && (
          <motion.div ref={barRef} initial={{ y: 90 }} animate={{ y: 0 }} exit={{ y: 90 }} transition={{ type: "spring", stiffness: 380, damping: 34 }} className="leaf sticky bottom-0 z-10 p-3 lg:hidden">
            <Button
              variant="primary"
              size="lg"
              width="100%"
              label={`Review ${count} item${count === 1 ? "" : "s"}, ${money(total)}`}
              onClick={() => cartRef.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth" })}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </CustomerShell>
  );
}

const sectionId = (category: string) => `menu-${category.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

/** Sends a copy of the dish photo to the ticket, so it is clear where the dish went. */
function flyTo(photo: HTMLImageElement, target: HTMLElement) {
  if (reducedMotion()) return;
  const a = photo.getBoundingClientRect(), b = target.getBoundingClientRect();
  const copy = photo.cloneNode() as HTMLImageElement;
  copy.alt = "";
  copy.className = "";
  Object.assign(copy.style, { position: "fixed", left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${a.height}px`, objectFit: "cover", borderRadius: "10px", zIndex: "50", pointerEvents: "none", boxShadow: "var(--shadow-high)" });
  document.body.append(copy);
  const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = Math.max(b.top, 0) + 60 - (a.top + a.height / 2);
  copy.animate([
    { transform: "none", opacity: 1 },
    { transform: `translate(${dx * 0.45}px, ${dy * 0.45 - 70}px) scale(.62) rotate(5deg)`, opacity: 1, offset: 0.5 },
    { transform: `translate(${dx}px, ${dy}px) scale(.16) rotate(12deg)`, opacity: 0.35 },
  ], { duration: 520, easing: "cubic-bezier(.45,.05,.55,1)" }).finished.finally(() => copy.remove());
}

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <VStack gap={1}>
      <span className="figure text-3xl">{value}</span>
      <Text type="supporting">{label}</Text>
    </VStack>
  );
}

function Dish({ item: i, quantity, canOrder, onAdd, onRemove }: { item: MenuItem; quantity: number; canOrder: boolean; onAdd: (el: HTMLElement) => void; onRemove: () => void }) {
  const photo = dishPhoto(i.name);
  return (
    <HStack gap={4} vAlign="stretch" data-dish className="group overflow-hidden rounded-lg bg-card shadow-low">
      <FoodPhoto src={photo} alt={i.name} className="w-32 shrink-0 sm:w-44" />
      <VStack gap={1} className="min-w-0 flex-1 py-4 pr-4">
        <HStack gap={2} vAlign="center">
          <DietMark veg={i.is_veg} />
          <Heading level={3} type="display-3" maxLines={2}>{i.name}</Heading>
        </HStack>
        {i.description && <Text color="secondary" maxLines={2}>{i.description}</Text>}
        <HStack hAlign="between" vAlign="center" className="mt-auto pt-3">
          <span className="figure text-2xl">{money(i.price)}</span>
          {quantity ? (
            <HStack gap={1} vAlign="center" className="rounded-md bg-muted p-0.5">
              <IconButton size="sm" variant="ghost" label={`Remove one ${i.name}`} icon={<Icon icon={Minus} size="sm" />} onClick={onRemove} />
              <motion.span key={quantity} initial={{ scale: 1.5 }} animate={{ scale: 1 }} transition={{ type: "spring", stiffness: 500, damping: 22 }} aria-live="polite" className="figure w-6 text-center text-xl">{quantity}</motion.span>
              <IconButton size="sm" variant="ghost" label={`Add one ${i.name}`} icon={<Icon icon={Plus} size="sm" />} onClick={(e) => onAdd(e.currentTarget as HTMLElement)} />
            </HStack>
          ) : (
            <Button variant="primary" label="Add" isDisabled={!canOrder} onClick={(e) => onAdd(e.currentTarget as HTMLElement)} />
          )}
        </HStack>
      </VStack>
    </HStack>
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
