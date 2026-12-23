-- ImTheReader Encrypted Metadata Sync Relay — D1 / SQLite Schema (v1)
-- Blind mailbox only: zero ebook files, zero plaintext titles/notes/quotes,
-- zero encryption keys, zero raw client IP addresses.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS groups (
  group_id TEXT PRIMARY KEY,
  current_key_epoch INTEGER NOT NULL DEFAULT 1 CHECK (current_key_epoch >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  pub_sign_jwk TEXT NOT NULL,
  key_epoch_hint INTEGER NOT NULL DEFAULT 1 CHECK (key_epoch_hint >= 1),
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  retention_gap_at INTEGER,
  FOREIGN KEY (group_id) REFERENCES groups(group_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_devices_group_active
  ON devices(group_id, revoked_at);

CREATE TABLE IF NOT EXISTS pairings (
  pairing_id TEXT PRIMARY KEY,
  lookup_id TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL,
  initiator_device_id TEXT NOT NULL,
  initiator_e_pub_jwk TEXT NOT NULL,
  initiator_pub_sign_jwk TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'claimed', 'approved')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claimer_device_id TEXT,
  claimer_e_pub_jwk TEXT,
  claimer_pub_sign_jwk TEXT,
  enc_device_info TEXT,
  wrapped_bundle_json TEXT,
  roster_sig TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (group_id) REFERENCES groups(group_id) ON DELETE CASCADE,
  FOREIGN KEY (initiator_device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pairings_expires
  ON pairings(expires_at);

CREATE INDEX IF NOT EXISTS idx_pairings_group
  ON pairings(group_id, status);

CREATE TABLE IF NOT EXISTS packets (
  group_id TEXT NOT NULL,
  packet_id TEXT NOT NULL,
  sender_device_id TEXT NOT NULL,
  device_seq INTEGER NOT NULL CHECK (device_seq >= 1),
  key_epoch INTEGER NOT NULL CHECK (key_epoch >= 1),
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  aad TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, packet_id),
  FOREIGN KEY (group_id) REFERENCES groups(group_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_packets_expires
  ON packets(expires_at);

CREATE TABLE IF NOT EXISTS packet_deliveries (
  group_id TEXT NOT NULL,
  packet_id TEXT NOT NULL,
  recipient_device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, packet_id, recipient_device_id),
  FOREIGN KEY (group_id, packet_id) REFERENCES packets(group_id, packet_id) ON DELETE CASCADE,
  FOREIGN KEY (recipient_device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_deliveries_recipient
  ON packet_deliveries(recipient_device_id, group_id, created_at);

CREATE TABLE IF NOT EXISTS request_nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_nonces_expires
  ON request_nonces(expires_at);

CREATE TABLE IF NOT EXISTS ip_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL CHECK (count >= 0),
  window_end INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON ip_rate_limits(window_end);
