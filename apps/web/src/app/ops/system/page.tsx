"use client";

import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Check } from "@/components/common/check";
import { Leaf } from "@/components/common/leaf";
import { Line } from "@/components/common/line";
import { ErrorState } from "@/components/common/status";
import { Stamp, Ticket, TicketPart } from "@/components/common/ticket";
import { OpsShell } from "@/components/shell/ops-shell";
import { API_URL, api } from "@/lib/api";
import { ago, num, sentence } from "@/lib/format";
import { useNotify } from "@/lib/notify";
import { useRoleSession } from "@/lib/session";

const COMPONENTS: Record<string, string> = { api: "API", database: "PostgreSQL", redis: "Redis", worker: "Dispatch worker", routing: "Road routing" };

const FEATURES: Record<string, string> = { eval_endpoints: "Evaluation API", batching: "Shared trips", surge: "Demand zones", rate_limit: "Rate limits", llm: "AI model" };
const CHECKS: Record<string, string> = {
  double_assignment: "Order given to two riders",
  multiple_active_assignments: "Order with two active riders",
  capacity_violation: "Rider over the limit",
  load_mismatch: "Rider slot count is wrong",
  multiple_pending_offers: "Order offered twice at once",
  accepted_after_expiry: "Offer accepted too late",
  terminal_with_live_dispatch: "Finished order still in dispatch",
  rider_pointer_mismatch: "Order shows the wrong rider",
  accepted_without_payment: "Unpaid order accepted",
  duplicate_payments: "Order paid twice",
};

type Instance = { id: string; type: string; status: string; age_s: number | null; work: string };

