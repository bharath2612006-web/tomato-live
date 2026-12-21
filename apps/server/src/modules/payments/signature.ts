import { createHmac, timingSafeEqual } from 'node:crypto';

export type SigResult = { ok: true; timestamp: number } | { ok: false; reason: 'MISSING_SIGNATURE' | 'MALFORMED_SIGNATURE' | 'STALE_TIMESTAMP' | 'INVALID_SIGNATURE' };

/** X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function sign(secret: string, raw: Buffer | string, t = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return `t=${t},v1=${mac}`;
}

export function verifySignature(header: string | undefined, raw: Buffer, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): SigResult {
  if (!header) return { ok: false, reason: 'MISSING_SIGNATURE' };
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') {
      if (!/^\d{1,12}$/.test(v)) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
      t = Number(v);
    } else if (k === 'v1') {
      if (!/^[0-9a-fA-F]{64}$/.test(v)) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
      v1.push(v.toLowerCase());
    }
  }
  if (t === undefined || v1.length === 0) return { ok: false, reason: 'MALFORMED_SIGNATURE' };
  // Verify the MAC first, so a stale-but-genuine event is distinguishable from a forgery in logs.
  const expected = createHmac('sha256', secret).update(`${t}.`).update(raw).digest();
  const match = v1.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!match) return { ok: false, reason: 'INVALID_SIGNATURE' };
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: 'STALE_TIMESTAMP' };
  return { ok: true, timestamp: t };
}
