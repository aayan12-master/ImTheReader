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
Returns `200 { "ok": true, "apiVersion": 1, "pairingProtocolVersion": 2 }`.

### `POST /v1/pair/init`
Creates a 5-minute, single-use Pairing Protocol v2 slot (atomically capped at `5` active slots per group and `16` active devices per group).
- **New group bootstrap:** If `groupId` does not exist yet, requires `pubSignA` (P-256 public JWK) and self-signature verified against `pubSignA`. Enforces `pair_init_new` D1 HMAC-IP limit (`10 / 10 min`). Atomically creates `groups`, `devices`, and `pairings`.
- **Existing group:** Requires registered, non-revoked member authentication for that `groupId`. Enforces `pair_init_existing` D1 HMAC-IP limit (`20 / 10 min`) and atomically enforces both `MAX_DEVICES_PER_GROUP = 16` (`409 max_devices_reached`) and `PAIR_MAX_ACTIVE_PER_GROUP = 5` (`429 too_many_active_pairings`).
- **Body (≤ 64 KB):** `{ v: 2, lookupId, groupId, commitA, pubSignA?, ttlMs? }` (`v` must be `2`; `lookupId` = 64-hex lowercase SHA-256, stored server-side as HMAC-SHA-256 with the mandatory dedicated `PAIRING_LOOKUP_SECRET` — required in every environment, ≥ 16 trimmed chars, never derived from `RATE_LIMIT_SALT`; `commitA` = 64-hex SHA-256 commitment; `ttlMs` clamped to `60_000..300_000`).
- **Response:** `201 { v: 2, pairingId, groupId, expiresAt, status: "waiting", currentKeyEpoch }`.

### `POST /v1/pair/claim`
Device B atomically claims a waiting v2 pairing slot (single-use; checks legacy v1 incompatibility before mutating status).
- **Auth:** Self-signed with `pubSignB` inside body + `X-Sync-*` headers (`claim:<deviceIdB>` nonce namespace).
- **Rate limits:** Edge `PAIR_RATE_LIMITER` + D1 HMAC-IP bucket (`10 / 10 min` per hashed IP) + max `5` failed/tampered attempts per pairing slot (`429 pairing_locked`).
- **Body (≤ 64 KB):** `{ v: 2, lookupId, commitB, pubSignB }` (any non-null `encDeviceInfoB` is rejected with `400 invalid_device_info`; device labels travel only inside encrypted `device_meta` packets after approval).
- **Response:** `200 { v: 2, pairingId, groupId, initiatorDeviceId, commitA, pubSignA, expiresAt }`.
- **Errors:** `400 unsupported_pairing_version`, `404 pairing_not_found`, `409 pairing_already_used` / `pairing_incompatible` / `device_already_exists`, `410 pairing_expired`, `429 pairing_locked` / `rate_limited`.

### `POST /v1/pair/:pairingId/reveal`
Strict commit-before-reveal endpoint (optimistic CAS prevents replay/substitution). Rejects reusing an ephemeral pairing key (`ePubA`/`ePubB`) as a permanent identity ECDH key (`idEcdhPubA`/`idEcdhPubB`) with `400 invalid_jwk`.
- **Initiator (`role: "initiator"`):** Registered member auth; runs after `status === "claimed"` (`commitB` locked). Verifies `commitA` and ECDSA `sigA`.
- **Claimer (`role: "claimer"`):** Self-signed auth (`reveal:<deviceIdB>` nonce namespace); runs after `revealA` is stored. Verifies `commitB` and full-transcript ECDSA `sigB`.
- **Response:** `200 { v: 2, pairingId, role, accepted: true }`.

### `GET /v1/pair/:pairingId/status`
Polled by initiating Device A (must be authenticated, non-revoked, and `pairing.initiator_device_id === deviceId`).
- **Response:** `200 { v: 2, pairingId, status: "waiting" | "claimed" | "approved" | "expired", expiresAt, claimerDeviceId?, pubSignB?, commitB?, revealA?, revealB? }`.

### `POST /v1/pair/:pairingId/approve`
Called by Device A **after** both reveals complete and the user verifies the 6-digit transcript-bound SAS code.
- **Auth:** Registered, non-revoked initiating Device A.
- **Body (≤ 64 KB):** `{ v: 2, claimerDeviceId, claimerPubSignJwk, wrappedBundle, rosterSig }`.
  - Validates strict 9-key allowlist and exact slot bindings (`v: 2`, `contextId === pairingId`, `fromDeviceId`, `toDeviceId`, `keyEpoch`, `transcriptHash` AAD) on `wrappedBundle`.
  - Atomically inserts Device B (only if `< MAX_DEVICES_PER_GROUP` active devices and still `'claimed'`) and marks pairing `'approved'`.
- **Response:** `200 { v: 2, pairingId, status: "approved", registeredDeviceId, currentKeyEpoch }`.

