import { createRedis } from '../../lib/redis';
import { logger } from '../../lib/logger';
import type { SseConn } from './sse';

type Listener = (msg: string) => void;

/**
 * One Redis subscriber connection per process, fanned out in memory to SSE
 * connections. Channels are subscribed on first listener and dropped on last.
 */
export class Hub {
  private sub = createRedis('sub', { subscriber: true });
  private channels = new Map<string, { listeners: Set<Listener>; subscribed: Promise<unknown> }>();

  constructor() {
    this.sub.on('message', (ch: string, msg: string) => {
      for (const fn of this.channels.get(ch)?.listeners ?? []) {
        try { fn(msg); } catch (err) { logger.warn({ err }, 'listener failed'); }
      }
    });
    // After a Redis restart ioredis resubscribes automatically (autoResubscribe).
  }

  async subscribe(ch: string, fn: Listener) {
    let c = this.channels.get(ch);
    if (!c) this.channels.set(ch, c = { listeners: new Set(), subscribed: this.sub.subscribe(ch) });
    const mine = c;
    mine.listeners.add(fn);
    try {
      await mine.subscribed; // shared, so nobody is told they are listening before Redis has confirmed it
    } catch (err) {
      if (this.channels.get(ch) === mine) this.channels.delete(ch); // the next viewer tries again
      throw err;
    }
    return async () => {
      mine.listeners.delete(fn);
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
export async function listen(sse: SseConn, ch: string, fn: Listener) {
  try {
    const stop = await getHub().subscribe(ch, fn);
    sse.onClose(() => { void stop(); });
    return true;
  } catch (err) {
    logger.warn({ err, channel: ch }, 'subscription failed; closing the stream');
    sse.close();
    return false;
  }
}
