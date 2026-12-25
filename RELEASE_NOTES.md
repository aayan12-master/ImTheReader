# ImTheReader — Release Notes (Encrypted Sync Hardening & Recovery Release)

**Release status:** Code complete & verified by automated tests; **not yet committed, pushed, migrated remotely, or deployed to production.**  
**Target release scope:** Phases 2A–2G, G-1 concurrent dual-revocation remediation, L1 CSP report-only rollout, and L-new `advanceEpoch` lost-response recovery.  
**Baseline commit (`HEAD`):** `3e7ccb0` (`Fix vulnerable development and EPUB dependencies`).

> **Status Distinction**
> - **Completed implementation:** All changes listed under Sections 2–10 exist in the working tree (30 modified tracked files, 4 untracked files prior to this document).
> - **Automated test verification:** Passed across TypeScript, Vitest (root & `sync-server`), production Vite build, and 43 Playwright Chromium E2E tests (Section 11).
> - **Deferred security improvements:** Explicitly preserved and documented in Section 13.
> - **Operational tasks not yet completed:** Production commit/push, remote D1 backup & migration `0002`, `PAIRING_LOOKUP_SECRET`, coordinated Worker + Pages cutover, and cross-browser/physical-device validation (Section 14). The live Worker (`https://imthereader-sync-relay.aayansayyad168.workers.dev`) currently still serves v1 (`{"ok":true,"apiVersion":1}`).

---

## 1. Release Overview

This release prepares ImTheReader's first hardened coordinated production cutover for encrypted multi-device metadata synchronization across the local-first React/TypeScript web app and the standalone Cloudflare Workers + D1 blind relay (`sync-server/`).

It upgrades device pairing to **Pairing Protocol v2**, authenticates key rotations, device rosters, and device metadata with long-term ECDSA P-256 identity keys, hardens relay validation and D1 fanout/cleanup bounds, resolves offline recovery and concurrent dual-revocation races (G-1), adds atomic idempotency for `POST /v1/sync/epoch` lost-response recovery (L-new), and ships a **report-only** Content Security Policy for Cloudflare Pages (`public/_headers`).

No changes were made to:
- Root dependencies (`package.json` and `package-lock.json` are unchanged).
- Local-first EPUB/TXT reading, import, notes, highlights, or metadata backup/restore functionality.
- IndexedDB schema version (`DB_NAME = 'imthereader-library'`, `DB_VERSION = 2`).
- Encrypted packet protocol version (`SYNC_PROTOCOL_VERSION = 1`).

---

## 2. Local-First Architecture & Data Privacy

- **Zero ebook uploads:** Actual EPUB and TXT files, local paths, cover data URLs, and full extracted text never leave the user's device. Sync payload allowlists reject forbidden binary/text keys on both client and relay.
- **Zero plaintext metadata on the relay:** Reading progress, bookmarks, highlights, personal notes, reading sessions, custom highlight styles, approved preferences, device names, and ECDH identity keys are encrypted end-to-end (AES-GCM-256) before leaving the device.
- **Device-local preferences preserved:** `libraryView` and `accessibility` remain device-local.
- **Offline-first reading intact:** Reading works identically without sync enabled or when the relay is unreachable. Existing local metadata backup/restore remains independent and backward-compatible.
- **No raw IPs persisted:** Client IPs are HMAC-SHA-256 hashed with `RATE_LIMIT_SALT` before touching D1 rate-limit buckets. Error logs emit only coarse `{ route, status, error }` JSON warnings.

---

## 3. Pairing Protocol v2 Improvements (Phase 2B — H2, plus F4, F9, F11, F12)