### `POST /v1/pair/:pairingId/cancel`
Called by Device A when SAS verification fails or user cancels.
- **Auth:** Registered, non-revoked initiating Device A.
- Deletes the pairing row immediately (`200 { pairingId, status: "cancelled" }`).

### `GET /v1/pair/:pairingId/result`
Polled by Device B (authenticated via self-signature matching `pairing.claimer_pub_sign_jwk`, `result:<deviceIdB>` nonce namespace).
- If still `'claimed'`: `200 { v: 2, status: "pending", stage, expiresAt, revealA? }`.
- If `'approved'`: checks `revoked_at IS NULL`, then atomically deletes the pairing row (`DELETE ... RETURNING *`) and returns:
  `200 { v: 2, status: "approved", groupId, initiatorDeviceId, initiatorPubSignJwk, revealA, wrappedBundle, rosterSig, keyEpoch }`.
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
- **Body:** `{ newKeyEpoch: number, rotationToken?: string }`.
  - When provided, `rotationToken` must be a 64-character lowercase SHA-256 hex digest (zero keys/plaintext; binds `(groupId, deviceId, newKeyEpoch, opId, packet iv/ciphertext)` or a per-attempt random nonce for packetless rotations).
- **Atomic idempotency (L-new):** Stores `(last_epoch_device_id, last_epoch_token)` atomically inside the `UPDATE groups ... WHERE current_key_epoch = newKeyEpoch - 1` statement. On retry after a lost response, returns `200 { groupId, currentKeyEpoch, idempotentReplay: true, rotationToken }` **only** when `current_key_epoch === newKeyEpoch`, `last_epoch_device_id === authDevice.deviceId`, and `last_epoch_token` matches `rotationToken` in constant time. Missing/mismatched/conflicting tokens, other devices, newly paired devices, or stale epochs (`current_key_epoch !== newKeyEpoch`) strictly return `409 invalid_key_epoch`.
- **Response:** `200 { groupId, currentKeyEpoch, idempotentReplay: boolean, rotationToken?: string }`.
- **Recommended Phase 2C rotation sequence:**
  1. Call `POST /v1/devices/:revokedId/revoke` (drops revoked device's deliveries and blocks API access with `403`).
  2. Push the `key_rotation` packet (containing pairwise ECDH-wrapped `syncKey_{N+1}` bundles for each remaining active device) encrypted under the current `keyEpoch: N`.
  3. Call `POST /v1/sync/epoch { newKeyEpoch: N + 1 }` so future pushes must use `epoch N + 1`.

### `POST /v1/sync/push`
Signed non-revoked member.
- **Hard limits:** Body ≤ `1 MB` (`1,048,576` bytes), `1..50` packets per batch, single ciphertext ≤ `256 KB` (`262,144` bytes decoded — `413 payload_too_large`), pending group mailbox quota `25 MB` (`507 storage_quota_exceeded`).
- **Packet allowlist (exact 9 keys only):** `v` (`1`), `packetId`, `groupId`, `senderDeviceId`, `deviceSeq`, `keyEpoch`, `iv` (base64, exact 12 bytes), `ciphertext` (base64, `16..262144` bytes), `aad` (canonical JSON matching the envelope fields). Any extra/plaintext/binary key is rejected with `400 invalid_packet`.
- **UTF-8:** Malformed UTF-8 request bodies return `400 invalid_encoding` (never `500`).
- **Member nonce isolation:** Authenticated member requests record replay nonces under `member:<deviceId>` so they cannot collide with `init:`, `claim:`, `reveal:`, or `result:` namespaces.
- **`last_seen_at` throttling:** Updated only when stale by ≥ 10 minutes.
- **Idempotent:** Duplicate `(group_id, packet_id)` checks `sender_device_id`; same sender returns in `acceptedOpIds`, different sender is rejected with `packet_id_conflict` (no false delivery or ACK).
- **Bounded multi-device fanout:** Inserts 1 row into `packets` (`expires_at = now + 30d`) and 1 row per other active (`revoked_at IS NULL`) device into `packet_deliveries` (`<= 200` SQL statements per `db.batch()`).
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

Hourly cron runs bounded deletes (`500` rows max per statement per run) for expired `pairings`, stale `request_nonces`, stale `ip_rate_limits`, flags `devices.retention_gap_at` for any active device with expired un-ACKed deliveries, deletes expired `packet_deliveries` and `packets`, removes orphaned zero-delivery `packets`, and prunes unreferenced revoked `devices` and inactive solo/empty `groups` older than `90 days`.

## Error Format

```json
{ "error": "machine_readable_code", "message": "Human-readable safe explanation" }
```

Status codes used: `400`, `401`, `403`, `404`, `405`, `409`, `410`, `413`, `415`, `429`, `500`, `507`.
