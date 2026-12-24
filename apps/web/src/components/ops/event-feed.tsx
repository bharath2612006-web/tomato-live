"use client";

import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { BadgeIndianRupee, BellRing, Bike, ChefHat, CircleX, HandPlatter, Hourglass, House, type LucideIcon, Receipt, Route, Send, WifiOff } from "lucide-react";
import { motion } from "motion/react";
import { describe, type FeedEvent } from "@/lib/events";
import { clock, shortId } from "@/lib/format";

const SHOWN = 80;

const ICON: Record<string, LucideIcon> = {
  "order.created": Receipt, "payment.succeeded": BadgeIndianRupee, "payment.failed": BadgeIndianRupee, "payment.refunded": BadgeIndianRupee, "order.unassigned": WifiOff, "order.ready": BellRing, "offer.created": Send,
  "offer.expired": Hourglass, "offer.rejected": CircleX, "offer.cancelled": CircleX, "order.assigned": Bike, "order.delivered": House,
  "order.cancelled": CircleX, "batch.created": Route, "rider.offline": WifiOff,
};
const iconOf = (e: FeedEvent) => ICON[e.type] ?? (e.data?.status === "PICKED_UP" ? HandPlatter : ChefHat);
const TONE: Record<string, string> = { success: "bg-(--tl-available) text-white", warning: "bg-(--tl-turmeric) text-black", error: "bg-(--color-accent) text-white" };

/** The tape of real events, newest on top. New lines print in; old ones just move down. */
export function EventFeed({ events, onOrder }: { events: FeedEvent[]; onOrder: (id: string) => void }) {
  const rows = events.flatMap((e) => {
    const d = describe(e);
    return d ? [{ e, d }] : [];
  }).slice(0, SHOWN);
  if (!rows.length) return <EmptyState isCompact title="No events yet" description="Orders, payments, offers and deliveries appear here as they happen." />;
  return (
    <ol aria-label="Live events">
      {rows.map(({ e, d }) => {
        const body = (
          <>
            <span aria-hidden className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md ${TONE[d.tone] ?? "bg-muted text-secondary"}`}><Icon icon={iconOf(e)} size="sm" color="inherit" /></span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold leading-snug">{d.label}</span>
              <span className="block truncate text-sm text-secondary">{[e.order_id && `#${shortId(e.order_id)}`, d.detail].filter(Boolean).join(", ")}</span>
            </span>
            <span className="pt-0.5 text-xs tabular-nums text-secondary">{clock(e.at)}</span>
          </>
        );
        const line = "flex w-full items-start gap-3 px-4 py-2 text-left";
        return (
          // Only live events (keys from the stream) animate, not the history loaded with the page.
          <motion.li key={e.key} initial={e.key.startsWith("s") ? { opacity: 0, x: 28 } : false} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }} className="border-b border-border">
            {e.order_id
              ? <button type="button" className={`${line} cursor-pointer outline-offset-[-2px] transition-colors hover:bg-muted focus-visible:outline-2`} onClick={() => onOrder(e.order_id!)}>{body}</button>
              : <div className={line}>{body}</div>}
          </motion.li>
        );
      })}
    </ol>
  );
}
