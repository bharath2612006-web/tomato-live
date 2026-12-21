"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, Bike, CircleAlert, CreditCard, Loader2, MessageCircle, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CustomerShell } from "@/components/customer/customer-shell";
import { OrderProgress } from "@/components/customer/order-progress";
import { TrackingMap } from "@/components/customer/tracking-map";
import { SupportChat } from "@/components/support/support-chat";
import { ErrorState, LiveDot, StatusPill } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type ApiError } from "@/lib/api";
import { ago, distance, money, shortId, shortTime } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { cn } from "@/lib/utils";

type Eta = { stage: string; eta_minutes: number | null; eta_at?: string | null; remaining_m: number | null; confidence: string; note: string; stale_location: boolean; location_age_s: number | null; batched: boolean; basis: string };
type RiderLoc = { rider_id: string; name?: string; lat: number; lng: number; last_seen?: string; server_time?: string; recorded_at?: string };

const STAGE_COPY: Record<string, string> = {
  AWAITING_RESTAURANT: "Waiting for the restaurant",
  PREPARING: "Your food is being prepared",
  FINDING_RIDER: "Finding a rider nearby",
  TO_RESTAURANT: "Rider is heading to the restaurant",
  TO_CUSTOMER: "Rider is on the way to you",
  DONE: "Delivered",
};

