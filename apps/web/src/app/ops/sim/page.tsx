"use client";

import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Heading } from "@astryxdesign/core/Heading";
import { List, ListItem } from "@astryxdesign/core/List";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Check } from "@/components/common/check";
import { Leaf } from "@/components/common/leaf";
import { Line } from "@/components/common/line";
import { AnimatedNumber } from "@/components/common/metric";
import { LiveStatus } from "@/components/common/status";
import { Stamp, Ticket, TicketPart } from "@/components/common/ticket";
import { BENGALURU } from "@/components/map/map-canvas";
import { OpsShell } from "@/components/shell/ops-shell";
import { API_URL, api, type ApiError } from "@/lib/api";
import { ago, num, sentence } from "@/lib/format";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";

type Preset = { id: string; label: string; description: string; [k: string]: any };
type Field = { key: string; label: string; min: number; max: number; step?: number; unit?: string; pct?: boolean };
type Point = { t: number; created: number; assigned: number; delivered: number; waiting: number };

const FIELDS: Field[] = [
  { key: "riders", label: "Riders", min: 1, max: 500 },
  { key: "orders", label: "Orders", min: 1, max: 2000 },
  { key: "restaurants", label: "Restaurants", min: 1, max: 100 },
  { key: "customers", label: "Customers", min: 1, max: 1000 },
  { key: "riderCapacity", label: "Orders per rider", min: 1, max: 5 },
  { key: "durationSec", label: "Orders arrive over", min: 5, max: 900, unit: "s" },
  { key: "riderSpeedMps", label: "Rider speed", min: 1, max: 200, unit: "m/s" },
  { key: "acceptProbability", label: "Offers accepted", min: 0, max: 1, pct: true },
  { key: "paymentSuccessProbability", label: "Payments succeed", min: 0, max: 1, pct: true },
  { key: "riderOfflineProbability", label: "Riders go offline", min: 0, max: 1, pct: true },
  { key: "radiusM", label: "Area radius", min: 200, max: 15000, step: 100, unit: "m" },
  { key: "seed", label: "Random seed", min: 0, max: 1_000_000 },
];
/** Bottom to top. Together the bands are every order created so far. */
const BANDS = [
  { key: "done", name: "Delivered", color: "var(--tl-chart-done)", of: (p: Point) => p.delivered },
  { key: "riding", name: "With a rider", color: "var(--tl-chart-riding)", of: (p: Point) => Math.max(0, p.assigned - p.delivered) },
  { key: "open", name: "No rider yet", color: "var(--tl-chart-waiting)", of: (p: Point) => Math.max(0, p.created - p.assigned) },
] as const;
const tick = { fontSize: 12, fill: "var(--color-text-secondary)" };
const percentiles = (x: any, unit: string) => `${x.p50 ?? "–"} / ${x.p95 ?? "–"} / ${x.p99 ?? "–"} ${unit}`;

/** A check that needs probes says nothing until the scenario has sent some. */
const probe = (n: number, of: number, ok: boolean): [string, boolean | null] => (of ? [`${n} of ${of}`, ok] : ["Not tested", null]);

