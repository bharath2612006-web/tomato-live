"use client";

import { Card } from "@astryxdesign/core/Card";
import { ClickableCard } from "@astryxdesign/core/ClickableCard";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { useRouter } from "next/navigation";
import { ErrorState, StatusBadge } from "@/components/common/status";
import { CuisineArt } from "@/components/customer/cuisine-art";
import { CustomerShell, useMe } from "@/components/customer/customer-shell";
import { api } from "@/lib/api";
import { distance, money } from "@/lib/format";
import { useRoleSession } from "@/lib/session";

export default function CustomerHome() {
  const token = useRoleSession("CUSTOMER").session!.token;
  const router = useRouter();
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
      <VStack gap={6} maxWidth={1120} className="mx-auto w-full px-4 py-6">
        {active.data?.orders?.length > 0 && (
          <Card padding={4}>
            <List density="compact" hasDividers edge="outset" header={<Heading level={2}>In progress</Heading>}>
              {active.data.orders.map((o: any) => (
                <ListItem
                  key={o.id}
                  href={`/customer/orders/${o.id}`}
                  label={o.restaurant.name}
                  description={`${money(o.total)} for ${o.items?.length ?? 0} item${o.items?.length === 1 ? "" : "s"}`}
                  endContent={<StatusBadge status={o.payment_status === "PENDING" ? "PENDING" : o.status} />}
                />
              ))}
            </List>
          </Card>
        )}

        <VStack gap={1}>
          <Heading level={1} type="display-3">Restaurants near you</Heading>
          <Text color="secondary">{me?.address ? `Delivering to ${me.address}` : "Bengaluru"}</Text>
        </VStack>

        {rest.error && <ErrorState error={rest.error} onRetry={() => rest.refetch()} />}
        <Grid columns={{ minWidth: 320, max: 3 }} gap={4}>
          {rest.isLoading || !me
            ? Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={112} />)
            : rest.data?.restaurants.map((r: any) => (
                <ClickableCard key={r.id} label={r.name} padding={0} onClick={() => router.push(`/customer/r/${r.id}`)} className="overflow-hidden">
                  <HStack gap={0} vAlign="stretch" className="h-full">
                  <CuisineArt cuisine={r.cuisine} className="w-24 shrink-0" />
                  <VStack gap={1} padding={4} className="min-w-0 flex-1">
                    <Heading level={2} maxLines={1}>{r.name}</Heading>
                    <HStack vAlign="center" gap={2}>
                      {r.rating && <Rating value={r.rating} />}
                      <Text color="secondary" maxLines={1}>{r.cuisine}</Text>
                    </HStack>
                    <Text type="supporting" hasTabularNumbers>
                      {[
                        r.is_open ? `${r.prep_minutes} min to prepare` : "Closed",
                        r.distance_m != null && `${distance(r.distance_m)} away`,
                        r.min_price != null && `from ${money(r.min_price)}`,
                      ].filter(Boolean).join(", ")}
                    </Text>
                  </VStack>
                  </HStack>
                </ClickableCard>
              ))}
        </Grid>
      </VStack>
    </CustomerShell>
  );
}

function Rating({ value }: { value: number }) {
  return (
    <HStack gap={1} vAlign="center">
      <Icon icon={Star} size="xsm" color="accent" label="Rating" />
      <Text weight="semibold" hasTabularNumbers>{Number(value).toFixed(1)}</Text>
    </HStack>
  );
}