- **Stronger pairing codes:** Upgraded from 8 to **12 Crockford Base32 characters** (60 bits CSPRNG entropy) with unbiased Web Crypto sampling and tolerant whitespace-padded paste (`maxLength={32}` on `pair-join-code-input`, F11).
- **Keyed lookup IDs:** Relay derives stored `pairings.lookup_id` using HMAC-SHA-256 (`PAIRING_LOOKUP_SECRET`, or domain-separated fallback to validated `RATE_LIMIT_SALT` if omitted). Short non-empty `PAIRING_LOOKUP_SECRET` (`< 16` chars) fails closed with `500 server_misconfigured` (F2).
- **Commit-before-reveal:** New `POST /v1/pair/:pairingId/reveal` endpoint enforces atomic commit-before-reveal binding both devices' long-term ECDSA signing keys (`pubSignA`, `pubSignB`) and permanent ECDH identity keys (`idEcdhPubA`, `idEcdhPubB`), strictly rejecting reuse of ephemeral pairing keys as permanent identity keys (M11).
- **Transcript-bound SAS & dual confirmation:** Six-digit SAS is derived from the full canonical pairing transcript and requires explicit confirmation on **both** devices.
- **Strict v1 downgrade rejection:** Relay rejects non-v2 pairing calls with `400 unsupported_pairing_version` across `/v1/pair/init`, `/v1/pair/claim`, `/v1/pair/:id/reveal`, and `/v1/pair/:id/approve`.
- **Health capability discovery:** `GET /v1/health` returns `{ "ok": true, "apiVersion": 1, "pairingProtocolVersion": 2 }`.
- **Additional safeguards:** Rejects pairing joins on already-paired devices (F4), enforces canonical public P-256 JWK pinning (F9), checks `revealA.v === 2` (F9), and fails closed if `groupId` exists without `syncKey` (F12).

---

## 4. Secure Key Rotation (Phase 2A — H1, plus F7, F8, M2)

- **Signed rotation bundles (H1):** Key-rotation payloads are canonically serialized and signed with the sender's long-term ECDSA P-256 identity key, binding group ID, sender device ID, `opId`, `deviceSeq`, HLC, `oldKeyEpoch`, `newKeyEpoch`, and wrapped key bundles. Receivers verify against locally pinned unrevoked sender identity keys before applying.
- **Strict rotation invariants (F12):** Non-upsert `key_rotation` actions are rejected un-ACKed; `newKeyEpoch === oldKeyEpoch + 1` is enforced; `ephemeralPubJwk` is sanitized and `bundle.toDeviceId === recipientId` is verified.
- **Lost-ACK recovery (F7):** `#shouldAckDuplicateKeyRotation()` recovers lost ACKs for already-applied rotations only when exact `(opId, senderDeviceId, deviceSeq, hlc)` matches `syncAppliedOps`, the sender is unrevoked, and the ECDSA signature verifies.
- **Durable pending rotation retry (F8):** `pendingRotation` is persisted locally before `pushPackets` and `advanceEpoch`, keeping revoked targets revoked locally and retrying the exact same rotation packet without minting duplicates.
- **Bounded historical key retention (M2, partial):** `previousSyncKeys` is bounded via `prunePreviousSyncKeys()` (`<= 5` prior epochs and `<= 30 days` via `previousSyncKeyReplacedAt`).

---

## 5. Protocol Validation Improvements (Phase 2C — F1, M1, M3, M4)

- **Authenticated `device_meta` & signed roster (F1, M1):** Unknown devices cannot inject themselves into the trusted device store, and existing peers' pinned `identitySignPubJwk` / `identityEcdhPubJwk` cannot be silently overwritten. `rosterSig` and `metaSig` (with `rosterDigest`) are verified against pinned keys before mutating `syncDevices`.
- **Wrapped bundle slot-binding (M3):** `validateWrappedBundleJson()` enforces a strict 9-key allowlist and exact context binding (`v`, `contextId === pairingId`, `fromDeviceId`, `toDeviceId`, `keyEpoch`, `transcriptHash` AAD).
- **Sender-scoped duplicate detection (M4):** `handleSyncPush()` checks `sender_device_id` on duplicate `(group_id, packet_id)` rows (rejecting cross-sender collisions with `packet_id_conflict`) and guards delivery inserts with `WHERE EXISTS` checks.

---

## 6. Backend Hardening (Phase 2D — M7, M8, M9, plus F3, F5, F12)

- **Atomic device limits & bounded D1 fanout (M7, F5):** Enforces `MAX_DEVICES_PER_GROUP = 16` and `PAIR_MAX_ACTIVE_PER_GROUP = 5` atomically inside D1 batches; caps sync-push fanout at `MAX_FANOUT_STATEMENTS_PER_BATCH = 200` statements per `db.batch()`.
- **Strict UTF-8 validation (M8):** Fatal `TextDecoder` errors on request bodies return `400 invalid_encoding` instead of `500 internal_error`.
- **`last_seen_at` throttling & bounded 90-day cleanup (M9, M6 partial):** Throttles `devices.last_seen_at` updates to `10 min` intervals (`LAST_SEEN_THROTTLE_MS`). Hourly cleanup runs bounded deletes (`CLEANUP_DELETE_BATCH_LIMIT = 500` rows/statement) for expired rows, unreferenced revoked devices, and inactive solo/empty groups older than `90 days`.
- **Fail-closed environment checks (F3):** `getRateLimitSalt()` and `assertHttpsOrDev()` allow dev salt or `ALLOW_INSECURE_HTTP=true` **only** when `ENVIRONMENT` is explicitly `"development"` or `"test"`. Missing or misspelled values fail closed.
- **Rate-limit & nonce isolation (M5 partial, F12):** Adds `pair_init_existing` HMAC-IP limiting (`20 / 10 min`) and namespaces member replay nonces under `member:<deviceId>`.
- **Server test typechecking (F13):** `sync-server/package.json` `typecheck` now checks both `tsconfig.json` and `tsconfig.test.json`.

