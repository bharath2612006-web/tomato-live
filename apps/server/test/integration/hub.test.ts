import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { redis } from '../../src/lib/redis';
import { Hub } from '../../src/modules/tracking/hub';

const hubs: Hub[] = [];
const newHub = () => { const h = new Hub(); hubs.push(h); return h; };
afterAll(() => { for (const h of hubs) h.close(); });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('live event hub', () => {
  it('serves viewers who connect while the API is still connecting to Redis', async () => {
    const failed: string[] = [];
    for (let round = 0; round < 6; round++) {
      await Promise.all(Array.from({ length: 25 }, async (_, i) => {
        const hub = newHub();
        const chans = [randomUUID(), randomUUID()], got: string[] = [];
        await wait(i % 10);
        await Promise.all(chans.map((ch, n) => wait(n).then(() => hub.subscribe(ch, (m) => got.push(m))).catch((e) => failed.push(e.message))));
        await Promise.all(chans.map((ch) => redis.publish(ch, ch)));
        await wait(60);
        if (got.length !== 2) failed.push(`received ${got.length} of 2`);
      }));
    }
    expect(failed).toEqual([]);
  });

  it('subscribes again after a failed subscription, instead of leaving later viewers silent', async () => {
    const hub = newHub(), ch = randomUUID(), got: string[] = [];
    vi.spyOn((hub as any).sub, 'subscribe').mockRejectedValueOnce(new Error('connection lost'));
    const both = await Promise.allSettled([hub.subscribe(ch, () => undefined), hub.subscribe(ch, () => undefined)]);
    expect(both.map((x) => x.status)).toEqual(['rejected', 'rejected']); // the second shares the first's fate, and is told
    await hub.subscribe(ch, (m) => got.push(m));
    await redis.publish(ch, 'hello');
    await vi.waitFor(() => expect(got).toEqual(['hello']));
  });
});
