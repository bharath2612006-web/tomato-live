-- "Connected" and "we know where they are" are different things. last_seen is the last contact of any kind;
-- position_at is when the server last accepted a NEW position. A phone that repeats one old fix keeps
-- last_seen fresh but not position_at, and gets no new orders.
ALTER TABLE rider_locations ADD COLUMN position_at timestamptz;
-- The device's own clock as sent, unclamped: tells a repeated fix from a new one. NULL until the first ping.
ALTER TABLE rider_locations ADD COLUMN device_time timestamptz;
-- Riders keep the freshness they had: a plain default of now() would bring every old rider online.
UPDATE rider_locations SET position_at = last_seen;
ALTER TABLE rider_locations ALTER COLUMN position_at SET DEFAULT clock_timestamp(), ALTER COLUMN position_at SET NOT NULL;
