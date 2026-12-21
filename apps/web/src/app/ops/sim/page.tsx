"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleX, Download, Loader2, Map as MapIcon, Pause, Play, RotateCcw, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { toast } from "sonner";
import { AppShell } from "@/components/shell/app-shell";
import { LiveDot } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { API_URL, api, type ApiError } from "@/lib/api";
import { ago, num } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { cn } from "@/lib/utils";

type Preset = { id: string; label: string; description: string; [k: string]: any };
type Field = { key: string; label: string; min: number; max: number; step?: number; unit?: string; pct?: boolean };
const FIELDS: Field[] = [
  { key: "riders", label: "Riders", min: 1, max: 500 },
  { key: "orders", label: "Orders", min: 1, max: 2000 },
  { key: "restaurants", label: "Restaurants", min: 1, max: 100 },
  { key: "customers", label: "Customers", min: 1, max: 1000 },
  { key: "riderCapacity", label: "Rider capacity", min: 1, max: 5 },
  { key: "durationSec", label: "Arrival window", min: 5, max: 900, unit: "s" },
  { key: "riderSpeedMps", label: "Rider speed (sim)", min: 1, max: 200, unit: "m/s" },
  { key: "acceptProbability", label: "Offer acceptance", min: 0, max: 1, step: 0.05, pct: true },
  { key: "paymentSuccessProbability", label: "Payment success", min: 0, max: 1, step: 0.05, pct: true },
  { key: "riderOfflineProbability", label: "Rider goes offline", min: 0, max: 1, step: 0.05, pct: true },
  { key: "radiusM", label: "Spread radius", min: 200, max: 15000, step: 100, unit: "m" },
  { key: "seed", label: "Seed", min: 0, max: 1_000_000 },
];

