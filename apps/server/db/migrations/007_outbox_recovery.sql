-- An event that cannot be published is parked as failed, not marked as published. Pending: published_at and
-- failed_at are both NULL. Later events of the same order wait behind it until it is sent again (dispatch and offer
-- expiry do not depend on these events: the sweeper covers them).
ALTER TABLE outbox
  ADD COLUMN next_attempt_at timestamptz,             -- NULL: due now
  ADD COLUMN failed_at       timestamptz,
  ADD COLUMN last_error      text,
  ADD COLUMN replays         int NOT NULL DEFAULT 0;  -- times an administrator sent it again; attempts keeps counting
-- Events that hold others back. Normally empty.
CREATE INDEX outbox_retry_idx ON outbox (aggregate_id, id) WHERE published_at IS NULL AND attempts > 0;
-- The newest event of an order is the version number of its tracking snapshot.
CREATE INDEX outbox_aggregate_idx ON outbox (aggregate_id, id) WHERE aggregate_id IS NOT NULL;