export default function SystemPage() {
  const token = useRoleSession("ADMIN").session!.token;
  const notify = useNotify();
  const health = useQuery({ queryKey: ["health-full"], queryFn: () => fetch(`${API_URL}/health`).then((r) => r.json()), refetchInterval: 4000 });
  const sys = useQuery({ queryKey: ["ops-system"], queryFn: () => api("/api/ops/system", { token }), refetchInterval: 4000 });
  const inv = useQuery({ queryKey: ["ops-invariants"], queryFn: () => api("/api/ops/invariants", { token }), refetchInterval: 15_000 });
  const retry = useMutation({
    mutationFn: () => api("/api/ops/outbox/retry", { token, method: "POST" }),
    onError: (e) => notify.error(e),
    onSettled: () => sys.refetch(),
  });
  const h = health.data;
  const s = sys.data;

  const queues = Object.entries((s?.queues ?? {}) as Record<string, any>).map(([name, q]) => ({ name, waiting: q?.waiting, active: q?.active, delayed: q?.delayed, failed: q?.failed, completed: q?.completed }));
  const failures = Object.values((s?.queues ?? {}) as Record<string, any>).flatMap((q) => q?.recent_failures ?? []);
  const instances: Instance[] = [
    ...(s?.api_process.instances ?? []).map((i: any) => ({ id: i.id, type: "API", status: i.status, age_s: i.age_s, work: `${num(i.requests)} requests, ${num(i.sse_connections)} live streams` })),
    ...(s?.worker?.instances ?? []).map((i: any) => ({ id: i.id, type: "Worker", status: i.status, age_s: i.age_s, work: `${num(i.dispatched)} offers sent` })),
  ];

  const broken = (inv.data?.results ?? []).filter((r: any) => r.violations > 0).length;

  return (
    <OpsShell title="System health" actions={<Button size="sm" label="API docs" href={`${API_URL}/docs`} target="_blank" />}>
      <VStack gap={10} maxWidth={1200} className="mx-auto">
        {(sys.error || health.error) && <ErrorState error={sys.error ?? health.error} onRetry={() => { void sys.refetch(); void health.refetch(); }} />}

        {!h ? <Skeleton height={150} /> : (
          <Leaf className="overflow-hidden rounded-lg shadow-med">
            <section aria-label="Services">
              <ul className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
                {Object.entries(h.components as Record<string, any>).map(([k, v]) => {
                  const [value, unit] = k === "routing" && v.status !== "up" ? ["Off", "using straight lines"] : v.latency_ms != null ? [v.latency_ms, "ms to answer"] : v.age_s != null ? [v.age_s, "s since last seen"] : [sentence(v.status), ""];
                  const bad = v.status !== "up" && v.status !== "off";
                  return (
                    <li key={k} className={`flex flex-col gap-1 px-5 py-4 ${bad ? "bg-accent" : ""}`}>
                      <HStack gap={2} vAlign="center"><StatusDot variant={v.status === "up" ? "success" : v.status === "off" ? "neutral" : v.status === "stale" ? "warning" : "error"} label={v.status} /><Text weight="semibold">{COMPONENTS[k] ?? sentence(k)}</Text></HStack>
                      <span className="figure text-4xl">{value}</span>
                      <span className="text-xs opacity-75">{bad ? sentence(v.status) : unit}</span>
                    </li>
                  );
                })}
              </ul>
              <ul className="flex flex-wrap gap-x-6 gap-y-1 bg-black/20 px-5 py-2.5 text-sm">
                {Object.entries(h.features as Record<string, boolean>).map(([k, on]) => <li key={k}>{FEATURES[k] ?? sentence(k)} <b className={on ? "" : "opacity-60"}>{on ? "on" : "off"}</b></li>)}
              </ul>
            </section>
          </Leaf>
        )}

        <div className="grid items-start gap-10 lg:grid-cols-2">
          <Ticket role="region" aria-label="Correctness checks">
            <TicketPart>
              <HStack hAlign="between" vAlign="center" gap={3} className="min-h-10">
                <Heading level={2}>Correctness checks</Heading>
                {inv.data && <Stamp label={broken ? `${broken} broken` : "All clear"} ink={broken ? "accent" : "success"} />}
              </HStack>
              <Text color="secondary">Each check counts broken rules in the database. Every count must be zero.</Text>
            </TicketPart>
            <TicketPart torn>
              {!inv.data ? <Skeleton height={260} /> : <VStack gap={3}>{inv.data.results.map((r: any) => <Check key={r.name} label={CHECKS[r.name] ?? sentence(r.name)} value={`${r.violations}`} ok={r.violations === 0} />)}</VStack>}
            </TicketPart>
            <TicketPart torn><Button width="100%" label="Run again" isLoading={inv.isFetching} onClick={() => void inv.refetch()} /></TicketPart>
          </Ticket>

          <VStack gap={10}>
          <Block title="Traffic">
            {!s ? <Skeleton height={160} /> : (
              <VStack gap={2}>
                <Line label="HTTP requests" value={num(s.api_process.requests)} />
                <Line label="Average response time" value={s.api_process.avg_latency_ms == null ? "–" : `${s.api_process.avg_latency_ms} ms`} />
                <Line label="Location pings" value={num(s.api_process.location_pings)} />
                <Line label="Live streams open" value={num(s.api_process.sse_connections)} />
                <Line label="Rate-limited requests" value={num(s.api_process.rate_limited)} />
                <Line label="Events waiting to be published" value={num(s.outbox.backlog)} />
                <Line label="Oldest waiting event" value={s.outbox.oldest_unpublished_s == null ? "–" : `${s.outbox.oldest_unpublished_s} s`} />
                <Line label="Events that could not be published" value={s.outbox.held_back ? `${num(s.outbox.failed)}, holding back ${num(s.outbox.held_back)}` : num(s.outbox.failed)} />
                {s.outbox.failed > 0 && <Button size="sm" label="Publish them again" isLoading={retry.isPending} onClick={() => retry.mutate()} />}
                <Text type="supporting">Totals of all running API processes since each one started. Prometheus series are at <Link href={`${API_URL}/metrics`} target="_blank">/metrics</Link>.</Text>
              </VStack>
            )}
          </Block>
          <Block title="Rejected payment webhooks, last 24 hours">
            {!s ? <Skeleton height={160} /> : !s.payment_rejections_24h.length ? <Text color="secondary">None.</Text> : (
              <List edge="outset" hasDividers density="compact">
                {s.payment_rejections_24h.map((r: any) => <ListItem key={r.reason} label={sentence(r.reason)} description={`Last ${ago(r.last_at)}`} endContent={<Text hasTabularNumbers>{r.n}</Text>} />)}
              </List>
            )}
          </Block>
          </VStack>
        </div>

        <Block title="Running processes">
          {!s ? <Skeleton height={120} /> : (
            <Table<Instance>
              data={instances}
              idKey="id"
              density="compact"
              columns={[
                { key: "type", header: "Type", width: pixel(100) },
                { key: "id", header: "Name", width: proportional(1, { minWidth: 180 }) },
                { key: "status", header: "State", width: pixel(110), renderCell: (i) => <HStack gap={2} vAlign="center"><StatusDot variant={i.status === "up" ? "success" : "warning"} label="" aria-hidden /><Text>{sentence(i.status)}</Text></HStack> },
                { key: "work", header: "Work", width: proportional(2, { minWidth: 220 }) },
                { key: "age_s", header: "Seen", align: "end", width: pixel(110), renderCell: (i) => <Text hasTabularNumbers>{i.age_s == null ? "–" : `${i.age_s} s ago`}</Text> },
              ]}
            />
          )}
        </Block>

        <Block title="Job queues">
          {!s ? <Skeleton height={120} /> : (
            <Table
              data={queues}
              idKey="name"
              density="compact"
              columns={[
                { key: "name", header: "Queue", width: proportional(1, { minWidth: 160 }) },
                ...(["waiting", "active", "delayed", "failed", "completed"] as const).map((key) => ({
                  key, header: sentence(key), align: "end" as const, width: pixel(110), renderCell: (q: any) => <Text hasTabularNumbers weight={key === "failed" && q[key] > 0 ? "bold" : "normal"}>{num(q[key])}</Text>,
                })),
              ]}
            />
          )}
          {failures.map((f: any) => <Text key={f.id} type="supporting" display="block">Failed: {f.name} after {f.attempts} attempts. {f.reason}</Text>)}
        </Block>
      </VStack>
    </OpsShell>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <VStack gap={3} as="section" aria-label={title} className="min-w-0">
      <Heading level={2}>{title}</Heading>
      {children}
    </VStack>
  );
}
