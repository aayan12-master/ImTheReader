# ImTheReader Sync Relay — API Contract (v1)

Blind, zero-plaintext encrypted mailbox relay for **ImTheReader** metadata sync.
Never stores or accepts ebook files (`.epub`, `.txt`), plaintext book titles, authors, notes, quotes, encryption keys, or raw client IP addresses.

## Transport & Security Rules

- **HTTPS required** in production (`400 https_required` for non-HTTPS unless `ALLOW_INSECURE_HTTP=true` in local dev/tests).
- **CORS allowlist:** Exact origin match against `ALLOWED_ORIGINS` (comma-separated). Requests with an unlisted `Origin` receive `403 origin_not_allowed`.
- **No caching:** Every response sets `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- **Content-Type:** `POST` endpoints require `application/json` (`415 unsupported_media_type` otherwise).

## Request Authentication Headers

All authenticated endpoints require:

| Header | Format | Rule |
| --- | --- | --- |
| `X-Sync-Device-Id` | `[A-Za-z0-9._:-]{8,128}` | Device identifier |
| `X-Sync-Timestamp` | Epoch milliseconds integer string | Rejected if `\|serverNow - ts\| > 300000` (±5 min) |
| `X-Sync-Nonce` | `[A-Za-z0-9._:-]{16,128}` | Unique per `(device_id, nonce)` within 10 min replay window |
| `X-Sync-Signature` | Standard Base64 (64-byte raw IEEE P1363) | ECDSA P-256 SHA-256 signature |

**Canonical signed message** (matches Phase 2A `signSyncRequest()` in `src/sync/crypto.ts`):

```text
<METHOD_UPPER>\n<URL_PATHNAME>\n<SHA256_HEX(rawBodyText)>\n<TIMESTAMP_MS>\n<NONCE>
```

> Note: `<URL_PATHNAME>` is `new URL(request.url).pathname` (without query string, e.g., `/v1/sync/pull`). For `GET` requests, `rawBodyText` is `""`.

## Endpoints

### `GET /v1/health` (Public)
Returns `200 { "ok": true, "apiVersion": 1 }`.

### `POST /v1/pair/init`
Creates a 5-minute, single-use pairing slot (`max 5` active slots per group).
- **New group bootstrap:** If `groupId` does not exist yet, requires `pubSignA` (P-256 public JWK) and self-signature verified against `pubSignA`. Atomically creates `groups`, `devices`, and `pairings`.
- **Existing group:** Requires registered, non-revoked member authentication for that `groupId`.
- **Body (≤ 64 KB):** `{ lookupId, groupId, ePubA, pubSignA?, ttlMs? }` (`lookupId` = 64-hex lowercase SHA-256; `ttlMs` clamped to `60_000..300_000`).
- **Response:** `201 { pairingId, groupId, expiresAt, status: "waiting", currentKeyEpoch }`.

### `POST /v1/pair/claim`
Device B atomically claims a waiting pairing slot (single-use).
- **Auth:** Self-signed with `pubSignB` inside body + `X-Sync-*` headers (`claim:<deviceIdB>` nonce namespace).
- **Rate limits:** Edge `PAIR_RATE_LIMITER` + D1 HMAC-IP bucket (`10 / 10 min` per hashed IP) + max `5` failed/tampered attempts per pairing slot (`429 pairing_locked`).
- **Body (≤ 64 KB):** `{ lookupId, ePubB, pubSignB, encDeviceInfoB? }` (`encDeviceInfoB` opaque ciphertext/base64 string ≤ 4,096 chars).
- **Response:** `200 { pairingId, ePubA, pubSignA, expiresAt }`.
- **Errors:** `404 pairing_not_found`, `409 pairing_already_used` / `device_already_exists`, `410 pairing_expired`, `429 pairing_locked` / `rate_limited`.

### `GET /v1/pair/:pairingId/status`
Polled by initiating Device A (must be authenticated, non-revoked, and `pairing.initiator_device_id === deviceId`).
- **Response:** `200 { pairingId, status: "waiting" | "claimed" | "approved" | "expired", expiresAt, claimerDeviceId?, ePubB?, pubSignB?, encDeviceInfoB? }`.

### `POST /v1/pair/:pairingId/approve`
Called by Device A **after** user verifies the 6-digit SAS code on both screens.
- **Auth:** Registered, non-revoked initiating Device A.
- **Body (≤ 64 KB):** `{ claimerDeviceId, claimerPubSignJwk, wrappedBundle, rosterSig }`.
  - Server verifies `claimerDeviceId` and canonical `claimerPubSignJwk` match the claimed row.
  - Atomically inserts Device B into `devices` and marks pairing `'approved'`.
- **Response:** `200 { pairingId, status: "approved", registeredDeviceId, currentKeyEpoch }`.

### `POST /v1/pair/:pairingId/cancel`
Called by Device A when SAS verification fails or user cancels.
- **Auth:** Registered, non-revoked initiating Device A.
- Deletes the pairing row immediately (`200 { pairingId, status: "cancelled" }`).

### `GET /v1/pair/:pairingId/result`
Polled by Device B (authenticated via self-signature matching `pairing.claimer_pub_sign_jwk`).
- If still `'claimed'`: `200 { status: "pending", expiresAt }`.
- If `'approved'`: atomically deletes the pairing row (`DELETE ... RETURNING *`) and returns:
  `200 { status: "approved", groupId, initiatorDeviceId, initiatorPubSignJwk, wrappedBundle, rosterSig, keyEpoch }`.
- If expired: `410 pairing_expired`.

### `GET /v1/devices`
Signed non-revoked member.
- **Response:** `200 { groupId, currentKeyEpoch, devices: [{ deviceId, pubSignJwk, keyEpochHint, createdAt, lastSeenAt, revokedAt }] }`.
  - Note: Human-readable device names and ECDH identity public keys live exclusively inside E2E-encrypted payloads/rosters, never plaintext on the server.

### `POST /v1/devices/:targetDeviceId/revoke`
Signed non-revoked member of the same `groupId`.
- Optional body: `{ newKeyEpoch?: number }` (if provided, must equal `currentKeyEpoch + 1`).
- Atomically:
  1. Sets `revoked_at = now` on target device (future calls return `403 device_revoked`).
  2. Deletes all pending `packet_deliveries` for target device and removes any `packets` left with 0 recipients.
  3. Deletes any active `pairings` initiated or claimed by target device.
  4. Optionally advances `groups.current_key_epoch`.
- **Response:** `200 { revoked: true, alreadyRevoked: boolean, targetDeviceId, revokedAt, currentKeyEpoch }`.

### `POST /v1/sync/epoch`
Signed non-revoked member coordinating a strictly monotonic key epoch rotation (`newKeyEpoch === currentKeyEpoch + 1`).
- **Body:** `{ newKeyEpoch: number }`.
- **Response:** `200 { groupId, currentKeyEpoch }`.
- **Recommended Phase 2C rotation sequence:**
  1. Call `POST /v1/devices/:revokedId/revoke` (drops revoked device's deliveries and blocks API access with `403`).
  2. Push the `key_rotation` packet (containing pairwise ECDH-wrapped `syncKey_{N+1}` bundles for each remaining active device) encrypted under the current `keyEpoch: N`.
  3. Call `POST /v1/sync/epoch { newKeyEpoch: N + 1 }` so future pushes must use `epoch N + 1`.

### `POST /v1/sync/push`
Signed non-revoked member.
- **Hard limits:** Body ≤ `1 MB` (`1,048,576` bytes), `1..50` packets per batch, single ciphertext ≤ `256 KB` (`262,144` bytes decoded — `413 payload_too_large`), pending group mailbox quota `25 MB` (`507 storage_quota_exceeded`).
- **Packet allowlist (exact 9 keys only):** `v` (`1`), `packetId`, `groupId`, `senderDeviceId`, `deviceSeq`, `keyEpoch`, `iv` (base64, exact 12 bytes), `ciphertext` (base64, `16..262144` bytes), `aad` (canonical JSON matching the envelope fields). Any extra/plaintext/binary key is rejected with `400 invalid_packet`.
- **Idempotent:** Duplicate `(group_id, packet_id)` returns in `acceptedOpIds` without re-inserting or creating duplicate deliveries.
- **Multi-device fanout:** Inserts 1 row into `packets` (`expires_at = now + 30d`) and 1 row per other active (`revoked_at IS NULL`) device into `packet_deliveries`.
- **Response:** `200 { acceptedOpIds: string[], rejectedOpIds: Array<{ opId: string, reason: string }>, currentKeyEpoch: number, deliveredTo: number }`.

### `GET /v1/sync/pull?limit=50`
Signed non-revoked member.
- Clamps `limit` to `1..50`. Does **not** delete packets or deliveries.
- **Response:** `200 { packets: EncryptedSyncPacket[], hasMore: boolean, retentionGap: boolean, currentKeyEpoch: number }`.

### `POST /v1/sync/ack`
Signed non-revoked member.
- **Body:** `{ packetIds: string[], clearRetentionGap?: boolean }` (`0..100` IDs; empty array allowed only when `clearRetentionGap === true`).
- Atomically deletes delivery rows for **only** the requesting device, then deletes `packets` rows where zero delivery rows remain (`NOT EXISTS (...)`).
- **Response:** `200 { ackedCount: number, deletedPacketsCount: number }`.

## Scheduled Cleanup (`0 * * * *`)

Hourly cron deletes expired `pairings`, stale `request_nonces`, stale `ip_rate_limits`, flags `devices.retention_gap_at` for any active device with expired un-ACKed deliveries, deletes expired `packets` (cascading deliveries), and removes orphaned zero-delivery `packets`.

## Error Format

```json
{ "error": "machine_readable_code", "message": "Human-readable safe explanation" }
```

Status codes used: `400`, `401`, `403`, `404`, `405`, `409`, `410`, `413`, `415`, `429`, `500`, `507`.
