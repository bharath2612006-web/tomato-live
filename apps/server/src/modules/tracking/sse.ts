import type { FastifyReply, FastifyRequest } from 'fastify';
import { sseConnections } from '../../lib/metrics';

const DROPPABLE = new Set(['rider_location', 'eta_updated', 'heartbeat']);
const SOFT_LIMIT = 256 * 1024;   // start dropping coalescible events
const HARD_LIMIT = 4 * 1024 * 1024; // give up on a client that stopped reading

export type SseConn = {
  send: (event: string, data: unknown, id?: string) => void;
  close: () => void;
  onClose: (fn: () => void) => void;
  closed: () => boolean;
};

/** Open an SSE response with heartbeats and backpressure handling. */
export function openSse(req: FastifyRequest, reply: FastifyReply, kind: string, heartbeatMs = 15_000): SseConn {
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
