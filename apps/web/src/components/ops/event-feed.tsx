"use client";

import { motion } from "motion/react";
import { Radio } from "lucide-react";
import { describe, TONE_DOT, type FeedEvent } from "@/lib/events";
import { clock, shortId } from "@/lib/format";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/common/status";

export function EventFeed({ events, onOrder }: { events: FeedEvent[]; onOrder: (id: string) => void }) {
  const rows = events.map((e) => ({ e, d: describe(e) })).filter((x) => x.d);
  if (!rows.length) {
    return (
      <EmptyState icon={Radio} title="Waiting for events">
        Domain events (orders, payments, offers, assignments) stream here live from the outbox relay.
      </EmptyState>
    );
  }
  return (
    <ol className="divide-y" aria-live="polite" aria-label="Live event feed">
      {/* No layout animation: under load events arrive faster than any position transition,
          and animating 120 rows per insert overlaps them. New rows only fade in. */}
        {rows.slice(0, 120).map(({ e, d }) => (
          <motion.li
            key={e.key}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.25 }}
            className="flex items-start gap-2.5 px-4 py-2"
          >
            <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_DOT[d!.tone])} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-[13px] font-medium">{d!.label}</span>
                <time className="tnum shrink-0 font-mono text-[11px] text-muted-foreground">{clock(e.at)}</time>
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                {e.order_id && (
                  <button onClick={() => onOrder(e.order_id!)} className="font-mono hover:text-foreground hover:underline">
                    #{shortId(e.order_id)}
                  </button>
                )}
                {d!.detail && <span className="truncate">· {d!.detail}</span>}
              </div>
            </div>
          </motion.li>
        ))}
    </ol>
  );
}
