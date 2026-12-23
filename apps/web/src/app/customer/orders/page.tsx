"use client";

import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { ErrorState, StatusBadge } from "@/components/common/status";
import { CustomerShell } from "@/components/customer/customer-shell";
import { FoodPhoto } from "@/components/customer/food-photo";
import { api } from "@/lib/api";
import { dishPhoto, restaurantPhoto } from "@/lib/dishes";
import { money, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

export default function Orders() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const q = useQuery({ queryKey: ["my-orders"], queryFn: () => api("/api/orders?limit=50", { token }), refetchInterval: 8000 });
  const orders: any[] | undefined = q.data?.orders;
  return (
    <CustomerShell>
      <VStack gap={4} maxWidth={800} className="mx-auto w-full px-4 py-6">
        <Heading level={1} type="display-1">Your orders</Heading>
        {q.error && <ErrorState error={q.error} onRetry={() => q.refetch()} />}
        {q.isLoading && Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={96} />)}
        {orders?.length === 0 && (
          <EmptyState title="No orders yet" description="Your orders appear here once you place one." actions={<Button variant="primary" label="Browse restaurants" href="/customer" />} />
        )}
        {!!orders?.length && (
          <ul className="flex flex-col gap-3">
            {orders.map((o) => (
              <li key={o.id}>
                <Link href={`/customer/orders/${o.id}`} className="lift group flex overflow-hidden rounded-md bg-surface shadow-low">
                  <FoodPhoto src={dishPhoto(o.items?.[0]?.name ?? "") ?? restaurantPhoto(o.restaurant.name)} alt="" className="w-24 shrink-0 sm:w-32" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1 px-4 py-3">
                    <HStack hAlign="between" vAlign="start" gap={3}>
                      <Heading level={2} maxLines={1}>{o.restaurant.name}</Heading>
                      <span className="shrink-0"><StatusBadge status={o.status} /></span>
                    </HStack>
                    <Text maxLines={1}>{o.items?.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")}</Text>
                    <HStack hAlign="between" vAlign="end" gap={3}>
                      <Text type="supporting" hasTabularNumbers>{new Date(o.created_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}, #{shortId(o.id)}</Text>
                      <span className="figure text-xl">{money(o.total)}</span>
                    </HStack>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </VStack>
    </CustomerShell>
  );
}