---

## 7. Device Recovery Improvements (Phase 2E — M10, M11, plus F6, L17)

- **Retention-gap & stale-epoch recovery (M10):** Detects when `currentKeyEpoch` exceeds local `keyEpoch` without a usable rotation packet, enters explicit `re_pair_required` state, displays `"Re-pair required to resume sync"` (`sync-repair-banner`) with `Check for Recovery` and `Unlink & Re-pair` controls, preserves all local books/annotations, stops impossible old-epoch pushes, and clears `retention_gap_at` only after confirmed server acceptance.
- **Permanent vs. ephemeral ECDH key separation (M11):** Tracks `identityEcdhVerified` and `ephemeralPairingEcdhJwk`; skips wrapping rotations to unverified/ephemeral peers (`deferredKeyPeerIds`) until their permanent ECDH key arrives via authenticated `device_meta`.
- **UI error surfacing (F6) & conflict resolution on pending books (L17):** Auto-poll halts on fatal tampering errors and warns after consecutive transient failures; `pendingBook` honors `isConflictResolution: true` for `book_notes` and `highlight`.
- **Client applied-op pruning (M6 partial):** `pruneAppliedSyncOpsBefore()` bounds `syncAppliedOps` retention (`60 days`).

---

## 8. G-1 Concurrent Dual-Revocation Protection

Fixed in `src/sync/syncEngine.ts` (`#completePendingRotation()` and `#recoverFromSupersededRotation()`):
- Never treats server `currentKeyEpoch >= newEpoch` as acceptance of this device's rotation packet.
- Marks `pushed: true` only when `pushRes.acceptedOpIds.includes(currentPending.opId)`.
- If a push is rejected when `currentKeyEpoch >= newEpoch`, or `POST /v1/sync/epoch` returns `409 invalid_key_epoch` with `listDevices().currentKeyEpoch >= newEpoch`, discards `pendingRotation` without installing the losing `newSyncKey`, preserves revocation state, and pulls/authenticates the winning peer's rotation (failing closed into `re_pair_required` if delayed, malformed, invalidly signed, or from a revoked sender).
- Verified across 10 edge cases in `sync-server/test/syncEngine.integration.test.ts`.

---

## 9. L-new `advanceEpoch` Lost-Response Recovery

Implemented across D1 migration `0002_epoch_idempotency.sql`, `sync-server/src/handlers/devices.ts`, `src/types/sync.ts`, `src/sync/transport.ts`, and `src/sync/syncEngine.ts`:
- **Root cause:** `POST /v1/sync/epoch` previously stored only `groups.current_key_epoch`. When a request succeeded on D1 and the HTTP response dropped, retrying returned `409 invalid_key_epoch`, causing G-1 protection to discard the device's own winning `pendingRotation` and falsely enter `re_pair_required`.
- **Solution:** Adds two nullable, non-FK columns (`last_epoch_device_id TEXT`, `last_epoch_token TEXT`) on `groups`, written atomically inside `UPDATE groups ... WHERE current_key_epoch = newKeyEpoch - 1`. Clients generate and persist a zero-key, zero-plaintext SHA-256 `rotationToken` (binding `(groupId, deviceId, newEpoch, opId, iv, ciphertext)` for packet rotations or a persisted random nonce for packetless rotations) prior to calling `POST /v1/sync/epoch`.
- **Verification rules:** Idempotent `200 { groupId, currentKeyEpoch, idempotentReplay: true, rotationToken }` is returned **only** when `current_key_epoch === newKeyEpoch`, `last_epoch_device_id === authDevice.deviceId`, and `last_epoch_token` matches `rotationToken` in constant time. Survives peer ACKs that delete the `packets` row and self-heals stale `devices.key_epoch_hint`. Missing, malformed (`400 invalid_hash`), conflicting, other-device, newly joined device, or obsolete-epoch replays strictly return `409 invalid_key_epoch`. Clients reject any `200` confirmation with mismatched `groupId`, `currentKeyEpoch`, or `rotationToken`.
- **Preserves G-1, F7, and F8:** Rival wins still return `409` and trigger `discardSupersededRotation()`. `handleRevokeDevice()` clears `last_epoch_token = NULL` when advancing epoch directly.
- **Trust boundary:** Consistent with the blind-relay model, the relay remains the epoch-ordering coordinator (`groups.current_key_epoch`); a malicious relay lying on `200` could cause split-brain DoS, though it still cannot decrypt data or forge ECDSA rotation signatures.

