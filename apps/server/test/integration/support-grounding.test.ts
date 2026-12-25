import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

/** A scripted model: `say` is its final text, `calls` the tools it asks for first; `raw` replaces the whole reply. */
type Call = { name: string; args?: string };
let script: { calls?: Call[]; say?: unknown; raw?: (res: ServerResponse) => void } = {};
let server: Server;
let lastMessages: unknown[] = [];
let h: typeof import('../helpers');
let pool: typeof import('../../src/db/pool').pool;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (script.raw) return script.raw(res);
      lastMessages = JSON.parse(body).messages;
      const used = JSON.parse(body).messages.some((m: any) => m.role === 'tool');
      const message = used || !script.calls?.length
        ? { content: script.say ?? 'Here you go.' }
        : { content: null, tool_calls: script.calls.map((c, i) => ({ id: `c${i}`, type: 'function', function: { name: c.name, arguments: c.args ?? '{}' } })) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.LLM_PROVIDER = 'openai';
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.LLM_API_KEY = 'test-key';
  h = await import('../helpers');
  pool = (await import('../../src/db/pool')).pool;
});
afterAll(() => server.close());
beforeEach(() => { script = {}; });

type Actor = { id: string; token: string };
const ask = async (c: Actor, question: string, extra: object = {}) => {
  const r = await h.api('POST', '/api/support/ask', { token: c.token, body: { question, ...extra } });
  expect([r.status, r.body.error]).toEqual([200, undefined]);
  return r.body;
};
const step = async (o: { id: string }, by: Actor, status: string) => h.expectStatus(await h.api('POST', `/api/orders/${o.id}/status`, { token: by.token, body: { status } }), 200);
const STATUS_CALL: Call[] = [{ name: 'get_order_status' }];

describe('what the model writes never reaches the customer', () => {
  const FALSE_DELIVERY = [
    'Your food is already on your doorstep.',
    'The courier handed your meal to you.',
    'Your food has reached your home.',
    'Enjoy the biryani while it is hot!',             // matches no pattern anyone would write
    'Everything is wrapped up on our side, bon appetit.',
    'We gave you a 50% voucher for the trouble.',
  ];
  it.each(FALSE_DELIVERY)('order PLACED, model says "%s"', async (say) => {
    const a = await h.actors({ near: h.uniqueCenter() });
    await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    script = { calls: STATUS_CALL, say };
    const r = await ask(a.customers[0]!, 'Where is my order?');
    expect(r.answer).toMatch(/waiting for the restaurant to accept/);
    expect(r.answer).not.toMatch(/doorstep|handed|home|enjoy|appetit|voucher/i);
    expect(r.facts.status).toBe('PLACED');
  });

  it('the checker itself also refuses the three reported sentences', async () => {
    const { validateAnswer } = await import('../../src/modules/support/grounding');
    for (const s of FALSE_DELIVERY.slice(0, 3)) for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP']) expect([s, status, validateAnswer(s, { status }).passed]).toEqual([s, status, false]);
    expect(validateAnswer('The courier handed your meal to you.', { status: 'DELIVERED' }).passed).toBe(true);
  });

  it('every stage of an order is described by its own status, whatever the model claims', async () => {
    const a = await h.actors({ riders: 1, near: h.uniqueCenter(), radius_m: 300 });
    const [c] = a.customers, [rs] = a.restaurants, [r] = a.riders;
    script = { calls: STATUS_CALL, say: 'It was dropped at your door, and your money is back.' };
    const o = await h.placeOrder(c!.token, rs!.id);
    const check = async (status: string, text: RegExp) => {
      const x = await ask(c!, 'Where is it?');
      expect([x.facts.status, x.answer]).toEqual([status, expect.stringMatching(text)]);
      if (status !== 'DELIVERED') expect(x.answer).not.toMatch(/delivered|door|money|refund/i);
    };
    await check('PLACED', /placed/);
    h.expectStatus(await h.pay(o.id, o.total), 200);
    await step(o, rs!, 'ACCEPTED'); await check('ACCEPTED', /accepted/);
    await step(o, rs!, 'READY'); await check('READY', /ready.*assigning/);
    const d = await h.dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    h.expectStatus(await h.api('POST', `/api/riders/${r!.id}/offers/${d.offer_id}/accept`, { token: r!.token }), 200);
    await check('READY', /ready.*rider has been assigned/);
    await step(o, r!, 'PICKED_UP'); await check('PICKED_UP', /picked up/);
    await step(o, r!, 'DELIVERED'); await check('DELIVERED', /delivered/);
    const o2 = await h.placeOrder(c!.token, rs!.id);
    await step(o2, c!, 'CANCELLED');
    const x = await ask(c!, 'And this one?', { order_id: o2.id });
    expect([x.facts.status, x.answer]).toEqual(['CANCELLED', expect.stringMatching(/cancelled/)]);
  });
});

