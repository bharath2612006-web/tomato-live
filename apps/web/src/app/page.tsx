"use client";

import { Button } from "@astryxdesign/core/Button";
import { ClickableCard } from "@astryxdesign/core/ClickableCard";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Link } from "@astryxdesign/core/Link";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Bike, BookOpen, ChefHat, LayoutGrid, ShoppingBag } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RoleShell } from "@/components/shell/role-shell";
import { API_URL, api } from "@/lib/api";
import { useNotify } from "@/lib/notify";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions } from "@/lib/session";

const APPS = {
  ADMIN: { icon: LayoutGrid, title: "Operations" },
  CUSTOMER: { icon: ShoppingBag, title: "Customer" },
  RESTAURANT: { icon: ChefHat, title: "Kitchen" },
  RIDER: { icon: Bike, title: "Rider" },
} as const;

export default function Home() {
  const { sessions, login } = useSessions();
  const router = useRouter();
  const notify = useNotify();
  const [busy, setBusy] = useState<string | null>(null);
  const health = useQuery({ queryKey: ["health"], queryFn: () => api("/health"), refetchInterval: 5000, retry: false });

  async function open(a: (typeof DEMO_ACCOUNTS)[number]) {
    if (sessions[a.role]) return router.push(a.home);
    setBusy(a.role);
    try {
      await login(a.email, DEMO_PASSWORD);
      router.push(a.home);
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
    }
  }

  const c = health.data?.components;
  const up = (v: boolean | undefined) => (health.isError ? false : v);
  const services: Array<[string, boolean | undefined]> = [
    ["API", up(health.data ? true : undefined)],
    ["PostgreSQL", up(c && c.database.status === "up")],
    ["Redis", up(c && c.redis.status === "up")],
    ["Dispatch worker", up(c && c.worker.status === "up")],
  ];

  return (
    <RoleShell title="Tomato Live">
      <VStack gap={8} maxWidth={960} className="mx-auto w-full px-4 py-10">
        <VStack gap={2}>
          <Heading level={1} type="display-2">Food delivery dispatch, live</Heading>
          <Text type="large" color="secondary">
            Open each app in its own tab, place an order, and follow it from the kitchen to the door.
          </Text>
        </VStack>

        <Grid columns={{ minWidth: 320, max: 2 }} gap={3}>
          {DEMO_ACCOUNTS.map((a) => (
            <ClickableCard key={a.role} label={`Open ${APPS[a.role].title}`} padding={5} onClick={() => void open(a)}>
              <HStack gap={4} vAlign="start">
                <Icon icon={APPS[a.role].icon} size="lg" color="accent" />
                <StackItem size="fill">
                  <VStack gap={1}>
                    <Heading level={2}>{APPS[a.role].title}</Heading>
                    <Text color="secondary">{a.blurb}</Text>
                    <Text type="supporting">{sessions[a.role] ? `Signed in as ${sessions[a.role]!.user.name}` : a.email}</Text>
                  </VStack>
                </StackItem>
                {busy === a.role ? <Spinner size="sm" label="Signing in" /> : <Icon icon={ArrowRight} color="secondary" />}
              </HStack>
            </ClickableCard>
          ))}
        </Grid>

        <HStack gap={5} vAlign="center" wrap="wrap" as="section" aria-label="System status">
          {services.map(([name, ok]) => (
            <HStack key={name} gap={2} vAlign="center">
              <StatusDot variant={ok === undefined ? "neutral" : ok ? "success" : "error"} label={ok === undefined ? "Checking" : ok ? "Up" : "Down"} />
              <Text>{name}</Text>
            </HStack>
          ))}
          <Button variant="ghost" size="sm" label="API docs" icon={<Icon icon={BookOpen} size="sm" />} href={`${API_URL}/docs`} target="_blank" />
        </HStack>

        <Text type="supporting">
          Every demo account uses the password {DEMO_PASSWORD}. They exist only in local and evaluation setups. See{" "}
          <Link href="/ops/system" type="supporting">system health</Link> for details.
        </Text>
      </VStack>
    </RoleShell>
  );
}
