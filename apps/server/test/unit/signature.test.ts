import { describe, expect, it } from 'vitest';
import { sign, verifySignature } from '../../src/modules/payments/signature';

const secret = 'whsec_aiopen_r2_test';
const body = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"x","amount":500}}');
const now = 1_800_000_000;

describe('webhook signature', () => {
  it('accepts a valid signature over the raw bytes', () => {
    expect(verifySignature(sign(secret, body, now), body, secret, 300, now)).toEqual({ ok: true, timestamp: now });
  });
  it('rejects a body that differs only in whitespace (raw bytes matter)', () => {
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifySignature(sign(secret, body, now), reformatted, secret, 300, now)).toMatchObject({ ok: false, reason: 'INVALID_SIGNATURE' });
  });
  it('rejects forged, malformed, missing and stale signatures', () => {
    expect(verifySignature(sign('wrong', body, now), body, secret, 300, now)).toMatchObject({ reason: 'INVALID_SIGNATURE' });
    expect(verifySignature('garbage', body, secret, 300, now)).toMatchObject({ reason: 'MALFORMED_SIGNATURE' });
    expect(verifySignature('t=abc,v1=00', body, secret, 300, now)).toMatchObject({ reason: 'MALFORMED_SIGNATURE' });
    expect(verifySignature(undefined, body, secret, 300, now)).toMatchObject({ reason: 'MISSING_SIGNATURE' });
    expect(verifySignature(sign(secret, body, now - 301), body, secret, 300, now)).toMatchObject({ reason: 'STALE_TIMESTAMP' });
    expect(verifySignature(sign(secret, body, now + 301), body, secret, 300, now)).toMatchObject({ reason: 'STALE_TIMESTAMP' });
  });
  it('accepts when any of several v1 signatures matches (secret rotation)', () => {
    const good = sign(secret, body, now).split(',')[1];
    expect(verifySignature(`t=${now},v1=${'0'.repeat(64)},${good}`, body, secret, 300, now)).toMatchObject({ ok: true });
  });
});
