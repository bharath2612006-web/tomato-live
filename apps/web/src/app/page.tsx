"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Bike, ChefHat, LayoutGrid, Loader2, ShoppingBag } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Logo } from "@/components/brand/logo";
import { ThemeToggle } from "@/components/shell/app-shell";
import { API_URL, api } from "@/lib/api";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions } from "@/lib/session";
import { cn } from "@/lib/utils";

const ICONS = { ADMIN: LayoutGrid, CUSTOMER: ShoppingBag, RESTAURANT: ChefHat, RIDER: Bike } as const;
const TITLES = { ADMIN: "Operations", CUSTOMER: "Customer", RESTAURANT: "Kitchen", RIDER: "Rider" } as const;

export default function Home() {
  const { sessions, login } = useSessions();
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const health = useQuery({ queryKey: ["health"], queryFn: () => api("/health"), refetchInterval: 5000, retry: false });

  async function open(a: (typeof DEMO_ACCOUNTS)[number]) {
    if (sessions[a.role]) return router.push(a.home);
    setBusy(a.role);
    try {
      await login(a.email, DEMO_PASSWORD);
      router.push(a.home);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const h = health.data;
  return (
    <div className="min-h-svh bg-background">
      <header className="flex h-14 items-center justify-between border-b bg-card px-4 sm:px-6">
        <Logo showName />
        <div className="flex items-center gap-1">
          <a href={`${API_URL}/docs`} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
            API docs <ArrowUpRight className="size-3.5" />
          </a>
          <ThemeToggle />
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-14">
        <p className="text-sm font-medium text-brand">Dispatch & live tracking</p>
        <h1 className="mt-1 max-w-2xl text-2xl font-semibold tracking-tight sm:text-3xl">Assign the nearest free rider in seconds — and show every move live.</h1>
        <p className="mt-2 max-w-2xl text-[15px] text-muted-foreground">
          Pick a workspace. Each one signs in with a real local demo account; open them in separate tabs to watch an order travel from checkout to doorstep.
        </p>

        <div className="mt-8 grid gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2">
          {DEMO_ACCOUNTS.map((a) => {
            const Icon = ICONS[a.role];
            const signed = !!sessions[a.role];
            return (
              <button
                key={a.role}
                onClick={() => open(a)}
                className="group flex items-start gap-4 bg-card p-5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/60"
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                  <Icon className="size-5" strokeWidth={1.8} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="font-semibold">{TITLES[a.role]}</span>
                    {signed && <span className="rounded bg-success-soft px-1.5 text-[11px] font-medium text-success">signed in</span>}
                  </span>
                  <span className="mt-0.5 block text-sm text-muted-foreground">{a.blurb}</span>
                  <span className="mt-2 block font-mono text-xs text-muted-foreground">{a.email}</span>
                </span>
                {busy === a.role ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : <ArrowUpRight className="size-4 text-muted-foreground transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />}
              </button>
            );
          })}
        </div>

        <section className="mt-8 rounded-xl border bg-card" aria-label="System status">
          <div className="flex items-center justify-between border-b px-5 py-3">
            <h2 className="text-sm font-semibold">System</h2>
            <span className="font-mono text-xs text-muted-foreground">{API_URL}</span>
          </div>
          <div className="grid grid-cols-2 divide-x sm:grid-cols-4">
            {[
              ["API", health.isError ? false : h ? true : null],
              ["PostgreSQL + PostGIS", h ? h.components.database.status === "up" : health.isError ? false : null],
              ["Redis", h ? h.components.redis.status === "up" : health.isError ? false : null],
              ["Dispatch worker", h ? h.components.worker.status === "up" : health.isError ? false : null],
            ].map(([label, ok]) => (
              <div key={label as string} className="flex items-center gap-2 px-5 py-3 text-sm">
                <span className={cn("size-2 rounded-full", ok === null ? "bg-border" : ok ? "bg-success" : "bg-destructive")} />
                {label}
              </div>
            ))}
          </div>
        </section>

        <p className="mt-6 text-xs text-muted-foreground">
          Demo password for every local account: <span className="font-mono">{DEMO_PASSWORD}</span>. Demo accounts and evaluation hooks are for local and evaluation environments only.{" "}
          <Link href="/ops/system" className="underline underline-offset-2">System health</Link>
        </p>
      </main>
    </div>
  );
}
