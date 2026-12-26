"use client";

import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Link } from "@astryxdesign/core/Link";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Bike, ChefHat, LayoutGrid, ShoppingBag } from "lucide-react";
import * as maplibregl from "maplibre-gl";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Ticket, TicketPart } from "@/components/common/ticket";
import { MapCanvas, fitTo, useMap } from "@/components/map/map-canvas";
import { photoEl } from "@/components/map/markers";
import { RoleShell } from "@/components/shell/role-shell";
import { API_URL, api } from "@/lib/api";
import { restaurantPhoto } from "@/lib/dishes";
import { useNotify } from "@/lib/notify";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions, wantsOwnPassword } from "@/lib/session";

const APPS = {
  ADMIN: { icon: LayoutGrid, title: "Operations" },
  CUSTOMER: { icon: ShoppingBag, title: "Customer" },
  RESTAURANT: { icon: ChefHat, title: "Kitchen" },
  RIDER: { icon: Bike, title: "Rider" },
} as const;

type Kitchen = { id: string; name: string; lat: number; lng: number };
const CUSTOMER = DEMO_ACCOUNTS.find((a) => a.role === "CUSTOMER")!;

export default function Home() {
  const { sessions, login } = useSessions();
  const router = useRouter();
  const notify = useNotify();
  const [busy, setBusy] = useState<string | null>(null);
  const health = useQuery({ queryKey: ["health"], queryFn: () => api("/health"), refetchInterval: 5000, retry: false });

  const restaurants = useQuery({ queryKey: ["restaurants-public"], queryFn: () => api<{ restaurants: Kitchen[] }>("/api/restaurants"), staleTime: 60_000 });

  async function open(a: (typeof DEMO_ACCOUNTS)[number], to = a.home) {
    if (sessions[a.role]) return router.push(to);
    setBusy(a.role);
    try {
      await login(a.email, DEMO_PASSWORD);
      router.push(to);
    } catch (e) {
      if (wantsOwnPassword(a, e)) router.push(to);
      else notify.error(e);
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

  const list = restaurants.data?.restaurants ?? [];
  return (
    <RoleShell title="Tomato Live">
      <div className="relative lg:h-[calc(100svh-var(--appshell-header-height,48px))]">
        <MapCanvas tilted zoom={12} className="relative h-[42svh] lg:absolute lg:inset-0 lg:h-full">
          <Kitchens list={list} onPick={(id) => void open(CUSTOMER, `/customer/r/${id}`)} />
        </MapCanvas>
        <div className="relative z-10 -mt-10 px-3 pb-8 lg:absolute lg:inset-y-0 lg:left-8 lg:mt-0 lg:flex lg:w-[430px] lg:items-center lg:overflow-y-auto lg:p-0">
          <Ticket className="w-full">
            <TicketPart>
              <Heading level={1} type="display-1">One order, four apps</Heading>
              <Text color="secondary" display="block" className="pt-2">Open each app in its own tab, place an order, and follow it from the kitchen to the door.</Text>
            </TicketPart>
            <ul className="ticket-tear">
              {DEMO_ACCOUNTS.map((a) => (
                <li key={a.role} className="border-b border-border last:border-0">
                  <button type="button" aria-label={`Open ${APPS[a.role].title}`} disabled={!!busy} onClick={() => void open(a)} className="group flex w-full cursor-pointer items-center gap-4 px-5 py-3.5 text-left transition-colors hover:bg-(--color-accent-muted) focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-(--color-accent)">
                    <span className="flex size-11 shrink-0 items-center justify-center rounded-md bg-(--tl-leaf) text-(--color-on-dark) transition-colors group-hover:bg-(--color-accent)"><Icon icon={APPS[a.role].icon} color="inherit" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="figure block text-2xl">{APPS[a.role].title}</span>
                      <Text type="supporting" maxLines={2}>{a.blurb}</Text>
                    </span>
                    {busy === a.role ? <Spinner size="sm" label="Signing in" /> : <span className="transition-transform duration-200 group-hover:translate-x-1"><Icon icon={ArrowRight} color="secondary" /></span>}
                  </button>
                </li>
              ))}
            </ul>
            <TicketPart torn>
              <VStack gap={3}>
                <HStack gap={4} vAlign="center" wrap="wrap" as="section" aria-label="System status">
                  {services.map(([name, ok]) => (
                    <HStack key={name} gap={1.5} vAlign="center">
                      <StatusDot variant={ok === undefined ? "neutral" : ok ? "success" : "error"} label={ok === undefined ? "Checking" : ok ? "Up" : "Down"} />
                      <Text type="supporting">{name}</Text>
                    </HStack>
                  ))}
                </HStack>
                <Text>New here? <Link href="/signup">Create your own account</Link></Text>
                <Text type="supporting">
                  Demo accounts use the password {DEMO_PASSWORD} and exist only in local and evaluation setups. A public site can keep the Operations password private.{" "}
                  <Link href={`${API_URL}/docs`} target="_blank" type="supporting">API docs</Link>, <Link href="/food/CREDITS.md" target="_blank" type="supporting">photo credits</Link>
                </Text>
              </VStack>
            </TicketPart>
          </Ticket>
        </div>
      </div>
    </RoleShell>
  );
}

/** The real restaurants, dropped onto the map one after another. Choosing one opens its menu. */
function Kitchens({ list, onPick }: { list: Kitchen[]; onPick: (id: string) => void }) {
  const map = useMap()!;
  const pick = useRef(onPick);
  pick.current = onPick;
  const key = list.map((r) => r.id).join();
  useEffect(() => {
    const shown = list.filter((r) => restaurantPhoto(r.name));
    if (!shown.length) return;
    const wide = map.getContainer().clientWidth >= 1000;
    fitTo(map, shown, { padding: wide ? { top: 130, bottom: 50, left: 540, right: 110 } : { top: 90, bottom: 60, left: 70, right: 70 }, maxZoom: 13 });
    const markers = shown.map((r, i) => {
      const el = photoEl(r.name, restaurantPhoto(r.name)!);
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", `Open the menu of ${r.name}`);
      el.tabIndex = 0;
      el.style.cursor = "pointer";
      (el.firstElementChild as HTMLElement).style.animationDelay = `${i * 90}ms`;
      const go = () => pick.current(r.id);
      el.addEventListener("click", go);
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
      return new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([r.lng, r.lat]).addTo(map);
    });
    return () => markers.forEach((x) => x.remove());
  }, [map, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
