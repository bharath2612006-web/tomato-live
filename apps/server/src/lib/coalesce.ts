/**
 * Runs `work` for the newest value of each key, with bounded concurrency.
 * Values pushed while a key is waiting are merged (default: newest wins); a value pushed while its
 * key is being processed is processed afterwards, so the last state is never lost and the
 * backlog can never exceed the number of distinct keys.
 */
export class Coalescer<K, V> {
  private pending = new Map<K, V>();
  private running = new Set<K>();
  private active = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(private opts: {
    concurrency: number;
    batchSize: number;
    work: (batch: Array<[K, V]>) => Promise<void>;
    merge?: (older: V, newer: V) => V;
    onError: (err: unknown, batch: Array<[K, V]>) => void;
  }) {}

  push(key: K, value: V) {
    const older = this.pending.get(key);
    this.pending.set(key, older !== undefined && this.opts.merge ? this.opts.merge(older, value) : value);
    this.pump();
  }

  /** A newer value for this key is waiting, so the result being computed is already out of date. */
  superseded(key: K) { return this.pending.has(key); }

  get size() { return this.pending.size; }

  /** Resolves once nothing is pending or running. */
  idle() {
    if (!this.active && !this.pending.size) return Promise.resolve();
    return new Promise<void>((r) => this.idleWaiters.push(r));
  }

  private pump() {
    while (this.active < this.opts.concurrency) {
      const batch: Array<[K, V]> = [];
      for (const [k, v] of this.pending) {
        if (this.running.has(k)) continue; // one at a time per key keeps its updates in order
        batch.push([k, v]);
        if (batch.length >= this.opts.batchSize) break;
      }
      if (!batch.length) break;
      for (const [k] of batch) { this.pending.delete(k); this.running.add(k); }
      this.active++;
      // Start on the next tick so values pushed in the same turn share a batch.
      void new Promise((r) => setImmediate(r))
        .then(() => this.opts.work(batch))
        .catch((err) => this.opts.onError(err, batch))
        .finally(() => {
          this.active--;
          for (const [k] of batch) this.running.delete(k);
          this.pump();
          if (!this.active && !this.pending.size) this.idleWaiters.splice(0).forEach((r) => r());
        });
    }
  }
}
