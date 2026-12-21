"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CheckCircle2, CircleX, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/shell/app-shell";
import { ErrorState } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { API_URL, api } from "@/lib/api";
import { ago, num } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { cn } from "@/lib/utils";

function Panel({ title, children, action, className }: { title: string; children: React.ReactNode; action?: React.ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-xl border bg-card", className)}>
      <div className="flex h-11 items-center justify-between border-b px-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Dot({ ok, warn }: { ok: boolean; warn?: boolean }) {
  return <span className={cn("size-2 shrink-0 rounded-full", ok ? (warn ? "bg-warning" : "bg-success") : "bg-destructive")} />;
}

export default function SystemPage() {
  const token = useRoleSession("ADMIN").session!.token;
  const health = useQuery({ queryKey: ["health-full"], queryFn: () => fetch(`${API_URL}/health`).then((r) => r.json()), refetchInterval: 4000 });
  const sys = useQuery({ queryKey: ["ops-system"], queryFn: () => api("/api/ops/system", { token }), refetchInterval: 4000 });
  const inv = useQuery({ queryKey: ["ops-invariants"], queryFn: () => api("/api/ops/invariants", { token }), refetchInterval: 15000 });
  const h = health.data;
  const s = sys.data;

  return (
    <AppShell
      title="System health"
      subtitle="API, database, queues, worker and correctness invariants"
      actions={<a href={`${API_URL}/docs`} target="_blank" rel="noreferrer" className="hidden h-8 items-center gap-1 rounded-lg border bg-card px-2.5 text-sm font-medium hover:bg-muted sm:inline-flex">Swagger <ArrowUpRight className="size-3.5" /></a>}
    >
      <div className="mx-auto grid max-w-7xl gap-4 p-4 sm:p-6 lg:grid-cols-3">
        <Panel title="Components" className="lg:col-span-1">
          {!h ? <Skeleton className="m-4 h-32" /> : (
            <ul className="divide-y">
              {Object.entries(h.components as Record<string, any>).map(([k, v]) => (
                <li key={k} className="flex items-center gap-2.5 px-4 py-2.5 text-sm">
                  <Dot ok={v.status === "up"} warn={v.status === "stale"} />
                  <span className="flex-1 font-medium capitalize">{k === "api" ? "API" : k}</span>
                  <span className="tnum text-xs text-muted-foreground">
                    {v.latency_ms != null ? `${v.latency_ms} ms` : v.age_s != null ? `beat ${v.age_s}s ago` : v.status}
                  </span>
                </li>
              ))}
              <li className="flex flex-wrap gap-1.5 px-4 py-3">
                {Object.entries(h.features as Record<string, boolean>).map(([k, on]) => (
                  <span key={k} className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", on ? "bg-success-soft text-success" : "bg-muted text-muted-foreground")}>{k.replace(/_/g, " ")}: {on ? "on" : "off"}</span>
                ))}
              </li>
              <li className="px-4 py-2 text-xs text-muted-foreground">Uptime {num(h.uptime_s)} s · version {h.version}</li>
            </ul>
          )}
        </Panel>

        <Panel title="Queues (BullMQ)" className="lg:col-span-2">
          {sys.error ? <ErrorState error={sys.error} onRetry={() => sys.refetch()} /> : !s ? <Skeleton className="m-4 h-32" /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b text-left text-xs text-muted-foreground">
                  <tr>{["Queue", "Waiting", "Active", "Delayed", "Failed", "Completed"].map((c) => <th key={c} className="px-4 py-2 font-normal">{c}</th>)}</tr>
                </thead>
                <tbody className="tnum">
                  {Object.entries(s.queues as Record<string, any>).map(([name, q]) => (
                    <tr key={name} className="border-b last:border-0">
                      <td className="px-4 py-2 font-mono text-xs">{name}</td>
                      <td className="px-4 py-2">{q?.waiting ?? "—"}</td>
                      <td className="px-4 py-2">{q?.active ?? "—"}</td>
                      <td className="px-4 py-2">{q?.delayed ?? "—"}</td>
                      <td className={cn("px-4 py-2", q?.failed > 0 && "text-destructive")}>{q?.failed ?? "—"}</td>
                      <td className="px-4 py-2 text-muted-foreground">{q?.completed ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {Object.values(s.queues as Record<string, any>).some((q) => q?.recent_failures?.length) && (
                <div className="border-t px-4 py-3">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">Recent failed jobs</p>
                  <ul className="space-y-1 font-mono text-[11px]">
                    {Object.values(s.queues as Record<string, any>).flatMap((q) => q?.recent_failures ?? []).map((f: any) => (
                      <li key={f.id} className="truncate"><span className="text-destructive">{f.name}</span> {f.id} · attempts {f.attempts} · {f.reason}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="grid grid-cols-2 divide-x border-t text-sm sm:grid-cols-4">
                <div className="px-4 py-3"><p className="text-xs text-muted-foreground">Outbox backlog</p><p className="tnum font-semibold">{s.outbox.backlog}</p></div>
                <div className="px-4 py-3"><p className="text-xs text-muted-foreground">Oldest unpublished</p><p className="tnum font-semibold">{s.outbox.oldest_unpublished_s == null ? "—" : `${s.outbox.oldest_unpublished_s}s`}</p></div>
                <div className="px-4 py-3"><p className="text-xs text-muted-foreground">Worker heartbeat</p><p className="tnum font-semibold">{s.worker?.at ? ago(s.worker.at) : "none"}</p></div>
                <div className="px-4 py-3"><p className="text-xs text-muted-foreground">Worker status</p><p className={cn("font-semibold", s.worker?.status === "up" ? "text-success" : "text-destructive")}>{s.worker?.status ?? "down"}</p></div>
              </div>
            </div>
          )}
        </Panel>

        <Panel title="API process" className="lg:col-span-1">
          {!s ? <Skeleton className="m-4 h-28" /> : (
            <dl className="tnum divide-y text-sm">
              {[
                ["HTTP requests", num(s.api_process.requests)],
                ["Avg request latency", s.api_process.avg_latency_ms == null ? "—" : `${s.api_process.avg_latency_ms} ms`],
                ["Location pings ingested", num(s.api_process.location_pings)],
                ["Open SSE connections", num(s.api_process.sse_connections)],
                ["Rate-limited requests", num(s.api_process.rate_limited)],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between px-4 py-2"><dt className="text-muted-foreground">{k}</dt><dd className="font-medium">{v}</dd></div>
              ))}
              <p className="px-4 py-2 text-[11px] text-muted-foreground">{s.api_process.note} Full series at <a className="underline" href={`${API_URL}/metrics`} target="_blank" rel="noreferrer">/metrics</a>.</p>
            </dl>
          )}
        </Panel>

        <Panel title="Payment webhook rejections (24h)" className="lg:col-span-1">
          {!s ? <Skeleton className="m-4 h-28" /> : s.payment_rejections_24h.length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted-foreground">No rejected webhooks.</p> : (
            <ul className="divide-y text-sm">
              {s.payment_rejections_24h.map((r: any) => (
                <li key={r.reason} className="flex items-center justify-between px-4 py-2"><span className="font-mono text-xs">{r.reason}</span><span className="tnum">{r.n} <span className="text-xs text-muted-foreground">· {ago(r.last_at)}</span></span></li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel
          title="Correctness invariants"
          className="lg:col-span-1"
          action={<Button variant="ghost" size="icon-sm" onClick={() => inv.refetch()} aria-label="Re-run invariant queries"><RefreshCw className={cn("size-3.5", inv.isFetching && "animate-spin")} /></Button>}
        >
          {!inv.data ? <Skeleton className="m-4 h-28" /> : (
            <ul className="divide-y text-sm">
              {inv.data.results.map((r: any) => (
                <li key={r.name} className="flex items-center gap-2 px-4 py-2">
                  {r.violations === 0 ? <CheckCircle2 className="size-4 shrink-0 text-success" /> : <CircleX className="size-4 shrink-0 text-destructive" />}
                  <span className="flex-1 text-[13px]">{r.name.replace(/_/g, " ")}</span>
                  <span className={cn("tnum font-mono text-xs", r.violations ? "text-destructive" : "text-muted-foreground")}>{r.violations}</span>
                </li>
              ))}
              <li className="px-4 py-2 text-[11px] text-muted-foreground">SQL checks run live against PostgreSQL. Every count must be zero.</li>
            </ul>
          )}
        </Panel>
      </div>
    </AppShell>
  );
}