export default function SimLab() {
  const token = useRoleSession("ADMIN").session!.token;
  const notify = useNotify();
  const presets = useQuery({ queryKey: ["sim-presets"], queryFn: () => api<{ defaults: any; presets: Preset[] }>("/api/sim/presets", { token }) });
  const runs = useQuery({ queryKey: ["sim-runs"], queryFn: () => api("/api/sim/runs", { token }), refetchInterval: 5000 });
  const [presetId, setPresetId] = useState("quick");
  const [values, setValues] = useState<Record<string, number>>({});
  const [prep, setPrep] = useState<[number, number]>([3, 8]);
  const [center, setCenter] = useState(BENGALURU);
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<any>(null);
  const [series, setSeries] = useState<Point[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  const preset = presets.data?.presets.find((p) => p.id === presetId);
  // When the page attaches to an existing run, show that run's scenario and settings, not the default preset.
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
    setCenter(d.center ?? BENGALURU);
  }, [presetId, presets.data, run?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Attach to the active run on load, or show the results of the last one.
  useEffect(() => {
    if (runId || !runs.data) return;
    const last = runs.data.runs?.[0];
    if (runs.data.active) setRunId(runs.data.active);
    else if (last) { setRunId(last.id); setRun(last); }
  }, [runs.data, runId]);

  const streamStatus = useEventStream(runId ? `/api/sim/runs/${runId}/stream` : null, token, (m) => {
    if (m.event === "run") setRun(m.data);
    if (m.event === "metrics") {
      setRun((r: any) => ({ ...(r ?? {}), metrics: m.data, status: m.data.phase === "completed" ? "completed" : r?.status === "paused" || r?.status === "stopping" ? r.status : "running" }));
      setSeries((s) => {
        const pt = { t: m.data.elapsed_s, created: m.data.orders_created, assigned: m.data.orders_assigned, delivered: m.data.orders_delivered, waiting: m.data.waiting_for_capacity };
        // Joined mid-run: prepend the runner's sampled history so the chart covers the whole run.
        const first = s[0]?.t ?? Infinity;
        const older = ((m.data.history ?? []) as Point[]).filter((h) => h.t < first);
        return [...older, ...s, pt].slice(-600);
      });
    }
    if (m.event === "done") {
      setRun((r: any) => ({ ...(r ?? {}), status: m.data.status ?? "completed", metrics: m.data.metrics ?? r?.metrics }));
      void runs.refetch();
    }
  }, { endOn: ["done"] });

  const status: string = run?.status ?? "idle";
  const stopping = busy === "stop" || status === "stopping";
  const active = status === "running" || status === "paused" || status === "queued" || status === "stopping";
  const m = run?.metrics;

  async function act(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      notify.error(e);
      const other = (e as ApiError).code === "SIMULATION_RUNNING" && ((e as ApiError).details as any)?.run_id;
      if (other) setRunId(other);
    } finally {
      setBusy(null);
    }
  }
  const start = () => act("start", async () => {
    const r = await api("/api/sim/runs", { token, body: { preset: presetId, overrides: { ...values, prepSeconds: prep, center } } });
    setSeries([]);
    setRun(r);
    setRunId(r.id);
  });
  const control = (action: "pause" | "resume" | "stop") => act(action, async () => {
    await api(`/api/sim/runs/${runId}/control`, { token, body: { action } });
    const next = { pause: "paused", resume: "running", stop: "stopping" }[action];
    // The end of the run can arrive before the answer to the click.
    setRun((r: any) => (r?.id !== runId || ["stopped", "completed", "failed"].includes(r.status) ? r : { ...r, status: next }));
  });
  const reset = () => act("reset", async () => {
    const r = await api("/api/sim/reset", { token, body: {} });
    setResetOpen(false);
    notify.info(`Deleted ${r.deleted_orders} orders and ${r.deleted_actors} accounts`);
  });
  const download = () => act("download", async () => {
    const report = await api(`/api/sim/runs/${runId}/report`, { token });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    a.download = `tomato-sim-${runId}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  const slots = (values.riders ?? 0) * (values.riderCapacity ?? 0);
  const checks = useMemo<Array<[string, string, boolean | null]>>(() => (!m ? [] : [
    ["Orders given to two riders", `${m.double_assignments}`, m.double_assignments === 0],
    ["Riders over their limit", `${m.capacity_violations}, most carried ${m.max_rider_concurrent}`, m.capacity_violations === 0],
    ["Repeated accepts that got a second order", ...probe(m.duplicate_accept_extra_success, m.duplicate_accept_probes, m.duplicate_accept_extra_success === 0)],
    ["Late accepts refused", ...probe(m.late_accept_rejected, m.late_accept_probes, m.late_accept_rejected === m.late_accept_probes)],
    ["Bad payment webhooks refused", ...probe(m.webhook_probes_rejected ?? 0, m.webhook_probes ?? 0, m.webhook_probes_rejected === m.webhook_probes)],
    ...(m.invariants ? [["Database checks", m.invariants.ok ? "All zero" : m.invariants.results.filter((r: any) => r.violations).map((r: any) => sentence(r.name)).join(", "), m.invariants.ok] as [string, string, boolean]] : []),
  ]), [m]);

  const field = (f: Field) => (
    <NumberInput
      key={f.key}
      size="sm"
      label={f.label}
      units={f.pct ? "%" : f.unit}
      min={f.pct ? 0 : f.min}
      max={f.pct ? 100 : f.max}
      step={f.pct ? 5 : f.step ?? 1}
      isDisabled={active}
      value={values[f.key] == null ? null : f.pct ? Math.round(values[f.key]! * 100) : values[f.key]!}
      onChange={(v) => v != null && setValues((cur) => ({ ...cur, [f.key]: f.pct ? v / 100 : v }))}
    />
  );

  const label = (id: string) => presets.data?.presets.find((p) => p.id === id)?.label;
  const chart = (series.length ? series : (m?.history ?? []) as Point[]).map((p) => ({ t: p.t, ...Object.fromEntries(BANDS.map((b) => [b.key, b.of(p)])) }));
  const isClear = !!m?.invariants?.ok && checks.every(([, , ok]) => ok !== false);

  return (
    <OpsShell
      title="Simulation lab"
      status={runId && active ? <LiveStatus status={streamStatus} /> : undefined}
      actions={<Button size="sm" label="Watch on the map" href="/ops" />}
    >
      <div className="mx-auto grid max-w-[1400px] gap-8 lg:grid-cols-[340px_minmax(0,1fr)]">
        <Ticket className="h-fit lg:sticky lg:top-0">
          <TicketPart>
            <RadioList label="Scenario" value={presetId} onChange={setPresetId} isDisabled={active}>
              {(presets.data?.presets ?? []).map((p) => <RadioListItem key={p.id} value={p.id} label={p.label} description={p.id === presetId ? p.description : undefined} />)}
            </RadioList>
          </TicketPart>
          <TicketPart torn>
            <VStack gap={3}>
              <dl className="grid grid-cols-3 gap-3">
                <Figure value={values.orders} label="orders" />
                <Figure value={values.riders} label="riders" />
                <Figure value={values.durationSec} label="seconds" />
              </dl>
              <Text type="supporting" hasTabularNumbers>
                {values.durationSec ? `${((values.orders ?? 0) / values.durationSec).toFixed(1)} orders a second. ` : ""}
                Riders can carry {num(slots)} orders at once.{(values.orders ?? 0) > slots && " Other orders wait until a rider is free. That is expected."}
              </Text>
              <Collapsible trigger="Settings" defaultIsOpen={false}>
                <Grid columns={2} gap={3} className="py-3">
                  {FIELDS.map(field)}
                  {([0, 1] as const).map((i) => (
                    <NumberInput key={i} size="sm" label={i === 0 ? "Shortest prep" : "Longest prep"} units="s" min={0} max={600} isDisabled={active} value={prep[i]} onChange={(v) => v != null && setPrep((cur) => (i === 0 ? [v, cur[1]] : [cur[0], v]))} />
                  ))}
                  {(["lat", "lng"] as const).map((k) => (
                    <NumberInput key={k} size="sm" label={k === "lat" ? "Center latitude" : "Center longitude"} step={0.001} isDisabled={active} value={center[k]} onChange={(v) => v != null && setCenter((cur) => ({ ...cur, [k]: v }))} />
                  ))}
                </Grid>
              </Collapsible>
              <HStack gap={2}>
                {!active ? (
                  <StackItem size="fill"><Button variant="primary" size="lg" width="100%" elevation="med" label="Start simulation" isLoading={busy === "start"} isDisabled={!preset} onClick={start} /></StackItem>
                ) : (
                  <>
                    <StackItem size="fill">
                      {status === "paused"
                        ? <Button variant="primary" size="lg" width="100%" label="Resume" isDisabled={!!busy || stopping} onClick={() => control("resume")} />
                        : <Button size="lg" width="100%" label="Pause" isDisabled={!!busy || stopping || status === "queued"} onClick={() => control("pause")} />}
                    </StackItem>
                    <Button variant="destructive" size="lg" label={stopping ? "Stopping" : "Stop"} isDisabled={!!busy || stopping} onClick={() => control("stop")} />
                  </>
                )}
              </HStack>
              <Button variant="ghost" size="sm" label="Delete simulation data" isDisabled={active} onClick={() => setResetOpen(true)} />
            </VStack>
          </TicketPart>
        </Ticket>

        <VStack gap={8} className={`min-w-0 ${active ? "max-lg:order-first" : ""}`}>
          {!m ? (
            <EmptyState title={runId ? "Waiting for the run to start" : "Start a scenario"} description={runId ? undefined : "It creates riders, restaurants and customers, then places, pays for and delivers orders through the public API."} />
          ) : (
            <>
              <Leaf className="overflow-hidden rounded-lg shadow-med">
                <div className="grid gap-x-10 gap-y-6 p-6 xl:grid-cols-[auto_minmax(0,1fr)]">
                  <VStack gap={3}>
                    <HStack gap={3} vAlign="center" wrap="wrap">
                      <Heading level={2}>{label(run?.preset) ?? "Run"}</Heading>
                      <Badge label={sentence(m.phase && status === "running" ? m.phase : status)} variant={status === "running" || status === "completed" ? "success" : status === "failed" ? "error" : status === "paused" ? "warning" : "neutral"} />
                    </HStack>
                    <p className="flex items-end gap-3">
                      <span className="figure text-8xl"><AnimatedNumber value={m.orders_delivered} /></span>
                      <span className="pb-1.5 text-lg font-semibold leading-tight">of {num(m.orders_created)}<br />delivered</span>
                    </p>
                    <Text type="supporting" hasTabularNumbers>{m.elapsed_s} s, {m.throughput_rps} requests a second</Text>
                    {!active && <HStack><Button size="sm" label="Download report" isLoading={busy === "download"} onClick={download} /></HStack>}
                  </VStack>
                  <dl className="grid content-center gap-2.5">
                    {([
                      ["Created", m.orders_created], ["Paid", m.payments_verified], ["Food ready", m.orders_ready], ["Assigned", m.orders_assigned], ["Picked up", m.orders_picked_up], ["Delivered", m.orders_delivered],
                    ] as const).map(([name, n]) => (
                      <div key={name} className="grid grid-cols-[84px_minmax(0,1fr)_48px] items-center gap-3">
                        <dt className="text-sm">{name}</dt>
                        <div aria-hidden className="h-3.5 bg-white/10"><motion.div className="h-full origin-left rounded-r-sm bg-(--tl-available)" initial={false} animate={{ scaleX: m.orders_created ? n / m.orders_created : 0 }} transition={{ type: "spring", stiffness: 120, damping: 24 }} /></div>
                        <dd className="figure text-right text-xl"><AnimatedNumber value={n} /></dd>
                      </div>
                    ))}
                  </dl>
                </div>
                <dl className="flex flex-wrap gap-x-6 gap-y-1 bg-black/20 px-6 py-2.5 text-sm tabular-nums">
                  <div><dt className="inline">Waiting for a free rider </dt><dd className="inline font-bold">{num(m.waiting_for_capacity)}</dd></div>
                  <div><dt className="inline">Shared trips </dt><dd className="inline font-bold">{num(m.batched_assignments)}</dd></div>
                  <div><dt className="inline">Rider slots in use </dt><dd className="inline font-bold">{m.rider_utilization_pct}%</dd></div>
                </dl>
              </Leaf>

              {chart.length > 1 && (
                <VStack gap={3} as="section" aria-label="Orders over time">
                  <HStack hAlign="between" vAlign="center" gap={4} wrap="wrap">
                    <Heading level={2}>Orders over time</Heading>
                    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                      {BANDS.map((b) => <li key={b.key} className="flex items-center gap-2"><i aria-hidden className="size-3 rounded-sm" style={{ background: b.color }} />{b.name}</li>)}
                    </ul>
                  </HStack>
                  <div className="h-64" role="img" aria-label={`Orders over time. At the end: ${BANDS.map((b) => `${b.name} ${(chart.at(-1) as any)[b.key]}`).join(", ")}.`}>
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart data={chart} margin={{ left: 0, right: 8, top: 8 }}>
                        <CartesianGrid stroke="var(--color-border)" vertical={false} />
                        <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} tickFormatter={(t) => `${Math.round(t)} s`} tick={tick} axisLine={false} tickLine={false} minTickGap={40} />
                        <YAxis tick={tick} axisLine={false} tickLine={false} width={40} allowDecimals={false} />
                        <Tooltip content={<BandTip />} cursor={{ stroke: "var(--color-text-secondary)" }} />
                        {BANDS.map((b) => <Area key={b.key} type="linear" dataKey={b.key} name={b.name} stackId="orders" stroke="var(--color-background-body)" strokeWidth={2} fill={b.color} fillOpacity={1} isAnimationActive={false} activeDot={false} />)}
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                </VStack>
              )}

              <div className="grid items-start gap-8 xl:grid-cols-2">
                <Ticket role="region" aria-label="Correctness">
                  <TicketPart>
                    <HStack hAlign="between" vAlign="center" gap={3} className="min-h-10">
                      <Heading level={2}>Correctness</Heading>
                      {m.invariants && <Stamp label={isClear ? "All clear" : "Failed"} ink={isClear ? "success" : "accent"} />}
                    </HStack>
                  </TicketPart>
                  <TicketPart torn>
                    <VStack gap={3}>
                      {checks.map(([name, value, ok]) => <Check key={name} label={name} value={value} ok={ok} />)}
                      {!m.invariants && <Text type="supporting">The database checks run when the simulation ends.</Text>}
                    </VStack>
                  </TicketPart>
                </Ticket>
                <VStack gap={3} as="section" aria-label="Speed" className="px-1">
                  <Heading level={2}>Speed</Heading>
                  <Text type="supporting">Median / 95th / 99th percentile</Text>
                  <Line label="Ready to first offer" value={percentiles(m.ready_to_offer_s, "s")} />
                  <Line label="Ready to assigned" value={percentiles(m.ready_to_assign_s, "s")} />
                  <Line label="API response" value={percentiles({ p50: m.latency.api_p50_ms, p95: m.latency.api_p95_ms, p99: m.latency.api_p99_ms }, "ms")} />
                  <Line label="Location ping, 95th" value={`${m.latency.location_p95_ms ?? "–"} ms`} />
                  <Line label="Offers accepted, ignored, declined" value={`${m.offers_accepted}, ${m.offers_ignored}, ${m.offers_rejected}`} />
                  <Line label="Location pings, failed" value={`${num(m.location_pings)}, ${m.location_ping_errors}`} />
                  <Line label="Requests, failed" value={`${num(m.http_requests)}, ${m.failed_requests}`} />
                  <Line label="Rate limited" value={num(m.rate_limited)} />
                  <Line label="Repeated order requests matched" value={num(m.idempotent_replays_ok)} />
                </VStack>
              </div>
              {m.errors?.length > 0 && (
                <Collapsible trigger={`${m.errors.length} recorded errors`} defaultIsOpen={false}>
                  {m.errors.map((e: string, i: number) => <Text key={i} type="code" display="block">{e}</Text>)}
                </Collapsible>
              )}
            </>
          )}

          {(runs.data?.runs ?? []).length > 0 && (
            <VStack gap={3} as="section" aria-label="Recent runs">
              <Heading level={2}>Recent runs</Heading>
              <List edge="outset" hasDividers density="compact">
                {runs.data.runs.map((r: any) => (
                  <ListItem
                    key={r.id}
                    isSelected={runId === r.id}
                    onClick={() => { setRunId(r.id); setRun(r); setSeries([]); }}
                    label={label(r.preset) ?? r.preset}
                    description={`${sentence(r.status)}, ${ago(r.created_at)}`}
                    endContent={r.metrics && <Text hasTabularNumbers>{r.metrics.orders_delivered} of {r.metrics.orders_created} delivered</Text>}
                  />
                ))}
              </List>
            </VStack>
          )}
        </VStack>
      </div>

      <AlertDialog
        isOpen={resetOpen}
        onOpenChange={setResetOpen}
        title="Delete simulation data?"
        description="This deletes the orders and accounts that simulations created. Demo accounts, evaluation accounts and your own orders stay."
        cancelLabel="Keep data"
        actionLabel="Delete simulation data"
        isActionLoading={busy === "reset"}
        onAction={reset}
      />
    </OpsShell>
  );
}

function Figure({ value, label }: { value: number | undefined; label: string }) {
  return (
    <div className="flex flex-col">
      <dd className="figure order-1 text-3xl"><AnimatedNumber value={value} /></dd>
      <dt className="order-2 text-sm">{label}</dt>
    </div>
  );
}

function BandTip({ active, payload, label }: { active?: boolean; payload?: Array<{ name: string; value: number }>; label?: number }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md bg-popover px-3 py-2 text-sm tabular-nums shadow-med">
      <p className="font-semibold">{label} s</p>
      {[...BANDS].reverse().map((b) => (
        <p key={b.key} className="flex items-center gap-2"><i aria-hidden className="size-2.5 rounded-sm" style={{ background: b.color }} /><b>{payload.find((x) => x.name === b.name)?.value}</b> {b.name}</p>
      ))}
    </div>
  );
}
