"use client";

import { motion } from "motion/react";
import { Check } from "lucide-react";
import { shortTime } from "@/lib/format";
import { cn } from "@/lib/utils";

export function OrderProgress({ order }: { order: any }) {
  const steps: Array<[string, string | null, string?]> = [
    ["Order placed", order.created_at],
    ["Payment verified", order.paid_at, order.payment_status === "FAILED" ? "Payment failed" : undefined],
    ["Restaurant accepted", order.accepted_at],
    ["Food ready", order.ready_at],
    ["Rider assigned", order.assigned_at],
    ["Picked up", order.picked_up_at],
    ["Delivered", order.delivered_at],
  ];
  const cancelled = order.status === "CANCELLED";
  const current = steps.findIndex(([, at]) => !at);
  return (
    <ol className="relative" aria-label="Order progress">
      {steps.map(([label, at, warn], i) => {
        const done = !!at;
        const active = !cancelled && i === current;
        return (
          <li key={label} className="relative flex gap-3 pb-3.5 last:pb-0">
            {i < steps.length - 1 && (
              <span className="absolute left-[9px] top-5 h-[calc(100%-12px)] w-px bg-border" aria-hidden>
                <motion.span className="block w-px bg-success" initial={false} animate={{ height: steps[i + 1]![1] ? "100%" : "0%" }} transition={{ duration: 0.5 }} />
              </span>
            )}
            <span
              className={cn(
                "relative z-10 mt-0.5 flex size-[19px] shrink-0 items-center justify-center rounded-full border-2 bg-card",
                done ? "border-success bg-success text-white" : active ? "border-brand" : "border-border",
              )}
            >
              {done ? <Check className="size-3" strokeWidth={3} /> : active ? <span className="size-1.5 animate-pulse rounded-full bg-brand" /> : null}
            </span>
            <div className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
              <span className={cn("text-sm", done ? "font-medium" : active ? "font-medium text-foreground" : "text-muted-foreground")}>{warn ?? label}</span>
              <span className="tnum shrink-0 text-xs text-muted-foreground">{at ? shortTime(at) : active ? "in progress" : ""}</span>
            </div>
          </li>
        );
      })}
      {cancelled && <li className="mt-2 rounded-md bg-muted px-2.5 py-1.5 text-sm text-muted-foreground">Cancelled {order.cancelled_by ? `by ${String(order.cancelled_by).toLowerCase()}` : ""} {order.cancel_reason ? `· ${order.cancel_reason}` : ""}</li>}
    </ol>
  );
}