describe('one answer is about one order', () => {
  async function two() {
    const a = await h.actors({ near: h.uniqueCenter() });
    const [c] = a.customers, [rs] = a.restaurants;
    const paid = await h.placeOrder(c!.token, rs!.id);
    h.expectStatus(await h.pay(paid.id, paid.total), 200);
    const latest = await h.placeOrder(c!.token, rs!.id);
    return { c: c!, paid, latest };
  }

  it('the model cannot mix in another order of the same customer', async () => {
    const { c, paid, latest } = await two();
    script = { calls: [{ name: 'get_order_status' }, { name: 'get_payment_status', args: JSON.stringify({ order_id: paid.id }) }], say: 'Your payment succeeded.' };
    const r = await ask(c, 'Has my payment gone through?');
    expect(r.order_id).toBe(latest.id);
    expect(r.facts.payment_status).not.toBe('PAID');
    expect(r.answer).not.toMatch(/succeeded/);
  });

  it('an order named in the question is the one answered about', async () => {
    const { c, paid } = await two();
    script = { calls: [{ name: 'get_payment_status' }] };
    const r = await ask(c, `Did you get the money for ${paid.id.toUpperCase()}?`);
    expect(r).toMatchObject({ order_id: paid.id, facts: { payment_status: 'PAID' }, mode: 'llm' });
    expect(r.answer).toMatch(/succeeded/);
  });

  it('naming an order that is not theirs gets "cannot find", even if the model looks up their own instead', async () => {
    const { c } = await two();
    const other = await two();
    for (const id of [other.paid.id, randomUUID()]) {
      script = { calls: STATUS_CALL, say: 'Your order was placed.' };
      const r = await ask(c, `Where is order ${id}?`);
      expect(r.answer).toMatch(/cannot find that order/);
      expect(r.facts.status).toBeUndefined();
    }
  });

  it('several orders are answered from the order list, each with its own status', async () => {
    const { c, latest } = await two();
    await step(latest, c, 'CANCELLED');
    script = { calls: [{ name: 'list_my_orders' }], say: 'All of them were delivered.' };
    const r = await ask(c, 'What is happening with my orders?');
    expect(r.answer).toMatch(/placed/i);
    expect(r.answer).toMatch(/cancelled/i);
    expect(r.answer).not.toMatch(/delivered/i);
    script = { raw: (res) => { res.statusCode = 500; res.end(); } };
    expect((await ask(c, 'Show me all my orders')).tool_calls.map((t: any) => t.name)).toContain('list_my_orders');
  });
});

