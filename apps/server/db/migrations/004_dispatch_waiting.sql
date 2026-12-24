-- When the current search for a rider began: set at READY, and again when a silent rider loses the order.
-- ready_at stays the time the food was ready, so it cannot serve as the start of a second search.
ALTER TABLE orders ADD COLUMN waiting_since timestamptz;
-- Orders already waiting get a full new period instead of being cancelled by the upgrade.
UPDATE orders SET waiting_since = clock_timestamp() WHERE status = 'READY';
