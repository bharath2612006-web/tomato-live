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
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CartesianGrid, Legend, Line as Series, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Line } from "@/components/common/line";
import { Metric } from "@/components/common/metric";
import { LiveStatus } from "@/components/common/status";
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
const SERIES = [
  ["created", "Created", "var(--color-data-neutral)"],
  ["assigned", "Assigned", "var(--color-data-categorical-blue)"],
  ["delivered", "Delivered", "var(--color-data-categorical-green)"],
  ["waiting", "Waiting for a free rider", "var(--color-data-categorical-orange)"],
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
  const active = status === "running" || status === "paused" || status === "queued";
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
    if (action !== "stop") setRun((r: any) => ({ ...r, status: action === "pause" ? "paused" : "running" }));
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

  return (
    <OpsShell
      title="Simulation lab"
      status={runId ? <LiveStatus status={streamStatus} /> : undefined}
      actions={<Button size="sm" label="Watch on the map" href="/ops" />}
    >
      <div className="mx-auto grid max-w-7xl gap-10 lg:grid-cols-[340px_minmax(0,1fr)]">
        <VStack gap={6}>
          <RadioList label="Scenario" value={presetId} onChange={setPresetId} isDisabled={active}>
            {(presets.data?.presets ?? []).map((p) => <RadioListItem key={p.id} value={p.id} label={p.label} description={p.description} />)}
          </RadioList>

          <Collapsible trigger="Settings" defaultIsOpen={false}>
            <VStack gap={4} paddingBlock={3}>
              <Grid columns={2} gap={3}>
                {FIELDS.map(field)}
                {([0, 1] as const).map((i) => (
                  <NumberInput key={i} size="sm" label={i === 0 ? "Shortest prep" : "Longest prep"} units="s" min={0} max={600} isDisabled={active} value={prep[i]} onChange={(v) => v != null && setPrep((cur) => (i === 0 ? [v, cur[1]] : [cur[0], v]))} />
                ))}
                {(["lat", "lng"] as const).map((k) => (
                  <NumberInput key={k} size="sm" label={k === "lat" ? "Center latitude" : "Center longitude"} step={0.001} isDisabled={active} value={center[k]} onChange={(v) => v != null && setCenter((cur) => ({ ...cur, [k]: v }))} />
                ))}
              </Grid>
            </VStack>
          </Collapsible>

          <Text color="secondary" hasTabularNumbers>
            {values.durationSec ? `${((values.orders ?? 0) / values.durationSec).toFixed(1)} orders a second. ` : ""}
            Riders can carry {num(slots)} orders at once.{(values.orders ?? 0) > slots && " Other orders wait until a rider is free. That is expected."}
          </Text>

          <HStack gap={2}>
            {!active ? (
              <StackItem size="fill"><Button variant="primary" size="lg" width="100%" label="Start simulation" isLoading={busy === "start"} isDisabled={!preset} onClick={start} /></StackItem>
            ) : (
              <>
                <StackItem size="fill">
                  {status === "paused"
                    ? <Button variant="primary" size="lg" width="100%" label="Resume" isDisabled={!!busy} onClick={() => control("resume")} />
                    : <Button size="lg" width="100%" label="Pause" isDisabled={!!busy || status === "queued"} onClick={() => control("pause")} />}
                </StackItem>
                <Button variant="destructive" size="lg" label="Stop" isDisabled={!!busy} onClick={() => control("stop")} />
              </>
            )}
          </HStack>
          <Button variant="ghost" label="Delete simulation data" isDisabled={active} onClick={() => setResetOpen(true)} />
        </VStack>

        <VStack gap={8} className="min-w-0">
          <HStack hAlign="between" vAlign="center" gap={3} wrap="wrap">
            <HStack gap={3} vAlign="center" wrap="wrap">
              <Heading level={2} type="display-3">{runId ? presets.data?.presets.find((p) => p.id === run?.preset)?.label ?? "Run" : "No run yet"}</Heading>
              {runId && <Badge label={sentence(m?.phase && status === "running" ? m.phase : status)} variant={status === "running" ? "success" : status === "failed" ? "error" : status === "paused" ? "warning" : "neutral"} />}
              {m && <Text color="secondary" hasTabularNumbers>{m.elapsed_s} s, {m.throughput_rps} requests a second</Text>}
            </HStack>
            {runId && !active && <Button size="sm" label="Download report" isLoading={busy === "download"} onClick={download} />}
          </HStack>

          {!m ? (
            <EmptyState title={runId ? "Waiting for the run to start" : "Start a scenario"} description={runId ? undefined : "It creates riders, restaurants and customers, then places, pays for and delivers orders through the public API."} />
          ) : (
            <>
              <Grid columns={{ minWidth: 112, max: 4 }} gap={4}>
                <Metric label="Created" value={m.orders_created} />
                <Metric label="Paid" value={m.payments_verified} />
                <Metric label="Food ready" value={m.orders_ready} />
                <Metric label="Assigned" value={m.orders_assigned} />
                <Metric label="Picked up" value={m.orders_picked_up} />
                <Metric label="Delivered" value={m.orders_delivered} />
                <Metric label="Waiting" value={m.waiting_for_capacity} />
                <Metric label="Shared trips" value={m.batched_assignments} />
              </Grid>

              <div className="h-64" role="img" aria-label="Orders created, assigned, delivered and waiting over time">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={series.length ? series : m.history ?? []} margin={{ left: 0, right: 16, top: 4 }}>
                    <CartesianGrid stroke="var(--color-border)" vertical={false} />
                    <XAxis dataKey="t" unit=" s" tick={tick} axisLine={false} tickLine={false} minTickGap={40} />
                    <YAxis tick={tick} axisLine={false} tickLine={false} width={40} allowDecimals={false} />
                    <Tooltip labelFormatter={(t) => `${t} s`} contentStyle={{ background: "var(--color-background-popover)", border: "var(--border-width) solid var(--color-border)", borderRadius: "var(--radius-element)", color: "var(--color-text-primary)" }} />
                    <Legend iconType="plainline" formatter={(v) => <Text type="supporting">{v}</Text>} />
                    {SERIES.map(([key, name, color]) => <Series key={key} type="monotone" dataKey={key} name={name} stroke={color} dot={false} strokeWidth={2} isAnimationActive={false} />)}
                  </LineChart>
                </ResponsiveContainer>
              </div>

              <div className="grid gap-10 xl:grid-cols-2">
                <VStack gap={3} as="section" aria-label="Correctness">
                  <Heading level={2}>Correctness</Heading>
                  <List edge="outset" hasDividers density="compact">
                    {checks.map(([label, value, ok]) => (
                      <ListItem key={label} startContent={<StatusDot variant={ok === null ? "neutral" : ok ? "success" : "error"} label={ok === null ? "Not tested" : ok ? "Passed" : "Failed"} />} label={label} endContent={<Text hasTabularNumbers>{value}</Text>} />
                    ))}
                  </List>
                  {!m.invariants && <Text type="supporting">The database checks run when the simulation ends.</Text>}
                </VStack>
                <VStack gap={3} as="section" aria-label="Speed">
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
                  <Line label="Rider slots in use" value={`${m.rider_utilization_pct}%`} />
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
                    label={presets.data?.presets.find((p) => p.id === r.preset)?.label ?? r.preset}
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