describe('questions beyond the order data', () => {
  it('the model names the topic, in whatever words it was asked, and the server writes the answer', async () => {
    const a = await h.actors({ near: h.uniqueCenter() });
    await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    script = { calls: [{ name: 'get_help_info', args: '{"topic":"change_address"}' }, { name: 'get_cancellation_eligibility' }], say: 'I moved it to your new flat.' };
    const r = await ask(a.customers[0]!, 'I moved out last week, bring it to the new flat');
    expect(r).toMatchObject({ mode: 'llm', facts: { can_cancel: true } });
    expect(r.answer).toMatch(/address can't be changed.*still cancel/i);
    expect(r.answer).not.toMatch(/new flat/);
  });

  it('a topic that does not exist is a failed tool call, not an answer', async () => {
    const a = await h.actors({ near: h.uniqueCenter() });
    await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    for (const args of ['{"topic":"free_voucher"}', '{}', '{"topic":"refund","order_id":"x"}']) {
      script = { calls: [{ name: 'get_help_info', args }], say: 'You get a voucher.' };
      const r = await ask(a.customers[0]!, 'Where is my order?');
      expect(r).toMatchObject({ mode: 'deterministic', facts: { status: 'PLACED' }, fallback_reason: expect.stringMatching(/unusable tool calls/) });
    }
  });
});

describe('a model that misbehaves', () => {
  it.each([
    ['broken JSON arguments', [{ name: 'get_order_status', args: '{"order_id": ' }]],
    ['an order id that is not an id', [{ name: 'get_order_status', args: '{"order_id": "latest"}' }]],
    ['a number for an id', [{ name: 'get_order_status', args: '{"order_id": 7}' }]],
    ['arguments nobody defined', [{ name: 'get_order_status', args: '{"customer_id": "someone"}' }]],
    ['an invented order id', [{ name: 'get_order_status', args: `{"order_id": "${'a'.repeat(8)}-aaaa-4aaa-8aaa-${'a'.repeat(12)}"}` }]],
    ['a tool that does not exist', [{ name: 'cancel_order' }]],
  ])('%s: the customer still gets the verified answer', async (_n, calls) => {
    const a = await h.actors({ near: h.uniqueCenter() });
    const o = await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    script = { calls: calls as Call[], say: 'Done, your order was cancelled.' };
    const r = await ask(a.customers[0]!, 'Where is my order?');
    expect(r).toMatchObject({ mode: 'deterministic', order_id: o.id, facts: { status: 'PLACED' }, fallback_reason: expect.any(String) });
    expect(r.answer).toMatch(/waiting for the restaurant/);
    expect((await pool.query(`select status from orders where id=$1`, [o.id])).rows[0].status).toBe('PLACED');
  });

  it.each<[string, (res: ServerResponse) => void]>([
    ['not JSON', (res) => res.end('<html>')],
    ['no choices', (res) => res.end('{"choices":[]}')],
    ['content of the wrong type', (res) => res.end('{"choices":[{"message":{"content":[{"text":"Delivered"}]}}]}')],
    ['tool calls of the wrong type', (res) => res.end('{"choices":[{"message":{"content":null,"tool_calls":[{"id":"x"}]}}]}')],
    ['a dropped connection', (res) => { res.destroy(); }],
  ])('unusable reply (%s) falls back with a reason', async (_n, raw) => {
    const a = await h.actors({ near: h.uniqueCenter() });
    await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    script = { raw };
    expect(await ask(a.customers[0]!, 'Where is my order?')).toMatchObject({ mode: 'deterministic', facts: { status: 'PLACED' }, fallback_reason: expect.stringMatching(/LLM provider error/) });
  });
});

describe('riders', () => {
  it('an assigned rider is not said to be moving, and an unreachable one gives no arrival time', async () => {
    const a = await h.actors({ riders: 1, near: h.uniqueCenter(), radius_m: 300 });
    const [c] = a.customers, [r] = a.riders;
    const o = await h.readyOrder(c!, a.restaurants[0]!);
    const d = await h.dispatch(o.id);
    if (d.result !== 'offered') throw new Error('no offer');
    h.expectStatus(await h.api('POST', `/api/riders/${r!.id}/offers/${d.offer_id}/accept`, { token: r!.token }), 200);
    const calls = ['get_order_status', 'get_rider_location', 'get_delivery_eta', 'get_delay_reason'].map((name) => ({ name }));
    script = { calls, say: 'They are racing towards you.' };
    const x = await ask(c!, 'Where is my rider?');
    expect(x.answer).toMatch(/rider has been assigned/);
    expect(x.answer).not.toMatch(/heading|on (?:the|its|their) way|moving|racing|driving/i);
    await pool.query(`update rider_locations set last_seen = now() - interval '5 minutes', position_at = now() - interval '5 minutes' where rider_id=$1`, [r!.id]);
    const y = await ask(c!, 'Where is my rider?');
    expect(y.answer).toMatch(/was .* km from you .*5 min ago/);
    expect(y.answer).toMatch(/No reliable ETA/);
    expect(y.facts.eta_minutes).toBeNull();
    expect(y.facts.delay_category).toBe('RIDER_OFFLINE');
  });
});

describe('general questions, where the model may use its own words', () => {
  const GENERAL: Call[] = [{ name: 'get_help_info', args: '{"topic":"general"}' }];
  const customer = async () => {
    const a = await h.actors({ near: h.uniqueCenter() });
    await h.placeOrder(a.customers[0]!.token, a.restaurants[0]!.id);
    return a.customers[0]!;
  };

  it('a question that has nothing to do with orders is answered by the model', async () => {
    script = { calls: GENERAL, say: 'Paris is the capital of France.' };
    const r = await ask(await customer(), 'What is the capital of France?');
    expect(r).toMatchObject({ mode: 'llm', answer: 'Paris is the capital of France.', facts: {}, validation: { passed: true } });
  });

  it('its words are not shown when they touch an order, money, contact details or a promise', async () => {
    const c = await customer();
    for (const say of [
      'Your order was delivered.', 'The rider is almost there.', 'You will get a voucher.', 'I refunded you.', 'It costs ₹200.', 'It is free of charge for you.',
      'Call 98765 43210.', 'See https://example.com for more.', 'Write to help@example.com.', 'It arrives in 5 minutes.', 'x'.repeat(601), '',
    ]) {
      script = { calls: GENERAL, say };
      const r = await ask(c, 'What is the capital of France?');
      expect([say, r.mode, r.answer]).toEqual([say, 'deterministic', expect.stringMatching(/only help with/)]);
    }
  });

  it('a question about the order never gets the model\'s own words, even if the model calls it general', async () => {
    const c = await customer();
    for (const q of ['Where is my order?', 'why is it so late', 'is my food here yet?']) {
      script = { calls: GENERAL, say: 'Enjoy the biryani while it is hot!' };
      const r = await ask(c, q);
      expect(r.answer).not.toMatch(/biryani/);
      expect([q, r.mode, r.facts.status]).toEqual([q, 'deterministic', 'PLACED']);
    }
  });

  it('the model sees the last questions of the same conversation, and nobody else\'s', async () => {
    const c = await customer(), other = await customer();
    script = { calls: STATUS_CALL };
    await ask(other, 'A private question of another customer');
    await ask(c, 'Where is my order?');
    await ask(c, 'and why?');
    const seen = JSON.stringify(lastMessages);
    expect(seen).toMatch(/Where is my order\?/);
    expect(seen).toMatch(/waiting for the restaurant to accept/);
    expect(seen).not.toMatch(/private question/);
  });

  it('after the daily number of model questions, rules answer', async () => {
    const { config } = await import('../../src/config');
    const before = config.LLM_DAILY_LIMIT;
    const c = await customer();
    script = { calls: STATUS_CALL };
    expect((await ask(c, 'Where is my order?')).mode).toBe('llm');
    config.LLM_DAILY_LIMIT = 1;
    try {
      expect(await ask(c, 'Where is my order?')).toMatchObject({ mode: 'deterministic', facts: { status: 'PLACED' }, fallback_reason: expect.stringMatching(/daily limit/) });
    } finally {
      config.LLM_DAILY_LIMIT = before;
    }
  });
});
