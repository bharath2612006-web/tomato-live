"use client";

import { motion } from "motion/react";
import { Leaf } from "@/components/common/leaf";
import { AnimatedNumber } from "@/components/common/metric";
import type { MapData, MapOrder } from "./types";

export type Stage = "new" | "cooking" | "waiting" | "coming" | "out";
export const STAGES: Array<{ id: Stage; label: string; has: (o: MapOrder) => boolean }> = [
  { id: "new", label: "New", has: (o) => o.status === "PLACED" },
  { id: "cooking", label: "Cooking", has: (o) => o.status === "ACCEPTED" },
  { id: "waiting", label: "Need a rider", has: (o) => o.status === "READY" && !o.rider_id },
  { id: "coming", label: "Rider coming", has: (o) => o.status === "READY" && !!o.rider_id },
  { id: "out", label: "On the way", has: (o) => o.status === "PICKED_UP" },
];

/** The city as one line of work: how many orders are at each stage. Choosing a stage shows only it on the map. */
export function FlowBoard({ data, overview: o, focus, onFocus, pingRate }: {
  data: MapData | undefined;
  overview: any;
  focus: Stage | null;
  onFocus: (s: Stage | null) => void;
  pingRate: number;
}) {
  const orders = data?.orders ?? [];
  const counts = STAGES.map((s) => orders.filter(s.has).length);
  const most = Math.max(...counts, 1);
  const offered = orders.filter((x) => x.offer_pending && STAGES[2]!.has(x)).length;
  const shared = data?.routes.filter((r) => r.batched).length ?? 0;
  const hint: Record<Stage, string> = {
    new: "Waiting for the kitchen",
    cooking: "Being prepared",
    waiting: `${offered} offered now`,
    coming: "To the restaurant",
    out: `${shared} shared trip${shared === 1 ? "" : "s"}`,
  };
  return (
    <Leaf className="shrink-0">
      <div role="group" aria-label="Orders by stage" className="grid grid-cols-5">
        {STAGES.map((s, i) => {
          const n = counts[i]!;
          const urgent = s.id === "waiting" && n > 0;
          return (
            <button
              key={s.id}
              type="button"
              aria-pressed={focus === s.id}
              onClick={() => onFocus(focus === s.id ? null : s.id)}
              className={`group relative cursor-pointer flex flex-col justify-end px-2.5 pb-3 pt-2.5 text-left sm:px-4 sm:pb-3.5 outline-offset-[-3px] transition-colors hover:bg-white/8 focus-visible:outline-2 focus-visible:outline-white aria-pressed:bg-white/14 ${urgent ? "text-(--tl-turmeric)" : ""}`}
            >
              <span className="block text-xs font-semibold leading-tight sm:text-sm">{s.label}</span>
              <span className="figure mt-1 block text-4xl sm:text-5xl">{data ? <AnimatedNumber value={n} /> : "–"}</span>
              <span className="mt-1 hidden truncate text-xs opacity-75 sm:block">{hint[s.id]}</span>
              <motion.span aria-hidden className={`absolute inset-x-2.5 bottom-0 sm:inset-x-4 h-1 origin-left ${urgent ? "bg-(--tl-turmeric)" : "bg-white/70"}`} initial={false} animate={{ scaleX: n / most }} transition={{ type: "spring", stiffness: 160, damping: 26 }} />
            </button>
          );
        })}
      </div>
      <dl className="flex flex-wrap items-center gap-x-6 gap-y-1 bg-black/20 px-2.5 py-2 text-sm sm:px-4">
        <Riders riders={o?.riders} />
        <Reading label="to assign 95% of orders" value={o?.dispatch.p95_assignment_s} digits={1} unit=" s" />
        <Reading label="on time" value={o?.rates.on_time_pct} unit="%" hint={o && `within ${o.rates.sla_minutes} min`} />
        <Reading label="payments OK" value={o?.rates.payment_success_pct} unit="%" isMinor />
        <Reading isMinor label="offers expired" value={o?.dispatch.expired_1h} hint="this hour" />
        <Reading isMinor label="locations a second" value={pingRate} digits={1} />
      </dl>
    </Leaf>
  );
}

function Reading({ value, digits, unit, label, hint, isMinor = false }: { value: number | null | undefined; digits?: number; unit?: string; label: string; hint?: string; isMinor?: boolean }) {
  return (
    <div className={`items-baseline gap-1.5 ${isMinor ? "hidden sm:flex" : "flex"}`}>
      <dd className="figure order-1 text-xl"><AnimatedNumber value={value} digits={digits} suffix={unit} /></dd>
      <dt className="order-2">{label}{hint && <span className="opacity-70">, {hint}</span>}</dt>
    </div>
  );
}

/** Riders online, split into free and busy in the colors of the map. */
function Riders({ riders: r }: { riders: { available: number; busy: number; offline: number } | undefined }) {
  const online = r ? r.available + r.busy : 0;
  return (
    <div className="flex items-baseline gap-1.5">
      <dd className="figure order-1 text-xl">{r ? <AnimatedNumber value={online} /> : "–"}</dd>
      <dt className="order-2">rider{online === 1 ? "" : "s"} online</dt>
      {r && (
        <dd className="order-3 flex items-center gap-2">
          <span className="flex items-center gap-1"><i aria-hidden className="size-2.5 rounded-full bg-(--tl-available)" />{r.available} free</span>
          <span className="flex items-center gap-1"><i aria-hidden className="size-2.5 rounded-full bg-(--color-accent)" />{r.busy} busy</span>
        </dd>
      )}
    </div>
  );
}
