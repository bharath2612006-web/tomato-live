import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { pool, one } from '../../db/pool';
import { badRequest, notFound } from '../../lib/errors';
import { doc, flag, idParams, Lat, Lng, parse } from '../../lib/http';

const BrowseQuery = z.object({ lat: Lat.optional(), lng: Lng.optional(), include_test: flag.optional() });

export async function restaurantRoutes(app: FastifyInstance) {
  app.get('/api/restaurants', {
    schema: doc({ tags: ['Restaurants'], summary: 'Browse restaurants (optionally sorted by distance)', auth: false, querystring: BrowseQuery }),
  }, async (req) => {
    const q = parse(BrowseQuery, req.query);
    if ((q.lat == null) !== (q.lng == null)) throw badRequest('VALIDATION_ERROR', 'Send lat and lng together.');
    const hasPt = q.lat != null && q.lng != null;
    const r = await pool.query(
      `select r.id, r.name, r.cuisine, r.address, r.image_url, r.rating, r.prep_minutes, r.is_open,
              ST_Y(r.location::geometry) lat, ST_X(r.location::geometry) lng,
              ${hasPt ? 'ST_Distance(r.location, ST_SetSRID(ST_MakePoint($2,$1),4326)::geography)::int' : 'null::int'} distance_m,
              (select min(price) from menu_items m where m.restaurant_id=r.id) min_price
         from restaurants r join users u on u.id=r.id
        where ${q.include_test ? 'true' : "(u.tag is null or u.tag='demo')"}
        order by ${hasPt ? 'distance_m' : 'r.rating desc nulls last, r.name'} limit 100`,
      hasPt ? [q.lat, q.lng] : [],
    );
    return { restaurants: r.rows };
  });

  app.get('/api/restaurants/:id', {
    schema: doc({ tags: ['Restaurants'], summary: 'Restaurant with menu', auth: false, params: idParams }),
  }, async (req) => {
    const { id } = parse(idParams, req.params);
    const r = await one(`select id, name, cuisine, address, image_url, rating, prep_minutes, is_open, ST_Y(location::geometry) lat, ST_X(location::geometry) lng from restaurants where id=$1`, [id]);
    if (!r) throw notFound('Restaurant');
    const menu = await pool.query(`select id, name, description, category, price, image_url, is_veg, available from menu_items where restaurant_id=$1 order by sort_order, name`, [id]);
    return { ...r, menu: menu.rows };
  });
}
