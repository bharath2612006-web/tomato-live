import { describe, expect, it } from 'vitest';
import { Coalescer } from '../../src/lib/coalesce';
import { publishBatch, type OutboxRow } from '../../src/worker/relay';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('Coalescer', () => {
  it('processes only the newest value of a key that piled up, and never two at once per key', async () => {
    const seen: Array<[string, number]> = [];
    const active = new Map<string, number>();
    let overlap = false;
    const c = new Coalescer<string, number>({
      concurrency: 4, batchSize: 1, onError: () => undefined,
      work: async ([[k, v]]: any) => {
        active.set(k, (active.get(k) ?? 0) + 1);
        if (active.get(k)! > 1) overlap = true;
        await tick();
        seen.push([k, v]);
        active.set(k, active.get(k)! - 1);
      },
    });
    for (let i = 1; i <= 50; i++) { c.push('a', i); c.push('b', i); if (i % 10 === 0) await tick(2); }
    await c.idle();
    expect(overlap).toBe(false);
    expect(seen.filter(([k]) => k === 'a').at(-1)).toEqual(['a', 50]); // last state is never lost
    expect(seen.length).toBeLessThan(40);                              // most intermediate values were skipped
  });

  it('merges pending values and keeps going after an error', async () => {
    const seen: boolean[] = []; let errors = 0;
    const c = new Coalescer<string, boolean>({
      concurrency: 1, batchSize: 1, merge: (a, b) => a || b, onError: () => { errors++; },
      work: async ([[k, v]]: any) => { if (k === 'bad') throw new Error('x'); seen.push(v); },
    });
    c.push('bad', true); c.push('r', true); c.push('r', false);
    await c.idle();
    expect(errors).toBe(1);
    expect(seen).toEqual([true]);
  });
});

describe('outbox publishBatch', () => {
  const row = (id: number, order: string): OutboxRow => ({ id, payload: { type: 't', order_id: order, at: '', data: { id } } });

  it('keeps commit order within an order while running different orders in parallel', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(i + 1, `o${i % 6}`));
    const seen = new Map<string, number[]>();
    let active = 0, peak = 0;
    const { done, failed } = await publishBatch(rows, async (e) => {
      peak = Math.max(peak, ++active);
      await tick(Math.random() * 4);
      seen.set(e.order_id!, [...(seen.get(e.order_id!) ?? []), e.data.id]);
      active--;
    });
    expect(failed).toEqual([]);
    expect(done).toHaveLength(60);
    expect(peak).toBeGreaterThan(1);
    for (const ids of seen.values()) expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it('a failure holds back only the later events of the same order', async () => {
    const { done, failed } = await publishBatch([row(1, 'a'), row(2, 'a'), row(3, 'b'), row(4, 'a')], async (e) => { if (e.data.id === 2) throw new Error('redis down'); });
    expect(done.sort()).toEqual([1, 3]);
    expect(failed.map((f) => f.id)).toEqual([2]); // 4 stays unpublished and unattempted, so it cannot overtake 2
  });
});
