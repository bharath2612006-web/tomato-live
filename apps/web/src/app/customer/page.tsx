"use client";

import { Button } from "@astryxdesign/core/Button";
import { ClickableCard } from "@astryxdesign/core/ClickableCard";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { MapPin, Star } from "lucide-react";
import { motion } from "motion/react";
import { useRouter } from "next/navigation";
import { ViewTransition } from "react";
import { Leaf } from "@/components/common/leaf";
import { ErrorState, statusLabel } from "@/components/common/status";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { FoodPhoto } from "@/components/customer/food-photo";
import { api } from "@/lib/api";
import { restaurantDish, restaurantPhoto } from "@/lib/dishes";
import { distance, money } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

type Restaurant = { id: string; name: string; cuisine: string | null; rating: string | null; prep_minutes: number; is_open: boolean; distance_m: number | null; min_price: number | null };

export default function CustomerHome() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const me = useMe().data;
  const loc = me?.location;
  const rest = useQuery<{ restaurants: Restaurant[] }>({
    queryKey: ["restaurants", loc?.lat, loc?.lng],
    queryFn: () => api(`/api/restaurants${loc ? `?lat=${loc.lat}&lng=${loc.lng}` : ""}`),
    enabled: !!me,
  });
  const active = useQuery({ queryKey: ["my-active"], queryFn: () => api("/api/orders?active=true&limit=5", { token }), refetchInterval: 5000 });

  return (
    <CustomerShell>
      <VStack gap={6} maxWidth={1240} className="mx-auto w-full px-4 pb-14 pt-6 md:px-6 md:pt-8">
        {active.data?.orders?.length > 0 && <ActiveOrder order={active.data.orders[0]} more={active.data.orders.length - 1} />}

        <HStack hAlign="between" vAlign="end" wrap="wrap" gap={3}>
          <Heading level={1} type="display-1">Restaurants near you</Heading>
          <HStack gap={1.5} vAlign="center">
            <Icon icon={MapPin} size="sm" color="accent" />
            <Text weight="semibold">{me?.address ?? "Bengaluru"}</Text>
          </HStack>
        </HStack>

        {rest.error && <ErrorState error={rest.error} onRetry={() => rest.refetch()} />}
        {/* The nearest restaurant leads; the others follow in a tighter grid. */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 lg:gap-5">
          {rest.isLoading || !me
            ? Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={i ? 260 : "100%"} className={i ? "" : "min-h-72 sm:col-span-2 lg:row-span-2"} />)
            : rest.data?.restaurants.map((r, i) => <RestaurantCard key={r.id} restaurant={r} index={i} />)}
        </div>
      </VStack>
    </CustomerShell>
  );
}

function RestaurantCard({ restaurant: r, index }: { restaurant: Restaurant; index: number }) {
  const router = useRouter();
  const lead = index === 0;
  return (
    <motion.div
      className={`h-full ${lead ? "sm:col-span-2 lg:row-span-2" : ""}`}
      initial={{ opacity: 0, y: 24 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 260, damping: 28, delay: Math.min(index, 8) * 0.045 }}
    >
      <ClickableCard label={r.name} padding={0} elevation="med" onClick={() => router.push(`/customer/r/${r.id}`)} className="lift group h-full overflow-hidden">
        <VStack gap={0} className="h-full">
          <ViewTransition name={`food-${r.id}`} share="photo" default="none">
            <FoodPhoto src={restaurantPhoto(r.name)} alt={restaurantDish(r.name) ?? r.name} eager={index < 3} className={lead ? "min-h-64 w-full flex-1" : "h-40 w-full"} />
          </ViewTransition>
          <HStack gap={3} padding={4} vAlign="start">
            <StackItem size="fill">
              <VStack gap={0.5}>
                <Heading level={2} type={lead ? "display-2" : undefined}>{r.name}</Heading>
                <Text color="secondary">{r.cuisine}</Text>
                <Text type="supporting" hasTabularNumbers>
                  {[
                    r.is_open ? `${r.prep_minutes} min to prepare` : "Closed",
                    r.distance_m != null && `${distance(r.distance_m)} away`,
                    r.min_price != null && `from ${money(r.min_price)}`,
                  ].filter(Boolean).join(", ")}
                </Text>
              </VStack>
            </StackItem>
            {r.rating && (
              <Leaf className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1">
                <Text weight="bold" hasTabularNumbers>{Number(r.rating).toFixed(1)}</Text>
                <Icon icon={Star} size="xsm" color="inherit" label="Rating" />
              </Leaf>
            )}
          </HStack>
        </VStack>
      </ClickableCard>
    </motion.div>
  );
}

/** The latest open order. Older ones are a tap away on the orders page. */
function ActiveOrder({ order: o, more }: { order: any; more: number }) {
  const pending = o.payment_status === "PENDING";
  return (
    <Leaf className="flex items-center gap-4 overflow-hidden rounded-lg pr-4 shadow-med">
      <FoodPhoto src={restaurantPhoto(o.restaurant.name)} alt="" eager className="size-20 shrink-0" />
      <StackItem size="fill" className="min-w-0">
        <VStack gap={0}>
          <Heading level={2} maxLines={1}>{statusLabel(pending ? "PENDING" : o.status)}</Heading>
          <Text color="secondary" maxLines={1}>{o.restaurant.name}, {money(o.total)}</Text>
        </VStack>
      </StackItem>
      {more > 0 && <Button variant="ghost" label={`${more} more open`} href="/customer/orders" className="max-sm:hidden" />}
      <Button variant="primary" label={pending ? "Pay now" : "Track order"} href={`/customer/orders/${o.id}`} className="shrink-0" />
    </Leaf>
  );
}