export default function TrackOrder() {
  const { id } = useParams<{ id: string }>();
  const token = useRoleSession("CUSTOMER").session!.token;
  const qc = useQueryClient();
  const order = useQuery({ queryKey: ["order", id], queryFn: () => api(`/api/orders/${id}`, { token }) });
  const [rider, setRider] = useState<RiderLoc | null>(null);
  const [eta, setEta] = useState<Eta | null>(null);
  const [lastPing, setLastPing] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [cancelOpen, setCancelOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const status = useEventStream(`/api/orders/${id}/track`, token, (m) => {
    switch (m.event) {
      case "snapshot":
        qc.setQueryData(["order", id], m.data.order);
        setRider(m.data.rider_location);
        setEta(m.data.eta);
        if (m.data.rider_location?.last_seen) setLastPing(new Date(m.data.rider_location.last_seen).getTime());
        break;
      case "rider_location":
        setRider((r) => ({ ...(r ?? {}), ...m.data }));
        setLastPing(Date.now());
        break;
      case "eta_updated":
        setEta(m.data);
        break;
      case "order_delivered":
      case "order_cancelled":
        setRider(null);
        void qc.invalidateQueries({ queryKey: ["order", id] });
        break;
      case "heartbeat":
        break;
      default:
        void qc.invalidateQueries({ queryKey: ["order", id] });
    }
  }, { endOn: ["order_delivered", "order_cancelled"] });

  const o = order.data;
  const stale = !!rider && lastPing != null && now - lastPing > 20_000;

  async function cancel() {
    setBusy("cancel");
    try {
      await api(`/api/orders/${id}/status`, { token, body: { status: "CANCELLED", reason: "Cancelled by customer" } });
      toast.success("Order cancelled");
      setCancelOpen(false);
      void order.refetch();
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }
  async function pay() {
    setBusy("pay");
    try {
      const r = await api("/api/payments/mock/checkout", { token, body: { order_id: id } });
      if (r.webhook_status >= 300) toast.error(`Webhook rejected: ${r.webhook_response?.error?.code ?? r.webhook_status}`);
      else toast.success("Payment verified");
      void order.refetch();
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }

  if (order.error) return <CustomerShell><ErrorState error={order.error} onRetry={() => order.refetch()} /></CustomerShell>;

  const terminal = o?.status === "DELIVERED" || o?.status === "CANCELLED";
  const canCancel = o && (o.status === "PLACED" || o.status === "ACCEPTED");
  const stage = o?.status === "DELIVERED" ? "DONE" : eta?.stage ?? "AWAITING_RESTAURANT";

  return (
    <CustomerShell wide>
      <main className="mx-auto grid max-w-7xl lg:h-[calc(100svh-3.5rem)] lg:grid-cols-[1fr_420px]">
        <div className="relative h-[46svh] lg:h-auto">
          {o ? (
            <TrackingMap className="absolute inset-0" pickup={o.pickup} dropoff={o.dropoff} rider={!terminal && rider ? rider : null} stage={stage} stale={stale} />
          ) : <Skeleton className="absolute inset-0 rounded-none" />}
          <div className="absolute left-3 top-3 flex items-center gap-2">
            <Link href="/customer/orders" className="inline-flex h-8 items-center gap-1 rounded-lg border bg-card px-2.5 text-sm font-medium shadow-xs hover:bg-muted"><ArrowLeft className="size-4" /> Orders</Link>
            <span className="rounded-lg border bg-card px-1 shadow-xs"><LiveDot status={status} /></span>
          </div>
          <p className="absolute bottom-10 left-3 max-w-[calc(100%-4.5rem)] rounded bg-card/90 px-2 py-0.5 text-[11px] text-muted-foreground sm:bottom-2">Dashed line: estimated path, not a routed road path</p>
        </div>

        <section className="min-h-0 overflow-y-auto border-l bg-card scrollbar-thin" aria-label="Order status">
          {!o ? <div className="space-y-3 p-5"><Skeleton className="h-8 w-48" /><Skeleton className="h-4 w-full" /><Skeleton className="h-40 w-full" /></div> : (
            <>
              <div className="border-b p-5">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-muted-foreground">Order #{shortId(o.id)}</span>
                  <StatusPill status={o.status} />
                </div>
                <AnimatePresence mode="wait">
                  <motion.div key={`${stage}-${o.status}`} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
                    {o.status === "DELIVERED" ? (
                      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Delivered at {shortTime(o.delivered_at)}</h1>
                    ) : o.status === "CANCELLED" ? (
                      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Order cancelled</h1>
                    ) : o.payment_status !== "PAID" ? (
                      <h1 className="mt-2 text-2xl font-semibold tracking-tight">{o.payment_status === "FAILED" ? "Payment failed" : "Waiting for payment"}</h1>
                    ) : eta?.eta_minutes != null ? (
                      <>
                        <p className="mt-2 text-sm text-muted-foreground">{STAGE_COPY[stage]}</p>
                        <h1 className="tnum text-3xl font-semibold tracking-tight">
                          {eta.eta_minutes} min <span className="text-base font-normal text-muted-foreground">· by {shortTime(eta.eta_at ?? new Date(Date.now() + eta.eta_minutes * 60000).toISOString())}</span>
                        </h1>
                      </>
                    ) : (
                      <>
                        <p className="mt-2 text-sm text-muted-foreground">{STAGE_COPY[stage]}</p>
                        <h1 className="text-2xl font-semibold tracking-tight">ETA not available yet</h1>
                      </>
                    )}
                  </motion.div>
                </AnimatePresence>
                {eta && !terminal && o.payment_status === "PAID" && (
                  <p className="tnum mt-1 text-xs text-muted-foreground">
                    {[
                      eta.remaining_m != null ? `${distance(eta.remaining_m)} remaining` : null,
                      eta.batched ? "shared route" : null,
                      // The headline already states the stage; the note only adds something when the estimate is uncertain.
                      eta.confidence === "high" ? null : eta.note,
                    ].filter(Boolean).join(" · ")}
                  </p>
                )}
                {o.payment_status === "PENDING" && o.status === "PLACED" && (
                  <Button className="mt-3 w-full" size="lg" onClick={pay} disabled={busy === "pay"}>
                    {busy === "pay" ? <Loader2 className="size-4 animate-spin" /> : <CreditCard className="size-4" />} Pay {money(o.total)} (mock provider)
                  </Button>
                )}
              </div>

              {o.rider && !terminal && (
                <div className="flex items-center gap-3 border-b px-5 py-3.5">
                  <span className="flex size-10 items-center justify-center rounded-full bg-brand-soft text-brand"><Bike className="size-5" /></span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{o.rider.name}</p>
                    <p className={cn("tnum flex items-center gap-1 text-xs", stale ? "text-warning" : "text-muted-foreground")}>
                      {stale && <WifiOff className="size-3" />}
                      {lastPing ? `Location updated ${ago(new Date(lastPing).toISOString(), now)}` : "Waiting for first location"}
                      {stale && " · position may be outdated"}
                    </p>
                  </div>
                </div>
              )}

              <div className="border-b px-5 py-4">
                <OrderProgress order={o} />
              </div>

              <div className="border-b px-5 py-4">
                <div className="mb-2 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">{o.restaurant.name}</h2>
                  <span className="text-xs text-muted-foreground">{o.restaurant.address}</span>
                </div>
                <ul className="space-y-1 text-sm">
                  {o.items?.map((i: any) => (
                    <li key={i.id} className="flex justify-between"><span><span className="tnum text-muted-foreground">{i.quantity}×</span> {i.name}</span><span className="tnum">{money(i.unit_price * i.quantity)}</span></li>
                  ))}
                </ul>
                <div className="tnum mt-2 space-y-0.5 border-t pt-2 text-sm">
                  <div className="flex justify-between text-muted-foreground"><span>Delivery fee</span><span>{money(o.delivery_fee)}</span></div>
                  <div className="flex justify-between font-semibold"><span>Total</span><span>{money(o.total)}</span></div>
                  <div className="flex justify-between text-xs text-muted-foreground"><span>Payment</span><StatusPill status={o.payment_status} /></div>
                </div>
                {o.dropoff.address && <p className="mt-2 text-xs text-muted-foreground">Delivering to {o.dropoff.address}</p>}
              </div>

              <div className="border-b">
                <button onClick={() => setChatOpen((v) => !v)} aria-expanded={chatOpen} className="flex w-full items-center justify-between px-5 py-3 text-sm font-semibold hover:bg-muted/40">
                  <span className="inline-flex items-center gap-2"><MessageCircle className="size-4 text-brand" /> Help with this order</span>
                  <span className="text-xs font-normal text-muted-foreground">{chatOpen ? "Hide" : "Ask support"}</span>
                </button>
                {chatOpen && <SupportChat token={token} orderId={id} compact className="border-t" />}
              </div>

              {canCancel && (
                <div className="px-5 py-4">
                  <Button variant="outline" className="w-full text-destructive" onClick={() => setCancelOpen(true)}>Cancel order</Button>
                  <p className="mt-1.5 text-center text-xs text-muted-foreground">You can cancel until the kitchen marks the food ready.</p>
                </div>
              )}
            </>
          )}
        </section>
      </main>

      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel this order?</DialogTitle>
            <DialogDescription>
              {o?.payment_status === "PAID" ? `Your payment of ${money(o?.total)} will be marked for refund.` : "No payment has been taken."} This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Keep order</DialogClose>
            <Button variant="destructive" onClick={cancel} disabled={busy === "cancel"}>
              {busy === "cancel" ? <Loader2 className="size-4 animate-spin" /> : <CircleAlert className="size-4" />} Cancel order
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </CustomerShell>
  );
}
