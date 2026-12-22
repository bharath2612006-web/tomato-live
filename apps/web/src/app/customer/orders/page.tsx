"use client";

import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { List, ListItem } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { ErrorState, StatusBadge } from "@/components/common/status";
import { CustomerShell } from "@/components/customer/customer-shell";
import { api } from "@/lib/api";
import { money, shortId } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

export default function Orders() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const q = useQuery({ queryKey: ["my-orders"], queryFn: () => api("/api/orders?limit=50", { token }), refetchInterval: 8000 });
  const orders: any[] | undefined = q.data?.orders;
  return (
    <CustomerShell>
      <VStack gap={4} maxWidth={800} className="mx-auto w-full px-4 py-6">
        <Heading level={1} type="display-3">Your orders</Heading>
        {q.error && <ErrorState error={q.error} onRetry={() => q.refetch()} />}
        {q.isLoading && Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={64} />)}
        {orders?.length === 0 && (
          <EmptyState title="No orders yet" description="Your orders appear here once you place one." actions={<Button variant="primary" label="Browse restaurants" href="/customer" />} />
        )}
        {!!orders?.length && (
          <Card padding={4}>
            <List edge="outset" hasDividers>
              {orders.map((o) => (
                <ListItem
                  key={o.id}
                  href={`/customer/orders/${o.id}`}
                  label={o.restaurant.name}
                  description={
                    <VStack gap={0}>
                      <Text type="supporting" maxLines={1}>{o.items?.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")}</Text>
                      <Text type="supporting" hasTabularNumbers>
                        {new Date(o.created_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}, #{shortId(o.id)}
                      </Text>
                    </VStack>
                  }
                  endContent={
                    <HStack gap={3} vAlign="center">
                      <Text hasTabularNumbers>{money(o.total)}</Text>
                      <StatusBadge status={o.status} />
                    </HStack>
                  }
                />
              ))}
            </List>
          </Card>
        )}
      </VStack>
    </CustomerShell>
  );
}
