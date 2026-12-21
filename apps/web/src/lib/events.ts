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

type Tone = "neutral" | "good" | "warn" | "bad" | "brand" | "info";

export function describe(e: FeedEvent): { label: string; tone: Tone; detail?: string } | null {
  const d = e.data ?? {};
  switch (e.type) {
    case "order.created": return { label: "Order created", tone: "neutral" };
    case "payment.succeeded": return { label: "Payment verified", tone: "good", detail: "signed webhook" };
    case "payment.failed": return { label: "Payment failed", tone: "bad" };
    case "order.status":
      if (d.status === "ACCEPTED") return { label: "Restaurant accepted", tone: "info" };
      if (d.status === "PICKED_UP") return { label: "Order picked up", tone: "brand" };
      return { label: `Status → ${String(d.status ?? "").toLowerCase()}`, tone: "neutral" };
    case "order.ready": return { label: "Order ready", tone: "warn", detail: "dispatch queued" };
    case "offer.created": return { label: "Offer issued", tone: "info", detail: d.distance_m != null ? `${Math.round(d.distance_m)} m away${d.batch ? " · batch" : ""}${d.surge_level && d.surge_level !== "NORMAL" ? ` · surge ${String(d.surge_level).toLowerCase()}` : ""}` : undefined };
    case "offer.expired": return { label: d.late_accept ? "Late accept rejected" : "Offer expired", tone: "warn", detail: "moves to next rider" };
    case "offer.rejected": return { label: "Offer declined", tone: "warn" };
    case "offer.cancelled": return { label: "Offer withdrawn", tone: "neutral" };
    case "order.assigned": return { label: "Rider assigned", tone: "good", detail: d.rider?.name };
    case "order.delivered": return { label: "Order delivered", tone: "good" };
    case "order.cancelled": return { label: "Order cancelled", tone: "bad", detail: d.reason ?? (d.by ? `by ${String(d.by).toLowerCase()}` : undefined) };
    case "batch.created": return { label: "Batch created", tone: "brand", detail: d.extra_distance_m != null ? `+${Math.round(d.extra_distance_m)} m detour` : undefined };
    case "rider.capacity_freed": return { label: "Capacity freed", tone: "neutral" };
    case "rider.offline": return { label: "Rider went offline", tone: "warn", detail: "silent > 60 s" };
    default: return null;
  }
}

export const TONE_DOT: Record<Tone, string> = {
  neutral: "bg-muted-foreground/60",
  good: "bg-success",
  warn: "bg-warning",
  bad: "bg-destructive",
  brand: "bg-brand",
  info: "bg-info",
};