export default function SimLab() {
  const token = useRoleSession("ADMIN").session!.token;
  const presets = useQuery({ queryKey: ["sim-presets"], queryFn: () => api<{ defaults: any; presets: Preset[] }>("/api/sim/presets", { token }) });
  const runs = useQuery({ queryKey: ["sim-runs"], queryFn: () => api("/api/sim/runs", { token }), refetchInterval: 5000 });
  const [presetId, setPresetId] = useState("quick");
  const [values, setValues] = useState<Record<string, number>>({});
  const [prep, setPrep] = useState<[number, number]>([3, 8]);
  const [center, setCenter] = useState({ lat: 12.9716, lng: 77.5946 });
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<any>(null);
  const [series, setSeries] = useState<Array<{ t: number; created: number; assigned: number; delivered: number; waiting: number }>>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  const preset = presets.data?.presets.find((p) => p.id === presetId);
  // When the page attaches to an existing run, show that run's scenario and parameters, not the default preset.
  const attached = useRef<string | null>(null);
  useEffect(() => {
    if (run?.id && run.preset && attached.current !== run.id) {
      attached.current = run.id;
      setPresetId(run.preset);
    }
  }, [run?.id, run?.preset]);
  useEffect(() => {
    if (!presets.data || !preset) return;
    const d = { ...presets.data.defaults, ...preset, ...(run?.preset === presetId ? run?.overrides ?? {} : {}) };
    setValues(Object.fromEntries(FIELDS.map((f) => [f.key, d[f.key]])));
    setPrep(d.prepSeconds ?? [3, 8]);
    setCenter(d.center ?? { lat: 12.9716, lng: 77.5946 });
  }, [presetId, presets.data, run?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Attach to an active run on load.
  useEffect(() => {
    if (!runId && runs.data?.active) setRunId(runs.data.active);
  }, [runs.data, runId]);

  const streamStatus = useEventStream(runId ? `/api/sim/runs/${runId}/stream` : null, token, (m) => {
    if (m.event === "run") setRun(m.data);
    if (m.event === "metrics") {
      setRun((r: any) => ({ ...(r ?? {}), metrics: m.data, status: m.data.phase === "completed" ? "completed" : r?.status === "paused" ? "paused" : "running" }));
      setSeries((s) => {
        const pt = { t: m.data.elapsed_s, created: m.data.orders_created, assigned: m.data.orders_assigned, delivered: m.data.orders_delivered, waiting: m.data.waiting_for_capacity };
        // Joined mid-run: prepend the runner's sampled history so the chart covers the whole run.
        const first = s[0]?.t ?? Infinity;
        const older = ((m.data.history ?? []) as typeof s).filter((h) => h.t < first);
        return [...older, ...s, pt].slice(-600);
      });
    }
    if (m.event === "done") {
      setRun((r: any) => ({ ...(r ?? {}), status: m.data.status ?? "completed", metrics: m.data.metrics ?? r?.metrics }));
      void runs.refetch();
    }
  }, { endOn: ["done"] });

  const status: string = run?.status ?? "idle";
  const active = status === "running" || status === "paused" || status === "queued";
  const mtr = run?.metrics;

  async function start() {
    setBusy("start");
    try {
      const overrides: Record<string, unknown> = { ...values, prepSeconds: prep, center };
      const r = await api("/api/sim/runs", { token, body: { preset: presetId, overrides } });
      setSeries([]);
      setRun(r);
      setRunId(r.id);
      toast.success(`Simulation ${r.id} queued`);
    } catch (e) {
      const err = e as ApiError;
      toast.error(err.message);
      if (err.code === "SIMULATION_RUNNING" && (err.details as any)?.run_id) setRunId((err.details as any).run_id);
    } finally {
      setBusy(null);
    }
  }
  async function control(action: "pause" | "resume" | "stop") {
    if (!runId) return;
    setBusy(action);
    try {
      await api(`/api/sim/runs/${runId}/control`, { token, body: { action } });
      if (action !== "stop") setRun((r: any) => ({ ...r, status: action === "pause" ? "paused" : "running" }));
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }
  async function reset() {
    setBusy("reset");
    try {
      const r = await api("/api/sim/reset", { token, body: {} });
      toast.success(`Removed ${r.deleted_orders} simulation orders and ${r.deleted_actors} simulation actors`);
      setResetOpen(false);
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }
  async function download() {
    if (!runId) return;
    const res = await fetch(`${API_URL}/api/sim/runs/${runId}/report`, { headers: { authorization: `Bearer ${token}` } });
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tomato-sim-${runId}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const capacitySlots = (values.riders ?? 0) * (values.riderCapacity ?? 0);
  const checks = useMemo(() => {
    if (!mtr) return [];
    return [
      { label: "Double assignments", value: `${mtr.double_assignments}`, ok: mtr.double_assignments === 0 },
      { label: "Capacity violations", value: `${mtr.capacity_violations} (max held ${mtr.max_rider_concurrent})`, ok: mtr.capacity_violations === 0 },
      { label: "Extra wins from duplicate accepts", value: `${mtr.duplicate_accept_extra_success} / ${mtr.duplicate_accept_probes} probes`, ok: mtr.duplicate_accept_extra_success === 0 },
      { label: "Late accepts rejected", value: `${mtr.late_accept_rejected} / ${mtr.late_accept_probes}`, ok: mtr.late_accept_rejected === mtr.late_accept_probes },
      { label: "Bad webhooks rejected", value: `${mtr.webhook_probes_rejected ?? 0} / ${mtr.webhook_probes ?? 0}`, ok: (mtr.webhook_probes_rejected ?? 0) === (mtr.webhook_probes ?? 0) },
      { label: "Idempotent retries matched", value: `${mtr.idempotent_replays_ok}`, ok: true },
      ...(mtr.invariants ? [{ label: "Server invariant queries", value: mtr.invariants.ok ? "all zero" : mtr.invariants.results.filter((r: any) => r.violations).map((r: any) => r.name).join(", "), ok: mtr.invariants.ok }] : []),
    ];
  }, [mtr]);

  return (
    <AppShell
      title="Simulation lab"
      subtitle="Runs through the public API and the real dispatch worker"
      status={runId ? <LiveDot status={streamStatus} /> : undefined}
      actions={
        <Link href="/ops" className="hidden h-8 items-center gap-1.5 rounded-lg border bg-card px-2.5 text-sm font-medium hover:bg-muted sm:inline-flex"><MapIcon className="size-3.5" /> Watch on map</Link>
      }
    >
      <div className="mx-auto grid max-w-[1400px] gap-4 p-4 sm:p-6 xl:grid-cols-[380px_1fr]">
        <aside className="space-y-4">
          <section className="rounded-xl border bg-card" aria-labelledby="presets-h">
            <h2 id="presets-h" className="border-b px-4 py-3 text-sm font-semibold">Scenario</h2>
            <div className="grid gap-px bg-border sm:grid-cols-2 xl:grid-cols-1" role="radiogroup" aria-label="Simulation presets">
              {presets.data?.presets.map((p) => (
                <button key={p.id} role="radio" aria-checked={presetId === p.id} onClick={() => setPresetId(p.id)} disabled={active} className={cn("bg-card px-4 py-2.5 text-left hover:bg-muted/50 disabled:opacity-60", presetId === p.id && "bg-brand-soft/60 hover:bg-brand-soft/60")}>
                  <p className={cn("text-sm font-medium", presetId === p.id && "text-brand")}>{p.label}</p>
                  <p className="text-xs text-muted-foreground">{p.description}</p>
                </button>
              ))}
            </div>
          </section>

          <section className="rounded-xl border bg-card" aria-labelledby="params-h">
            <h2 id="params-h" className="border-b px-4 py-3 text-sm font-semibold">Parameters</h2>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 p-4">
              {FIELDS.map((f) => (
                <label key={f.key} className="block text-xs">
                  <span className="text-muted-foreground">{f.label}{f.unit && ` (${f.unit})`}{f.pct && " %"}</span>
                  <input
                    type="number"
                    min={f.pct ? 0 : f.min}
                    max={f.pct ? 100 : f.max}
                    step={f.pct ? 5 : f.step ?? 1}
                    disabled={active}
                    value={values[f.key] == null ? "" : f.pct ? Math.round(values[f.key]! * 100) : values[f.key]}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: f.pct ? Number(e.target.value) / 100 : Number(e.target.value) }))}
                    className="tnum mt-0.5 h-8 w-full rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40 disabled:opacity-60"
                  />
                </label>
              ))}
              <label className="block text-xs">
                <span className="text-muted-foreground">Prep time min–max (s)</span>
                <div className="mt-0.5 flex gap-1">
                  {[0, 1].map((i) => (
                    <input key={i} type="number" min={0} max={600} disabled={active} value={prep[i]} onChange={(e) => setPrep((p) => (i === 0 ? [Number(e.target.value), p[1]] : [p[0], Number(e.target.value)]))} aria-label={i === 0 ? "Minimum prep seconds" : "Maximum prep seconds"} className="tnum h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60" />
                  ))}
                </div>
              </label>
              <label className="block text-xs">
                <span className="text-muted-foreground">Centre lat, lng</span>
                <div className="mt-0.5 flex gap-1">
                  <input type="number" step={0.001} disabled={active} value={center.lat} onChange={(e) => setCenter((c) => ({ ...c, lat: Number(e.target.value) }))} aria-label="Centre latitude" className="tnum h-8 w-full rounded-md border bg-background px-1.5 text-sm disabled:opacity-60" />
                  <input type="number" step={0.001} disabled={active} value={center.lng} onChange={(e) => setCenter((c) => ({ ...c, lng: Number(e.target.value) }))} aria-label="Centre longitude" className="tnum h-8 w-full rounded-md border bg-background px-1.5 text-sm disabled:opacity-60" />
                </div>
              </label>
            </div>
            <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
              Arrival rate ≈ <span className="tnum font-medium text-foreground">{values.durationSec ? ((values.orders ?? 0) / values.durationSec).toFixed(2) : "—"}</span> orders/s · <span className="tnum font-medium text-foreground">{num(capacitySlots)}</span> concurrent rider slots.
              {(values.orders ?? 0) > capacitySlots && " Orders beyond that wait READY until capacity frees — expected, not a failure."}
            </p>
          </section>

          <div className="flex flex-wrap gap-2">
            {!active ? (
              <Button size="lg" className="flex-1" onClick={start} disabled={busy === "start" || !preset}>
                {busy === "start" ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />} Start
              </Button>
            ) : (
              <>
                {status === "paused" ? (
                  <Button size="lg" className="flex-1" onClick={() => control("resume")} disabled={!!busy}><Play className="size-4" /> Resume</Button>
                ) : (
                  <Button size="lg" variant="outline" className="flex-1" onClick={() => control("pause")} disabled={!!busy || status === "queued"}><Pause className="size-4" /> Pause</Button>
                )}
                <Button size="lg" variant="destructive" onClick={() => control("stop")} disabled={!!busy}><Square className="size-4" /> Stop</Button>
              </>
            )}
            <Button size="lg" variant="outline" onClick={() => setResetOpen(true)} disabled={active}><RotateCcw className="size-4" /> Reset sim data</Button>
          </div>
        </aside>

        <div className="min-w-0 space-y-4">
          <section className="rounded-xl border bg-card">
            <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
              <h2 className="text-sm font-semibold">{runId ? <>Run <span className="font-mono">{runId}</span></> : "No run yet"}</h2>
              {runId && <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", status === "running" ? "bg-success-soft text-success" : status === "paused" ? "bg-warning-soft text-warning" : status === "failed" ? "bg-brand-soft text-destructive" : "bg-muted text-muted-foreground")}>{mtr?.phase && status === "running" ? mtr.phase : status}</span>}
              {mtr && <span className="tnum text-xs text-muted-foreground">{mtr.elapsed_s}s elapsed · {mtr.throughput_rps} req/s measured</span>}
              <div className="ml-auto">
                {runId && !active && <Button size="sm" variant="outline" onClick={download}><Download className="size-3.5" /> Report (JSON)</Button>}
              </div>
            </div>
            {!mtr ? (
              <p className="px-4 py-10 text-center text-sm text-muted-foreground">{runId ? "Waiting for the runner to start…" : "Pick a scenario and press Start. The runner creates real actors via /api/eval/actors, places orders with Idempotency-Keys, signs payment webhooks, and drives riders through the public API."}</p>
            ) : (
              <>
                <div className="grid grid-cols-2 divide-x divide-y border-b sm:grid-cols-4 lg:grid-cols-8 lg:divide-y-0">
                  {[
                    ["Created", mtr.orders_created],
                    ["Paid", mtr.payments_verified],
                    ["Ready", mtr.orders_ready],
                    ["Assigned", mtr.orders_assigned],
                    ["Picked up", mtr.orders_picked_up],
                    ["Delivered", mtr.orders_delivered],
                    ["Waiting capacity", mtr.waiting_for_capacity],
                    ["Batched", mtr.batched_assignments],
                  ].map(([k, v]) => (
                    <div key={k as string} className="px-4 py-3">
                      <p className="text-xs text-muted-foreground">{k}</p>
                      <p className="tnum text-xl font-semibold">{num(v as number)}</p>
                    </div>
                  ))}
                </div>
                <div className="h-56 px-2 py-3">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={series.length ? series : (run?.metrics?.history ?? [])} margin={{ left: 0, right: 16, top: 4 }}>
                      <CartesianGrid stroke="var(--border)" vertical={false} />
                      <XAxis dataKey="t" unit="s" tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} minTickGap={30} />
                      <YAxis tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} width={40} />
                      <Tooltip contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }} />
                      <Legend iconType="plainline" wrapperStyle={{ fontSize: 12 }} />
                      <Line type="monotone" dataKey="created" name="Created" stroke="var(--chart-5)" dot={false} strokeWidth={1.5} isAnimationActive={false} />
                      <Line type="monotone" dataKey="assigned" name="Assigned" stroke="var(--chart-4)" dot={false} strokeWidth={2} isAnimationActive={false} />
                      <Line type="monotone" dataKey="delivered" name="Delivered" stroke="var(--chart-2)" dot={false} strokeWidth={2} isAnimationActive={false} />
                      <Line type="monotone" dataKey="waiting" name="Waiting for capacity" stroke="var(--chart-3)" dot={false} strokeWidth={1.5} strokeDasharray="4 3" isAnimationActive={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </>
            )}
          </section>

          {mtr && (
            <div className="grid gap-4 lg:grid-cols-2">
              <section className="rounded-xl border bg-card">
                <h2 className="border-b px-4 py-3 text-sm font-semibold">Correctness</h2>
                <ul className="divide-y">
                  {checks.map((c) => (
                    <li key={c.label} className="flex items-center gap-2.5 px-4 py-2 text-sm">
                      {c.ok ? <CheckCircle2 className="size-4 shrink-0 text-success" /> : <CircleX className="size-4 shrink-0 text-destructive" />}
                      <span className="flex-1">{c.label}</span>
                      <span className={cn("tnum font-mono text-xs", c.ok ? "text-muted-foreground" : "text-destructive")}>{c.value}</span>
                    </li>
                  ))}
                  {!mtr.invariants && <li className="px-4 py-2 text-xs text-muted-foreground">Server-side invariant queries run when the simulation completes.</li>}
                </ul>
              </section>
              <section className="rounded-xl border bg-card">
                <h2 className="border-b px-4 py-3 text-sm font-semibold">Dispatch & latency</h2>
                <dl className="tnum grid grid-cols-2 gap-px bg-border text-sm">
                  {[
                    ["Offers seen", mtr.offers_seen],
                    ["Accepted / ignored / rejected", `${mtr.offers_accepted} / ${mtr.offers_ignored} / ${mtr.offers_rejected}`],
                    ["READY → first offer p50 / p95 / p99", `${mtr.ready_to_offer_s.p50 ?? "—"} / ${mtr.ready_to_offer_s.p95 ?? "—"} / ${mtr.ready_to_offer_s.p99 ?? "—"} s`],
                    ["READY → assigned p50 / p95 / p99", `${mtr.ready_to_assign_s.p50 ?? "—"} / ${mtr.ready_to_assign_s.p95 ?? "—"} / ${mtr.ready_to_assign_s.p99 ?? "—"} s`],
                    ["API p50 / p95 / p99", `${mtr.latency.api_p50_ms ?? "—"} / ${mtr.latency.api_p95_ms ?? "—"} / ${mtr.latency.api_p99_ms ?? "—"} ms`],
                    ["Location ping p95", `${mtr.latency.location_p95_ms ?? "—"} ms`],
                    ["Location pings (errors)", `${num(mtr.location_pings)} (${mtr.location_ping_errors})`],
                    ["Rider utilization", `${mtr.rider_utilization_pct}%`],
                    ["HTTP requests / 5xx + network errors", `${num(mtr.http_requests)} / ${mtr.failed_requests}`],
                    ["Rate limited (429)", mtr.rate_limited],
                  ].map(([k, v]) => (
                    <div key={k as string} className="bg-card px-4 py-2">
                      <dt className="text-xs text-muted-foreground">{k}</dt>
                      <dd className="font-medium">{v as string}</dd>
                    </div>
                  ))}
                </dl>
                {mtr.errors?.length > 0 && (
                  <details className="border-t px-4 py-2 text-xs">
                    <summary className="cursor-pointer text-muted-foreground">{mtr.errors.length} recorded errors</summary>
                    <ul className="mt-1 space-y-0.5 font-mono">{mtr.errors.map((e: string, i: number) => <li key={i}>{e}</li>)}</ul>
                  </details>
                )}
              </section>
            </div>
          )}

          <section className="rounded-xl border bg-card">
            <h2 className="border-b px-4 py-3 text-sm font-semibold">Recent runs</h2>
            {(runs.data?.runs ?? []).length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted-foreground">No runs yet.</p> : (
              <ul className="divide-y text-sm">
                {runs.data.runs.map((r: any) => (
                  <li key={r.id}>
                    <button onClick={() => { setRunId(r.id); setRun(r); setSeries([]); }} className={cn("flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-muted/40", runId === r.id && "bg-muted/60")}>
                      <span className="font-mono text-xs">{r.id}</span>
                      <span className="flex-1 truncate">{presets.data?.presets.find((p) => p.id === r.preset)?.label ?? r.preset}</span>
                      <span className="tnum text-xs text-muted-foreground">{r.metrics ? `${r.metrics.orders_delivered}/${r.metrics.orders_created} delivered` : ""}</span>
                      <span className="text-xs text-muted-foreground">{r.status} · {ago(r.created_at)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <Dialog open={resetOpen} onOpenChange={setResetOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reset simulation data?</DialogTitle>
            <DialogDescription>Deletes only orders and actors created by simulation runs (users tagged sim:*). Demo accounts, evaluator actors and your own orders are kept. Riders referenced by kept orders are set offline instead of deleted.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant="destructive" onClick={reset} disabled={busy === "reset"}>{busy === "reset" && <Loader2 className="size-4 animate-spin" />} Delete simulation data</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
