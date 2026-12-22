"use client";

import { TopNavItem } from "@astryxdesign/core/TopNav";
import { useQuery } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { RoleShell } from "@/components/shell/role-shell";
import { api, claims } from "@/lib/api";
import { useRoleSession } from "@/lib/session";

export type Me = { id: string; name: string; email: string; address: string | null; location: { lat: number; lng: number } | null };

export function useMe() {
  const token = useRoleSession("CUSTOMER").session?.token;
  return useQuery<Me>({ queryKey: ["me", token && claims(token).sub], queryFn: async () => (await api("/api/auth/me", { token })).user, enabled: !!token, staleTime: 60_000 });
}

export function CustomerShell({ children, height }: { children: ReactNode; height?: "fill" | "auto" }) {
  const orders = usePathname().startsWith("/customer/orders");
  return (
    <RoleShell
      title="Tomato Live"
      height={height}
      nav={
        <>
          <TopNavItem label="Restaurants" href="/customer" isSelected={!orders} />
          <TopNavItem label="Orders" href="/customer/orders" isSelected={orders} />
        </>
      }
    >
      {children}
    </RoleShell>
  );
}
