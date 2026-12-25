import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../../config';
import { AppError, overloaded } from '../../lib/errors';
import { rateLimited, shedTotal, sseConnections } from '../../lib/metrics';

const DROPPABLE = new Set(['rider_location', 'eta_updated', 'heartbeat']);
const SOFT_LIMIT = 256 * 1024;   // start dropping coalescible events
const HARD_LIMIT = 4 * 1024 * 1024; // give up on a client that stopped reading

export type SseConn = {
  send: (event: string, data: unknown, id?: string) => void;
  close: () => void;
  onClose: (fn: () => void) => void;
  closed: () => boolean;
};

// Open streams of this process, by account. A stream costs memory for as long as it is open, which a request rate cannot bound.
const openBy = new Map<string, number>();
let openTotal = 0;

function takePlace(who: string) {
  if (openTotal >= config.SSE_MAX_CONNECTIONS) {
    shedTotal.inc({ reason: 'stream_limit' });
    throw overloaded('Too many live streams are open. Retry shortly.', 5);
  }
  const mine = openBy.get(who) ?? 0;
  if (mine >= config.SSE_MAX_PER_USER) {
    rateLimited.inc({ bucket: 'streams' });
    throw new AppError(429, 'TOO_MANY_STREAMS', 'This account has too many live streams open. Close one and retry.', { limit: config.SSE_MAX_PER_USER, retry_after_seconds: 5 }, { 'retry-after': '5' });
  }
  openTotal++;
  openBy.set(who, mine + 1);
  return () => {
    openTotal--;
    const left = openBy.get(who)! - 1;
    if (left) openBy.set(who, left); else openBy.delete(who);
  };
}

/** Open an SSE response with heartbeats and backpressure handling. */
export function openSse(req: FastifyRequest, reply: FastifyReply, kind: string, heartbeatMs = 15_000): SseConn {
  const leave = takePlace(req.actor?.id ?? req.ip);
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(`retry: 3000\n\n`);
  sseConnections.inc({ kind });
  let closed = false;
  const closers: Array<() => void> = [];
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    clearTimeout(expiry);
    leave();
    sseConnections.dec({ kind });
    for (const fn of closers) { try { fn(); } catch { /* ignore */ } }
    res.end();
  };
  const send = (event: string, data: unknown, id?: string) => {
    if (closed) return;
    if (res.writableLength > HARD_LIMIT) return close();
    if (res.writableLength > SOFT_LIMIT && DROPPABLE.has(event)) return;
    res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // A stream must not outlive the token that opened it: clients reconnect with a fresh one and
  // resume with Last-Event-ID. (setTimeout overflows past 24.8 days; no token lives that long.)
  const expiry = req.tokenExpiresAt ? setTimeout(() => { send('token_expired', {}); close(); }, Math.max(0, req.tokenExpiresAt - Date.now())) : undefined;
  expiry?.unref();
  const hb = setInterval(() => send('heartbeat', { t: new Date().toISOString() }), heartbeatMs);
  req.raw.on('close', close);
  return { send, close, onClose: (fn) => { if (closed) fn(); else closers.push(fn); }, closed: () => closed };
}
