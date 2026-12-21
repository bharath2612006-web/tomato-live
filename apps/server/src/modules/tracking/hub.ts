import { createRedis } from '../../lib/redis';
import { logger } from '../../lib/logger';

type Listener = (msg: string) => void;

/**
 * One Redis subscriber connection per process, fanned out in memory to SSE
 * connections. Channels are subscribed on first listener and dropped on last.
 */
class Hub {
  private sub = createRedis('sub');
  private listeners = new Map<string, Set<Listener>>();

  constructor() {
    this.sub.on('message', (ch: string, msg: string) => {
      const set = this.listeners.get(ch);
      if (!set) return;
      for (const fn of set) {
        try { fn(msg); } catch (err) { logger.warn({ err }, 'listener failed'); }
      }
    });
    // After a Redis restart ioredis resubscribes automatically (autoResubscribe).
  }

  async subscribe(ch: string, fn: Listener) {
    let set = this.listeners.get(ch);
    if (!set) {
      set = new Set();
      this.listeners.set(ch, set);
      await this.sub.subscribe(ch);
    }
    set.add(fn);
    return async () => {
      const s = this.listeners.get(ch);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) {
        this.listeners.delete(ch);
        await this.sub.unsubscribe(ch).catch(() => undefined);
      }
    };
  }

  get channelCount() { return this.listeners.size; }
}

let hub: Hub | undefined;
export const getHub = () => (hub ??= new Hub());