---

## 10. CSP Report-Only Status (Phase 2G — L1)

- Configured exclusively in `public/_headers` (emitted verbatim to `dist/_headers` during `npm run build`):
  ```text
  Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' blob: data:; img-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self' https://imthereader-sync-relay.aayansayyad168.workers.dev blob:; frame-src 'self' blob:; child-src 'self' blob:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
  ```
- **Enforcement status:** **NOT enforced.** Zero `Content-Security-Policy` enforcement headers exist in `index.html`, `dist/index.html`, `public/_headers`, or `dist/_headers`.
- **Automated validation:** `e2e/csp-report-only.spec.ts` verified EPUB/TXT reading, highlights, bookmarks, notes, fullscreen, sync/pairing, service worker, and offline behavior against `dist/` with zero unexpected violations (only 28 expected `disposition: "report"` loopback test-relay `connect-src` events).
- **Pending before enforcement:** Desktop Firefox, Android Chrome, and iOS Safari/WebKit validation; Vercel header parity (`vercel.json` is not present); policy decision for custom self-hosted relay URLs in `connect-src`.

---

## 11. Automated Verification & Test Results

Executed against the current working tree (all exited `0`):

| Check | Result | Exit Code |
|---|---|---|
| `npx.cmd tsc -b --noEmit` | Passed | `0` |
| `npm.cmd test` (Vitest v4.1.12) | `8 passed (8)` files, `74 passed (74)` tests (`960ms`) | `0` |
| `npm.cmd run build` (Vite v7.3.8) | `1790` modules transformed; `dist/sw.js` & `dist/_headers` emitted | `0` |
| `sync-server` `npm.cmd run typecheck` | Passed (`src/` + `test/` via `tsconfig.test.json`) | `0` |
| `sync-server` `npm.cmd test` | `2 passed (2)` files (`19` relay, `11` integration incl. G-1 & L-new), `30 passed (30)` tests (`2.58s`) | `0` |
| `npx.cmd playwright test --reporter=list` | `43 passed (3.2m)` (incl. `csp-report-only.spec.ts`, `phase2d-sync-ui.spec.ts` 3/3, `phase2e-sync-security-e2e.spec.ts`) | `0` |
| `git diff --check` | Passed (no whitespace/conflict-marker errors) | `0` |

*Not yet tested:* Real-device Desktop Firefox, physical Android Chrome, physical iOS Safari/WebKit, and live production post-cutover v2 smoke tests.

---

## 12. Database Migration Requirements

- **`sync-server/migrations/0001_init.sql`:** Already applied on remote D1 (`imthereader-sync-relay`, ID `987dfedf-70b3-44f5-a69a-44bfbc7ab76b`).
- **`sync-server/migrations/0002_epoch_idempotency.sql`:** **Pending remotely** (confirmed via read-only `wrangler d1 migrations list --remote`).
  - Contains only two additive nullable `ALTER TABLE groups ADD COLUMN ... TEXT;` statements (`last_epoch_device_id`, `last_epoch_token`).
  - No foreign keys, no table rebuild, safe for existing rows and backward-compatible with v1 Worker queries.
  - **Must be applied remotely BEFORE deploying the updated Worker.**
- `sync-server/test/d1SqliteAdapter.ts` applies all `migrations/*.sql` files in sorted order.
- IndexedDB (`DB_VERSION = 2`) requires no migration.

---

## 13. Known Limitations & Deferred Findings

