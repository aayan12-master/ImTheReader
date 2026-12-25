-- L-new: Atomic idempotency tracking for POST /v1/sync/epoch lost-response recovery.
-- Additive nullable columns only: zero plaintext, zero keys, zero foreign keys
-- (so 90-day revoked device cleanup remains unaffected).

ALTER TABLE groups ADD COLUMN last_epoch_device_id TEXT;
ALTER TABLE groups ADD COLUMN last_epoch_token TEXT;
