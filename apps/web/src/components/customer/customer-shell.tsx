"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { MapPin, ReceiptText } from "lucide-react";
import type { ReactNode } from "react";
import { Logo } from "@/components/brand/logo";
import { RoleSwitcher } from "@/components/shell/role-switcher";
import { ThemeToggle } from "@/components/shell/app-shell";
import { api, claims } from "@/lib/api";
import { useRoleSession } from "@/lib/session";
import { cn } from "@/lib/utils";

export type Me = { id: string; name: string; email: string; address: string | null; location: { lat: number; lng: number } | null };

export function useMe() {
  const token = useRoleSession("CUSTOMER").session?.token;
  return useQuery<Me>({ queryKey: ["me", token && claims(token).sub], queryFn: async () => (await api("/api/auth/me", { token })).user, enabled: !!token, staleTime: 60_000 });
}

export function CustomerShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const me = useMe().data;
  const pathname = usePathname();
  return (
    <div className="min-h-svh bg-background">
      <header className="sticky top-0 z-30 border-b bg-card/95 backdrop-blur">
        <div className={cn("mx-auto flex h-14 items-center gap-3 px-4", wide ? "max-w-7xl" : "max-w-6xl")}>
          <Link href="/customer" aria-label="Tomato Live — restaurants"><Logo showName /></Link>
          <div className="ml-2 hidden min-w-0 items-center gap-1.5 text-sm text-muted-foreground md:flex">
            <MapPin className="size-4 text-brand" aria-hidden />
            <span className="truncate">{me?.address ?? "Bengaluru"}</span>
          </div>
          <nav className="ml-auto flex items-center gap-1">
            <Link
              href="/customer/orders"
              aria-current={pathname.startsWith("/customer/orders") ? "page" : undefined}
              className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground", pathname.startsWith("/customer/orders") && "text-foreground")}
            >
              <ReceiptText className="size-4" /> <span className="hidden sm:inline">Orders</span>
            </Link>
            <ThemeToggle />
            <RoleSwitcher />
          </nav>
        </div>
      </header>
      {children}
    </div>
  );
}