- **M2 (partial, deferred):** `syncKey` remains `extractable: true` (required by Web Crypto export/wrap during pairing and rotation). `previousSyncKeys` retention is bounded (`<= 5`, `<= 30d`).
- **M5 (partial, deferred):** 5-attempt pairing lockout and `pair_init_new` limit (`10 / 10 min`) remain unchanged by design alongside the new `pair_init_existing` limit (`20 / 10 min`) and atomic slot cap.
- **M6 (partial, deferred):** Server 90-day cleanup and client 60-day `syncAppliedOps` pruning are active; `syncTombstones` retention and a "Delete Sync Group" endpoint remain deferred.
- **F10 (Low, deferred):** Single-use `/v1/pair/:pairingId/result` row deletion retained instead of adding a `consumed_at` D1 migration.
- **F12 (Info, deferred):** `0.047%` SAS modulo bias and fail-safe `/reveal` lost-response retry left unchanged for v2 parity.
- **L1 (deferred enforcement):** CSP stays report-only pending cross-browser validation, Vercel parity, and custom-relay `connect-src` decision.
- **L2–L4, L11, L12, L14–L16 (deferred):** Tracked outside this release.
- **Device revocation boundary:** Revoking a device blocks API access immediately (`403 device_revoked`), drops pending deliveries, and rotates the group key epoch; data already decrypted locally on that device before revocation cannot be remotely erased.

---

## 14. Release Roadmap & Remaining Production Prerequisites

### Roadmap Status
- **Phase 2A — H1:** Secure key rotation — **Completed.**
- **Phase 2B — H2:** Device pairing and SAS hardening — **Completed.**
- **Phase 2C — M1, M3, M4:** Protocol validation — **Completed.**
- **Phase 2D — M7, M8, M9:** Backend hardening — **Completed.**
- **Phase 2E — M10, M11:** Device recovery and key rotation — **Completed.**
- **Phase 2F:** Remaining security improvements — **Completed with documented deferrals.**
- **Phase 2G:** Full regression testing and production readiness — **Audit completed; operational cutover pending.**
- **Remediation additions:** G-1 concurrent dual-revocation fix, L1 CSP report-only (`public/_headers`), and L-new `advanceEpoch` lost-response recovery — **Completed in working tree.**

### Remaining Production Prerequisites (Not Yet Completed)
1. Commit and push the reviewed release (`main`).
2. Back up production D1 (`imthereader-sync-relay` export / Time Travel bookmark) and record the live v1 Worker version ID.
3. Apply migration `0002_epoch_idempotency.sql` remotely (`npx wrangler d1 migrations apply imthereader-sync-relay --remote`).
4. Configure a distinct `PAIRING_LOOKUP_SECRET` (≥ 32 CSPRNG bytes) via `npx wrangler secret put PAIRING_LOOKUP_SECRET` and verify via `npx wrangler secret list` (currently only `RATE_LIMIT_SALT` is configured).
5. Verify Cloudflare Pages (and Vercel, if kept active) production environment variable `VITE_SYNC_SERVER_URL=https://imthereader-sync-relay.aayansayyad168.workers.dev`.
6. Deploy the updated Worker and Cloudflare Pages frontend in a coordinated cutover (v2 rejects v1 pairing clients).
7. Verify `GET /v1/health` returns `{"ok":true,"apiVersion":1,"pairingProtocolVersion":2}`, CORS preflights for approved vs. unapproved origins, and `Content-Security-Policy-Report-Only` header delivery on Pages.
8. Test existing v1-paired device sync and fresh v2 two-device pairing (plus revocation/recovery).
9. Complete manual testing on Desktop Firefox, Android Chrome, and iOS Safari/WebKit.
10. Keep CSP strictly report-only until browser validation, Vercel parity, and custom-relay decisions are complete.

---

## 15. Rollback Considerations

- **D1 migration `0002`:** Nullable columns `last_epoch_device_id` and `last_epoch_token` are ignored by the v1 Worker. Do **not** drop columns during an emergency rollback; leave the schema additive and roll back compute only.
- **Worker + Frontend pairing coupling:** Rolling back the Worker to v1 while Pages serves the v2 frontend breaks **new pairing** and L-new `rotationToken` replay. Roll back Worker and Pages **together** if reverting Pairing Protocol v2.
- **`PAIRING_LOOKUP_SECRET` changes:** Adding or rotating `PAIRING_LOOKUP_SECRET` only invalidates in-flight 5-minute pairing codes; existing paired devices and sync groups are unaffected.
- **Client data preservation:** Local IndexedDB (`DB_VERSION = 2`) books, notes, highlights, bookmarks, and reading progress remain intact across rollbacks, revocations, and `re_pair_required` states.
