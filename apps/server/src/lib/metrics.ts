import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'tomato_' });

export const httpDuration = new client.Histogram({
  name: 'tomato_http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});
export const locationPings = new client.Counter({ name: 'tomato_location_pings_total', help: 'Rider location pings', labelNames: ['result'], registers: [registry] });
export const webhookResults = new client.Counter({ name: 'tomato_payment_webhooks_total', help: 'Payment webhook outcomes', labelNames: ['outcome'], registers: [registry] });
export const sseConnections = new client.Gauge({ name: 'tomato_sse_connections', help: 'Open SSE connections', labelNames: ['kind'], registers: [registry] });
export const dispatchDuration = new client.Histogram({
  name: 'tomato_dispatch_job_duration_seconds', help: 'Dispatch job duration', labelNames: ['result'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5], registers: [registry],
});
export const offersTotal = new client.Counter({ name: 'tomato_offers_total', help: 'Offers by outcome', labelNames: ['outcome'], registers: [registry] });
export const dispatchTier = new client.Counter({ name: 'tomato_dispatch_tier_total', help: 'Offers by why the rider was chosen: idle, batch_compatible, capacity_fallback, batching_off', labelNames: ['tier'], registers: [registry] });
export const rateLimited = new client.Counter({ name: 'tomato_rate_limited_total', help: 'Requests rejected by rate limit', labelNames: ['bucket'], registers: [registry] });
export const rateLimitFallback = new client.Counter({ name: 'tomato_rate_limit_fallback_total', help: 'Requests limited per process because Redis did not answer', registers: [registry] });
export const shedTotal = new client.Counter({ name: 'tomato_shed_requests_total', help: 'Requests answered 503 to protect the database', labelNames: ['reason'], registers: [registry] });
export const locationBatch = new client.Histogram({ name: 'tomato_location_batch_size', help: 'Pings written per upsert statement', buckets: [1, 2, 5, 10, 25, 50, 100, 250, 500], registers: [registry] });

export type ProcessCounters = { requests: number; latency_ms_total: number; location_pings: number; sse_connections: number; rate_limited: number };
/** This process's totals since start, published with its heartbeat so the system page can add up all instances. */
export async function processCounters(): Promise<ProcessCounters> {
  const total = async (m: { get(): Promise<{ values: Array<{ value: number; metricName?: string }> }> }, suffix = '') =>
    (await m.get()).values.reduce((s, v) => s + (!suffix || v.metricName?.endsWith(suffix) ? v.value : 0), 0);
  return {
    requests: await total(httpDuration, '_count'), latency_ms_total: Math.round((await total(httpDuration, '_sum')) * 1000),
    location_pings: await total(locationPings), sse_connections: await total(sseConnections), rate_limited: await total(rateLimited),
  };
}
