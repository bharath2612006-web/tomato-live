-- Road geometry for a rider's planned stops (from the routing engine), or NULL when it was estimated.
ALTER TABLE rider_routes
  ADD COLUMN geometry jsonb,                               -- [[lng, lat], ...]
  ADD COLUMN basis    text NOT NULL DEFAULT 'estimated_road_distance'
    CHECK (basis IN ('road_route', 'estimated_road_distance'));
