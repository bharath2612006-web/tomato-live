-- Queries that run every few seconds but had to read the whole order history: demand zones (worker, every 5 s),
-- the operations overview (every 3 s per open dashboard), the newest orders, and a rider's completed deliveries.
create index if not exists orders_created_idx on orders (created_at);
create index if not exists orders_updated_idx on orders (updated_at);
create index if not exists dispatch_offers_responded_idx on dispatch_offers (responded_at) where responded_at is not null;
create index if not exists rider_assignments_done_idx on rider_assignments (rider_id, released_at) where status = 'COMPLETED';
