"use client";

import { useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { Bike, ChefHat, CircleDollarSign, Clock, Loader2, PackageCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SimpleHeader } from "@/components/shell/simple-header";
import { ErrorState, LiveDot, StatusPill } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type ApiError } from "@/lib/api";
import { money, shortId, shortTime } from "@/lib/format";
import { useRoleSession } from "@/lib/session";
import { useEventStream } from "@/lib/sse";
import { cn } from "@/lib/utils";

type Order = any;
const mins = (from: string | null, now: number) => (from ? (now - new Date(from).getTime()) / 60000 : 0);
const mmss = (m: number) => `${Math.floor(m)}:${String(Math.floor((m % 1) * 60)).padStart(2, "0")}`;

export default function Kitchen() {
  const { session } = useRoleSession("RESTAURANT");
  const token = session!.token;
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<Order | null>(null);
  const active = useQuery({ queryKey: ["kitchen-active"], queryFn: () => api("/api/orders?active=true&limit=200", { token }), refetchInterval: 15_000 });
  const done = useQuery({ queryKey: ["kitchen-done"], queryFn: () => api("/api/orders?status=DELIVERED,CANCELLED&limit=12", { token }), refetchInterval: 30_000 });
  const status = useEventStream("/api/events/stream", token, (m) => {
    if (m.event === "heartbeat" || m.event === "ready") return;
    if (m.event === "order_created") toast.message("New order", { description: `#${shortId(m.data.order_id)}` });
    void active.refetch();
    if (m.event === "order_delivered" || m.event === "order_cancelled") void done.refetch();
  });
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  async function move(o: Order, to: string, reason?: string) {
    setBusy(o.id + to);
    try {
      await api(`/api/orders/${o.id}/status`, { token, body: { status: to, ...(reason ? { reason } : {}) } });
      await active.refetch();
      if (to === "CANCELLED") { setCancelling(null); void done.refetch(); }
    } catch (e) {
      const err = e as ApiError;
      toast.error(err.message, { description: err.code });
    } finally {
      setBusy(null);
    }
  }

  const orders: Order[] = active.data?.orders ?? [];
  const cols: Array<{ id: string; title: string; icon: React.ComponentType<{ className?: string }>; items: Order[]; hint: string }> = [
    { id: "new", title: "New", icon: CircleDollarSign, items: orders.filter((o) => o.status === "PLACED"), hint: "Accept once payment is verified" },
    { id: "prep", title: "Preparing", icon: ChefHat, items: orders.filter((o) => o.status === "ACCEPTED"), hint: "Mark ready to dispatch a rider" },
    { id: "wait", title: "Waiting for rider", icon: Clock, items: orders.filter((o) => o.status === "READY" && !o.rider_id), hint: "Dispatch is offering to nearby riders" },
    { id: "assigned", title: "Rider on the way", icon: Bike, items: orders.filter((o) => o.status === "READY" && o.rider_id), hint: "Hand over when the rider arrives" },
    { id: "out", title: "Picked up", icon: PackageCheck, items: orders.filter((o) => o.status === "PICKED_UP"), hint: "Out for delivery" },
  ];

  return (
    <div className="flex h-svh flex-col bg-background">
      <SimpleHeader title={<span>Kitchen <span className="font-normal text-muted-foreground">· {session!.user.name}</span></span>} status={<LiveDot status={status} />} />
      {active.error ? <ErrorState error={active.error} onRetry={() => active.refetch()} /> : (
        <div className="grid min-h-0 flex-1 grid-cols-[repeat(5,minmax(208px,1fr))_200px] gap-px overflow-x-auto bg-border">
          {cols.map((c) => (
            <section key={c.id} className="flex min-h-0 flex-col bg-background" aria-labelledby={`col-${c.id}`}>
              <div className="flex h-11 shrink-0 items-center gap-2 border-b bg-card px-3">
                <c.icon className="size-4 text-muted-foreground" />
                <h2 id={`col-${c.id}`} className="text-sm font-semibold">{c.title}</h2>
                <span className="tnum ml-auto rounded-md bg-muted px-1.5 text-xs font-medium">{c.items.length}</span>
              </div>
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2 scrollbar-thin">
                {active.isLoading && <Skeleton className="h-28 rounded-lg" />}
                {!active.isLoading && c.items.length === 0 && <p className="px-2 py-6 text-center text-xs text-muted-foreground">{c.hint}</p>}
                <AnimatePresence initial={false}>
                  {c.items.map((o) => {
                    const paid = o.payment_status === "PAID";
                    const prepElapsed = mins(o.accepted_at, now);
                    const waitNew = mins(o.paid_at ?? o.created_at, now);
                    const late = (o.status === "ACCEPTED" && prepElapsed > o.restaurant.prep_minutes) || (o.status === "PLACED" && paid && waitNew > 5);
                    return (
                      <motion.article
                        key={o.id}
                        layout
                        initial={{ opacity: 0, scale: 0.98 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.98 }}
                        transition={{ duration: 0.15 }}
                        className={cn("rounded-lg border bg-card p-3", late && "border-warning/60 ring-1 ring-warning/30")}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-semibold">#{shortId(o.id)}</span>
                          <span className="tnum text-xs text-muted-foreground">{shortTime(o.created_at)}</span>
                        </div>
                        <ul className="mt-1.5 space-y-0.5 text-sm">
                          {o.items?.map((i: any) => <li key={i.id}><span className="tnum font-semibold">{i.quantity}×</span> {i.name}</li>)}
                        </ul>
                        <div className="tnum mt-2 flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">{o.customer?.name} · {money(o.total)}</span>
                          {o.status === "PLACED" && <StatusPill status={o.payment_status}>{paid ? "Paid" : o.payment_status === "FAILED" ? "Payment failed" : "Awaiting payment"}</StatusPill>}
                          {o.status === "ACCEPTED" && (
                            <span className={cn("font-medium", late ? "text-warning" : "text-muted-foreground")}>{mmss(prepElapsed)} / {o.restaurant.prep_minutes}:00</span>
                          )}
                          {o.status === "READY" && !o.rider_id && <span className="text-muted-foreground">{o.dispatch_attempts} attempt{o.dispatch_attempts === 1 ? "" : "s"}</span>}
                          {o.rider && <span className="inline-flex items-center gap-1 font-medium"><Bike className="size-3.5" /> {o.rider.name}</span>}
                        </div>
                        {o.status === "ACCEPTED" && (
                          <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                            <div className={cn("h-full rounded-full transition-[width] duration-1000", late ? "bg-warning" : "bg-success")} style={{ width: `${Math.min(100, (prepElapsed / o.restaurant.prep_minutes) * 100)}%` }} />
                          </div>
                        )}
                        {(o.status === "PLACED" || o.status === "ACCEPTED") && (
                          <div className="mt-2.5 flex gap-1.5">
                            {o.status === "PLACED" ? (
                              <Button size="sm" variant={paid ? "default" : "secondary"} className="flex-1" disabled={!paid || busy === o.id + "ACCEPTED"} onClick={() => move(o, "ACCEPTED")} title={paid ? undefined : "Orders can only be accepted after payment is verified"}>
                                {busy === o.id + "ACCEPTED" && <Loader2 className="size-3.5 animate-spin" />} {paid ? "Accept" : "Waiting for payment"}
                              </Button>
                            ) : (
                              <Button size="sm" className="flex-1" disabled={busy === o.id + "READY"} onClick={() => move(o, "READY")}>
                                {busy === o.id + "READY" && <Loader2 className="size-3.5 animate-spin" />} Mark ready
                              </Button>
                            )}
                            <Button size="sm" variant="outline" onClick={() => setCancelling(o)} aria-label={`Cancel order ${shortId(o.id)}`}><X className="size-3.5" /></Button>
                          </div>
                        )}
                        {o.status === "READY" && !o.rider_id && (
                          <div className="mt-2 flex justify-end">
                            <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setCancelling(o)}>Cancel</Button>
                          </div>
                        )}
                      </motion.article>
                    );
                  })}
                </AnimatePresence>
              </div>
            </section>
          ))}
          <section className="flex min-h-0 flex-col bg-background" aria-labelledby="col-done">
            <div className="flex h-11 shrink-0 items-center gap-2 border-b bg-card px-3">
              <h2 id="col-done" className="text-sm font-semibold">Recently completed</h2>
            </div>
            <ul className="min-h-0 flex-1 divide-y overflow-y-auto scrollbar-thin">
              {(done.data?.orders ?? []).map((o: Order) => (
                <li key={o.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="min-w-0">
                    <span className="block font-mono">#{shortId(o.id)}</span>
                    <span className="block whitespace-nowrap tnum text-muted-foreground">{shortTime(o.delivered_at ?? o.cancelled_at)}</span>
                  </span>
                  <StatusPill status={o.status} />
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}

      <Dialog open={!!cancelling} onOpenChange={(v) => !v && setCancelling(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel order #{shortId(cancelling?.id)}?</DialogTitle>
            <DialogDescription>The customer is notified immediately{cancelling?.payment_status === "PAID" ? " and the payment is marked for refund" : ""}. Restaurants can cancel until the order is picked up by a rider.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Keep order</DialogClose>
            <Button variant="destructive" disabled={busy === cancelling?.id + "CANCELLED"} onClick={() => move(cancelling, "CANCELLED", "Cancelled by restaurant")}>Cancel order</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
