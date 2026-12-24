import type { StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { distance } from "./format";

/** Normalized domain event (from /api/ops/events history or the live ops stream). */
export type FeedEvent = { key: string; type: string; order_id?: string; rider_id?: string; at: string; data: Record<string, any> };

const STREAM_TO_TYPE: Record<string, string> = {
  batch_created: "batch.created",
  rider_offline: "rider.offline",
};

export function fromStream(event: string, data: any, seq: number): FeedEvent | null {
  if (event === "rider_location" || event === "heartbeat" || event === "ready") return null;
  const type = data?.type ?? STREAM_TO_TYPE[event] ?? event.replace("_", ".");
  return { key: `s${seq}`, type, order_id: data?.order_id, rider_id: data?.rider_id, at: data?.at ?? new Date().toISOString(), data: data ?? {} };
}

export function fromOutbox(row: { id: number; topic: string; payload: any; created_at: string }): FeedEvent {
  const p = row.payload ?? {};
  return { key: `o${row.id}`, type: row.topic, order_id: p.order_id, rider_id: p.rider_id, at: row.created_at, data: { ...(p.data ?? {}), ...p } };
}


export function describe(e: FeedEvent): { label: string; tone: StatusDotVariant; detail?: string } | null {
  const d = e.data ?? {};
  switch (e.type) {
    case "order.created": return { label: "Order created", tone: "neutral" };
    case "payment.succeeded": return { label: "Payment verified", tone: "success", detail: "signed webhook" };
    case "payment.refunded": return { label: "Payment refunded", tone: "warning", detail: "paid after the order was cancelled" };
    case "order.unassigned": return { label: "Rider lost contact, finding another", tone: "warning" };
    case "payment.failed": return { label: "Payment failed", tone: "error" };
    case "order.status":
      if (d.status === "ACCEPTED") return { label: "Restaurant accepted", tone: "neutral" };
      if (d.status === "PICKED_UP") return { label: "Order picked up", tone: "neutral" };
      return { label: `Status: ${String(d.status ?? "").toLowerCase()}`, tone: "neutral" };
    case "order.ready": return { label: "Order ready", tone: "warning", detail: "dispatch queued" };
    case "offer.created": return { label: "Offer issued", tone: "neutral", detail: d.distance_m != null ? `${distance(d.distance_m)} away${d.batch ? ", shared trip" : ""}${d.surge_level && d.surge_level !== "NORMAL" ? `, demand ${String(d.surge_level).toLowerCase()}` : ""}` : undefined };
    case "offer.expired": return { label: d.late_accept ? "Late accept rejected" : "Offer expired", tone: "warning", detail: "moves to next rider" };
    case "offer.rejected": return { label: "Offer declined", tone: "warning" };
    case "offer.cancelled": return { label: "Offer withdrawn", tone: "neutral" };
    case "order.assigned": return { label: "Rider assigned", tone: "success", detail: d.rider?.name };
    case "order.delivered": return { label: "Order delivered", tone: "success" };
    case "order.cancelled": return { label: "Order cancelled", tone: "error", detail: d.reason ?? (d.by ? `by ${String(d.by).toLowerCase()}` : undefined) };
    case "batch.created": return { label: "Shared trip created", tone: "neutral", detail: d.extra_distance_m != null ? `${distance(d.extra_distance_m)} more to drive` : undefined };
    case "rider.offline": return { label: "Rider went offline", tone: "warning", detail: "silent for over 60 s" };
    default: return null;
  }
}
