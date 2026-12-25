import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { doc, idParams, parse, uuid } from '../../lib/http';
import { limited } from '../../lib/ratelimit';
import { actorOf, assertSelf, authenticate, requireRole } from '../auth/auth';
import { acceptOffer, ingestLocation, listOffers, LocationBody, navigation, rejectOffer, riderProfile, setAvailability } from './service';

const OfferParams = z.object({ id: uuid, offerId: uuid });

export async function riderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    preHandler: [authenticate, requireRole('RIDER'), limited('location')],
    schema: doc({
      tags: ['Riders'], summary: 'Rider location ping (every ~5s)', params: idParams, body: LocationBody,
      description: 'Only `lat` and `lng` are required. `speed` is in m/s, `accuracy` in metres. `recorded_at` is when the device measured the position: ISO 8601, or epoch seconds or milliseconds; without it, now. Also accepts `latitude`/`longitude`, and coordinates inside `location`, `coords` or `position`. A position older than the stored one is not applied (`applied: false`), but still shows that the rider is connected. Riders silent for 60 s are offline: `online` is true, and new offers come, only while the rider is `ONLINE` and their last new position is at most 60 s old (`gps: "fresh"`).',
      example: { lat: 12.9716, lng: 77.5946, heading: 90, speed: 6.5, accuracy: 8 },
      response: { 202: { description: 'Accepted', example: { accepted: true, applied: true, online: true, connected: true, availability: 'ONLINE', gps: 'fresh', came_online: false, server_time: '2026-01-01T10:00:00.000Z' } } },
      errors: { 503: '`OVERLOADED`: send the next ping as usual' },
    }),
  }, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const a = actorOf(req);
    assertSelf(a, id);
    const body = parse(LocationBody, req.body);
    reply.code(202);
    return ingestLocation(id, body);
  });

  app.post('/api/riders/:id/availability', {
    preHandler: [authenticate, requireRole('RIDER'), limited('availability')],
    schema: doc({ tags: ['Riders'], summary: 'Go online / offline', params: idParams, body: z.object({ online: z.boolean() }), example: { online: true } }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    assertSelf(actorOf(req), id);
    const body = parse(z.object({ online: z.boolean() }), req.body);
    return setAvailability(id, body.online);
  });

  app.get('/api/riders/:id', {
    preHandler: [authenticate, requireRole('RIDER', 'ADMIN'), limited('orderReads')],
    schema: doc({ tags: ['Riders'], summary: 'Rider profile, load, location, active orders and planned route', params: idParams }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    assertSelf(actorOf(req), id, { allowAdmin: true });
    return riderProfile(id);
  });

  app.get('/api/riders/:id/navigation', {
    preHandler: [authenticate, requireRole('RIDER'), limited('orderReads')],
    schema: doc({
      tags: ['Riders'], summary: 'Next stop and the road path to it', params: idParams,
      description: '`path.coordinates` is `[lng, lat]` pairs. `path.basis` is `road_route`, or `estimated_road_distance` (a straight line) when no road route is available. Both fields are null without active orders.',
    }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    assertSelf(actorOf(req), id);
    return navigation(id);
  });

  app.get('/api/riders/:id/offers', {
    preHandler: [authenticate, requireRole('RIDER', 'ADMIN'), limited('offerPolls')],
    schema: doc({
      tags: ['Riders'], summary: 'Pending, unexpired offers for this rider', params: idParams,
      description: 'An offer lasts 30 seconds. It disappears from this list when it is answered, withdrawn or expired, and the order moves to the next nearest rider.',
      response: { 200: { description: 'Offers', example: { offers: [{ offer_id: '…', order_id: '…', expires_at: '…', seconds_left: 24.2 }] } } },
    }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    assertSelf(actorOf(req), id, { allowAdmin: true });
    return { offers: await listOffers(id) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: [authenticate, requireRole('RIDER'), limited('offerAnswers')],
    schema: doc({
      tags: ['Riders'], summary: 'Accept an offer', params: OfferParams,
      description: '200 on success (repeat accepts by the same rider return 200 with `idempotent_replay: true`). 409 `OFFER_EXPIRED` if past `expires_at` by the database clock (even if the expiry job has not run), 409 `OFFER_NOT_AVAILABLE` / `ORDER_NOT_AVAILABLE` if rejected, cancelled or already assigned. 409 `RIDER_NOT_AVAILABLE` (`details.reason`: `offline` or `stale_location`) if the rider went offline, or sent no location for 60 s, after the offer was made; the offer is withdrawn and the order moves on. 404 if the offer belongs to another rider.',
      response: { 200: { description: 'Assigned', example: { offer_id: '…', order_id: '…', rider_id: '…', assignment_id: '…', status: 'ACCEPTED', idempotent_replay: false } } },
      errors: { 404: '`OFFER_NOT_FOUND`', 409: '`OFFER_EXPIRED`, `OFFER_NOT_AVAILABLE`, `ORDER_NOT_AVAILABLE` or `RIDER_NOT_AVAILABLE`' },
    }),
  }, async (req) => {
    const p = parse(OfferParams, req.params);
    assertSelf(actorOf(req), p.id);
    return acceptOffer(p.id, p.offerId);
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    preHandler: [authenticate, requireRole('RIDER'), limited('offerAnswers')],
    schema: doc({ tags: ['Riders'], summary: 'Reject an offer (order moves to the next nearest rider)', params: OfferParams, body: z.object({ reason: z.string().max(200).optional() }), errors: { 404: '`OFFER_NOT_FOUND`', 409: '`OFFER_NOT_AVAILABLE`: already answered or expired' } }),
  }, async (req) => {
    const p = parse(OfferParams, req.params);
    assertSelf(actorOf(req), p.id);
    const body = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {});
    return rejectOffer(p.id, p.offerId, body.reason);
  });
}
