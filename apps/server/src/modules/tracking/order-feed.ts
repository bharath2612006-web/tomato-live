/**
 * One live message about an order.
 * seq: the event's outbox id. All events of an order are written under that order's row lock, so a higher seq is
 * always a later change, whichever process published it.
 * order_seq, fix: for positions and ETAs, the newest event and the rider position they were computed from.
 */
export type Wire = { id?: string; seq?: number; order_seq?: number; fix?: number; event: string; data: unknown };

export type Snapshot = { seq: number; fix: number; status: string; data: { order: { id: string } } };

const RIDER_CHANGED = new Set(['rider_assigned', 'rider_unassigned']);
const STAGE_CHANGED = new Set([...RIDER_CHANGED, 'order_status']);
const END: Record<string, string> = { DELIVERED: 'order_delivered', CANCELLED: 'order_cancelled' };
const ENDS = new Set(Object.values(END));

type Version = { seq: number; fix: number };
const older = (a: Version, b: Version) => a.seq < b.seq || (a.seq === b.seq && a.fix < b.fix);

/** What one viewer of an order is sent: every change once and in order, no position or ETA older than the last, nothing after the end. */
export class OrderFeed {
  private seq = 0;         // newest event sent, or included in the snapshot
  private stage = 0;       // newest event that changed the stage: ETAs computed before it are void
  private rider = 0;       // newest event that changed the rider: positions from before it are not theirs
  private position = 0;
  private derived = new Map<string, Version>(); // eta_updated, route_updated
  finished = false;

  constructor(private send: (w: Wire) => void) {}

  /** Missed events first, then the snapshot, then what arrived live meanwhile. Can be called again to catch up after a gap. */
  start(snap: Snapshot, missed: Wire[], live: Wire[], lastSeen?: number) {
    if (this.finished) return;
    if (lastSeen != null) {
      this.seq = lastSeen;
      for (const w of missed) if (w.seq != null && w.seq <= snap.seq) this.push(w);
    }
    const at = { seq: snap.seq, id: snap.seq ? String(snap.seq) : undefined };
    this.send({ ...at, event: 'snapshot', data: snap.data });
    this.seq = lastSeen == null ? Math.max(this.seq, snap.seq) : snap.seq;
    this.stage = this.rider = snap.seq;
    this.position = snap.fix;
    this.derived.clear();
    for (const event of ['eta_updated', 'route_updated']) this.derived.set(event, { seq: snap.seq, fix: snap.fix });
    const end = END[snap.status];
    if (end && !this.finished) {
      this.finished = true;
      this.send({ ...at, event: end, data: { order_id: snap.data.order.id, status: snap.status } });
    }
    for (const w of live) this.push(w);
  }

  push(w: Wire) {
    if (this.finished) return;
    if (w.seq != null) {
      if (w.seq <= this.seq) return;
      this.seq = w.seq;
      if (STAGE_CHANGED.has(w.event)) this.stage = w.seq;
      if (RIDER_CHANGED.has(w.event)) { this.rider = w.seq; this.position = 0; }
      if (ENDS.has(w.event)) this.finished = true;
      return this.send({ ...w, id: String(w.seq) });
    }
    if (w.order_seq != null && w.fix != null) {
      if (w.event === 'rider_location') {
        if (w.order_seq < this.rider || w.fix <= this.position) return;
        this.position = w.fix;
      } else {
        const mine = { seq: w.order_seq, fix: w.fix }, last = this.derived.get(w.event);
        if (w.order_seq < this.stage || (last && older(mine, last))) return;
        this.derived.set(w.event, mine);
      }
    }
    this.send(w);
  }
}
