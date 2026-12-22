// Small round-robin HTTP balancer for testing several API instances on one machine.
// It stands in for a managed load balancer; it is not meant for production.
// - an instance leaves the rotation at once if it refuses connections, or after 3 slow/failed
//   readiness checks; if none is ready, requests still go to all of them, because a shared cause
//   (a slow database) must not turn into a total outage
// - finds instances through Docker DNS (every IP behind UPSTREAM_HOST) and checks /health/ready
// - streams both ways without buffering, so SSE works
// - moves a request to another instance only when that cannot run it twice: the connection was
//   refused, or the method is GET and no response had started
import http from 'node:http';
import { resolve4 } from 'node:dns/promises';

const HOST = process.env.UPSTREAM_HOST ?? 'api';
const PORT = Number(process.env.UPSTREAM_PORT ?? 4100);
const agent = new http.Agent({ keepAlive: true, maxSockets: 512, keepAliveMsecs: 1000, timeout: 60_000 });
const nodes = new Map(); // ip -> { up, served, misses }
let turn = 0;

const ready = (ip) => new Promise((ok) => {
  const r = http.get({ host: ip, port: PORT, path: '/health/ready', timeout: 1500 }, (res) => { res.resume(); ok(res.statusCode === 200); });
  r.on('error', () => ok(false)).on('timeout', () => r.destroy());
});
async function refresh() {
  const ips = await resolve4(HOST).catch(() => []);
  for (const ip of nodes.keys()) if (!ips.includes(ip)) nodes.delete(ip);
  await Promise.all(ips.map(async (ip) => {
    const ok = await ready(ip);
    const n = nodes.get(ip) ?? { up: false, served: 0, misses: 3 };
    const misses = ok ? 0 : n.misses + 1;
    const up = misses < 3;
    if (n.up !== up) console.log(JSON.stringify({ msg: 'instance', ip, up }));
    nodes.set(ip, { up, misses, served: nodes.get(ip)?.served ?? 0 });
  }));
}
await refresh();
setInterval(refresh, 1000);

function pick(tried) {
  const left = [...nodes].filter(([ip]) => !tried.has(ip));
  const ready = left.filter(([, n]) => n.up);
  const up = (ready.length ? ready : left).map(([ip]) => ip).sort();
  return up.length ? up[turn++ % up.length] : null;
}
const fail = (res, status, code, message) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
  res.end(JSON.stringify({ error: { code, message, request_id: '', details: {} } }));
};

const server = http.createServer(async (req, res) => {
  if (req.url === '/__balancer') return res.end(JSON.stringify(Object.fromEntries(nodes)));
  const chunks = [];
  for await (const c of req) chunks.push(c); // API bodies are small (256 KB limit)
  const body = Buffer.concat(chunks);
  const tried = new Set();
  const attempt = () => {
    const ip = pick(tried);
    if (!ip) return fail(res, 503, 'NO_INSTANCE', 'No API instance is available.');
    tried.add(ip);
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '', connection: 'keep-alive' };
    const up = http.request({ host: ip, port: PORT, method: req.method, path: req.url, headers, agent }, (r) => {
      const n = nodes.get(ip); if (n) n.served++;
      res.writeHead(r.statusCode, { ...r.headers, 'x-served-by': ip });
      r.pipe(res);
      r.on('error', () => res.destroy());
      r.on('aborted', () => res.destroy()); // an SSE client sees the drop and reconnects elsewhere
    });
    up.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      if (e.code === 'ECONNREFUSED' || e.code === 'EHOSTUNREACH') { const n = nodes.get(ip); if (n) { n.up = false; n.misses = 3; } return attempt(); }
      if (req.method === 'GET' && !res.destroyed) return attempt();
      fail(res, 502, 'BAD_GATEWAY', 'The API instance closed the connection. Retry with the same Idempotency-Key.');
    });
    res.on('close', () => { if (!res.writableEnded) up.destroy(); });
    up.end(body);
  };
  attempt();
});
// Longer than clients keep idle connections, or they reuse one at the moment we close it.
server.keepAliveTimeout = 75_000;
server.listen(Number(process.env.PORT ?? 4100), '0.0.0.0', () => console.log(JSON.stringify({ msg: 'balancer listening', nodes: [...nodes.keys()] })));
