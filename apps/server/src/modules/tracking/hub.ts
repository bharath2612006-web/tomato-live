import { createRedis } from '../../lib/redis';
import { logger } from '../../lib/logger';
import type { SseConn } from './sse';

type Listener = (msg: string) => void;
type Entry = { fn: Listener; onGap?: () => void };

/**
 * One Redis subscriber connection per process, fanned out in memory to SSE
 * connections. Channels are subscribed on first listener and dropped on last.
 */
export class Hub {
  private sub = createRedis('sub', { subscriber: true });
  private channels = new Map<string, { listeners: Set<Entry>; subscribed: Promise<unknown> }>();

  constructor() {
    this.sub.on('message', (ch: string, msg: string) => {
      for (const { fn } of this.channels.get(ch)?.listeners ?? []) {
        try { fn(msg); } catch (err) { logger.warn({ err }, 'listener failed'); }
      }
    });
    // ioredis resubscribes by itself after a lost connection, but whatever was published meanwhile never arrived.
    let connected = false;
    this.sub.on('ready', () => { if (connected) void this.reportGap(); else connected = true; });
  }

  private async reportGap() {
    const all = [...this.channels.keys()];
    if (!all.length) return;
    try { await this.sub.subscribe(...all); } catch { return; } // lost again: the next connection reports it
    for (const ch of all) for (const { onGap } of this.channels.get(ch)?.listeners ?? []) onGap?.();
  }

  /** onGap: the connection was lost and is back; messages may be missing. */
  async subscribe(ch: string, fn: Listener, onGap?: () => void) {
    let c = this.channels.get(ch);
    if (!c) this.channels.set(ch, c = { listeners: new Set(), subscribed: this.sub.subscribe(ch) });
    const mine = c;
    const entry = { fn, onGap };
    mine.listeners.add(entry);
    try {
      await mine.subscribed; // shared, so nobody is told they are listening before Redis has confirmed it
    } catch (err) {
      if (this.channels.get(ch) === mine) this.channels.delete(ch); // the next viewer tries again
      throw err;
    }
    return async () => {
      mine.listeners.delete(entry);
      if (mine.listeners.size || this.channels.get(ch) !== mine) return;
      this.channels.delete(ch);
      await this.sub.unsubscribe(ch).catch(() => undefined);
    };
  }

  close() { this.sub.disconnect(); }

  get channelCount() { return this.channels.size; }
}

let hub: Hub | undefined;
export const getHub = () => (hub ??= new Hub());

/** Forward a channel to one SSE stream. If that is impossible, end the stream: clients reconnect, but would wait forever on a silent one. */
export async function listen(sse: SseConn, ch: string, fn: Listener, onGap?: () => void) {
  try {
    const stop = await getHub().subscribe(ch, fn, onGap);
    sse.onClose(() => { void stop(); });
    return true;
  } catch (err) {
    logger.warn({ err, channel: ch }, 'subscription failed; closing the stream');
    sse.close();
    return false;
  }
}
