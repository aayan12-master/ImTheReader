# ImTheReader — Release Notes (Encrypted Sync Hardening & Production History)

**Release status:** **Deployed to production** (initial v2 cutover at `46ed187`, followed by frontend stability releases `10571e1` and `dfa89d7`). Phase 3B, Phase 3C-1, and Phase 3C-2 hardening changes are **locally implemented and unreleased**, awaiting review before commit or deployment.

**Official production host:** Cloudflare Pages — `https://imthereader.pages.dev` (Vercel `https://imthereader.vercel.app` is slated for retirement; see Section 14).

**Released baseline commits (`main`):**
- `46ed187ebfc867eeacf6f292fc062032202db3cf` (`Release: harden encrypted sync and device recovery`) — Phases 2A–2G, G-1, L1 CSP report-only, L-new `advanceEpoch` lost-response recovery.
- `10571e1c7e8328c0f80c70cb6dc7bbf1e0d5f0a4` (`Fix production refresh stability and device presence`) — hardened `public/sw.js`, `Cache-Control` headers, `ErrorBoundary`, guarded `vite:preloadError`, monotonic `refreshDevicePresence()`.
- `dfa89d732095eedeb471495b37122e9c457d7041` (`Fix Cloudflare Pages service worker installation`) — canonical `./` shell fetch avoiding Cloudflare Pages `308 /index.html -> /` SW install failure, transient critical-asset retry, legacy cache retention, and `reg.update()` before guarded/manual reloads.

> **Status Distinction**
> - **Deployed in production (Backend & D1):** Remote D1 `imthereader-sync-relay` has both `0001_init.sql` and `0002_epoch_idempotency.sql` applied; both `PAIRING_LOOKUP_SECRET` and `RATE_LIMIT_SALT` are configured (names only); Worker `imthereader-sync-relay` (`https://imthereader-sync-relay.aayansayyad168.workers.dev`) runs version `d5cf3eef-3616-4c68-aa84-364c0c789c75` (prior v1 version: `5c7d62b2-02f5-4b9e-bce3-22e35a6957e9`), returning `200 {"ok":true,"apiVersion":1,"pairingProtocolVersion":2}` on `GET /v1/health`.
> - **Deployed in production (Frontend — Cloudflare Pages):** `46ed187` (`9539e1d2-d226-49ab-85d8-a8fa217c2405`), `10571e1` (`84cb5d8c-ce98-4a95-9fc4-243dbe500b85`), and `dfa89d7` (`28b2f0b4-78d5-4f3c-8667-ea449b2b5eca`) deployed to `https://imthereader.pages.dev`.
> - **Phases 3B, 3C-1, and 3C-2 (local, unreleased):** `L16` atomic conflict resolution, `N2` 5-minute future `lastSeenAt` rejection, `N5` documentation updates, `N1` Vercel retirement preparation (Worker `ALLOWED_ORIGINS` unchanged in this task), mandatory dedicated `PAIRING_LOOKUP_SECRET` enforcement (Phase 3C-1), `L11` `encDeviceInfoB` removal/rejection, `N4` atomic `key_epoch_hint` race fix, and `N3` observability kept disabled (Phase 3C-2).
> - **Still pending manual verification / future config:** Desktop Firefox, physical Android Chrome, and physical iOS Safari/WebKit testing, custom-relay `connect-src` decision before CSP enforcement (`L1`), and removing `https://imthereader.vercel.app` from `sync-server/wrangler.jsonc` `ALLOWED_ORIGINS` in a future Worker config change.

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
- **Keyed lookup IDs:** Relay derives stored `pairings.lookup_id` using HMAC-SHA-256 with the dedicated `PAIRING_LOOKUP_SECRET`. (Phase 3C-1, local/unreleased: removed the `RATE_LIMIT_SALT` fallback so `PAIRING_LOOKUP_SECRET` ≥ 16 trimmed chars is mandatory in every environment and missing/empty/whitespace/short values fail closed with `500 server_misconfigured`.)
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
- **Automated validation:** `e2e/csp-report-only.spec.ts` verified EPUB/TXT reading, highlights, bookmarks, notes, fullscreen, sync/pairing, service worker, and offline behavior against `dist/` with zero unexpected violations (only 36 expected `disposition: "report"` loopback test-relay `connect-src` events).
- **Pending before enforcement:** Desktop Firefox, Android Chrome, and iOS Safari/WebKit validation; live `imthereader.pages.dev` header/violation observation; policy decision for custom self-hosted relay URLs in `connect-src`. (Cloudflare Pages is the official production host; Vercel is slated for retirement — no `vercel.json` is planned.)

---

## 11. Automated Verification & Release History

**Production cutover (`46ed187`) verification results** (all exit code `0`):

| Check | Result | Exit Code |
|---|---|---|
| `npx.cmd tsc -b --noEmit` | Passed | `0` |
| `npm.cmd test` (Vitest v4.1.12) | `8 passed (8)` files, `74 passed (74)` tests (`960ms`) | `0` |
| `npm.cmd run build` (Vite v7.3.8) | `1790` modules transformed; `dist/sw.js` & `dist/_headers` emitted | `0` |
| `sync-server` `npm.cmd run typecheck` | Passed (`src/` + `test/` via `tsconfig.test.json`) | `0` |
| `sync-server` `npm.cmd test` | `2 passed (2)` files (`19` relay, `11` integration incl. G-1 & L-new), `30 passed (30)` tests (`2.58s`) | `0` |
| `npx.cmd playwright test --reporter=list` | `43 passed (3.2m)` (incl. `csp-report-only.spec.ts`, `phase2d-sync-ui.spec.ts` 3/3, `phase2e-sync-security-e2e.spec.ts`) | `0` |
| `git diff --check` | Passed (no whitespace/conflict-marker errors) | `0` |

**Subsequent Cloudflare Pages frontend stability releases:**
- **`10571e1`** (`84cb5d8c-ce98-4a95-9fc4-243dbe500b85`): hardened `public/sw.js`, `Cache-Control` headers, `ErrorBoundary`, guarded `vite:preloadError`, and monotonic `refreshDevicePresence()` via `GET /v1/devices` (root Vitest `9/9` `75/75`, `sync-server` Vitest `2/2` `31/31`, Playwright `46/46`).
- **`dfa89d7`** (`28b2f0b4-78d5-4f3c-8667-ea449b2b5eca`): fixed Cloudflare Pages `308 /index.html -> /` service-worker install failure by fetching canonical `./`, added transient retry for critical precache assets, retained legacy pre-meta cache on first upgrade, and added `reg.update()` before guarded/manual reloads (root Vitest `9/9` `75/75`, `sync-server` Vitest `2/2` `31/31`, Playwright `48/48`).

*Not yet tested:* Real-device Desktop Firefox, physical Android Chrome, and physical iOS Safari/WebKit live HTTPS v2 validation.

---

## 12. Database Migration Status

- **`sync-server/migrations/0001_init.sql`:** **Applied remotely** on D1 `imthereader-sync-relay` (`987dfedf-70b3-44f5-a69a-44bfbc7ab76b`).
- **`sync-server/migrations/0002_epoch_idempotency.sql`:** **Applied remotely** during the `46ed187` cutover (verified `No migrations to apply!`, `0` FK violations, unchanged row counts).
  - Pre-0002 remote D1 backup recorded as `imthereader-sync-relay-pre-0002-20261225T0839Z.sql` (SHA-256 `2396F19B4C8DCB2BA4A61E7B7CFD372E81ABB483D8AB5644A3A08E8A36861671`).
  - Contains only two additive nullable `ALTER TABLE groups ADD COLUMN ... TEXT;` statements (`last_epoch_device_id`, `last_epoch_token`), with no foreign keys and full backward compatibility with v1 queries.
- `sync-server/test/d1SqliteAdapter.ts` applies all `migrations/*.sql` files in sorted order.
- IndexedDB (`DB_VERSION = 2`) requires no migration.

---

## 13. Known Limitations, Phases 3B–3C-2 Local Work & Deferred Findings

- **Phase 3B (local, unreleased):**
  - **L16:** `resolveConflict()` refactored to execute its conflict read, book/highlight update, `syncOutbox` enqueue (preserving `isConflictResolution: true`), and `resolved: true` write inside one atomic IndexedDB transaction (`runAtomicConflictResolutionTransaction()`), with zero `DB_VERSION` change.
  - **N2:** `refreshDevicePresence()` rejects future `lastSeenAt` timestamps beyond `now + 5 minutes`, preserving monotonic updates and pinned-device checks.
  - **N5:** Updated `RELEASE_NOTES.md` and `sync-server/README.md`. *(Phase 3C-1 superseded the earlier Phase 3B pairing-secret fallback documentation: `PAIRING_LOOKUP_SECRET` is now mandatory in every environment, and `RATE_LIMIT_SALT` is never used as a fallback.)*
  - **N1 (prep only):** Designated Cloudflare Pages (`https://imthereader.pages.dev`) as the official production host and documented Vercel retirement; Worker `sync-server/wrangler.jsonc` `ALLOWED_ORIGINS` is **not** changed yet.
- **Phase 3C-1 / 3C-2 (local, unreleased):**
  - **Phase 3C-1:** Removed `RATE_LIMIT_SALT` fallback from `derivePairingStorageLookupId()`; `PAIRING_LOOKUP_SECRET` (≥ 16 trimmed chars) is mandatory in every environment.
  - **L11:** Removed unused `encDeviceInfoB` from client transport types, status response, and server validation; non-null `encDeviceInfoB` on `POST /v1/pair/claim` is rejected with `400 invalid_device_info` while keeping the nullable `enc_device_info` column untouched in `0001_init.sql`.
  - **N4:** Guarded `devices.key_epoch_hint` updates before conditional `groups.current_key_epoch` bumps inside atomic batches in `handleRevokeDevice()` (and returned actual D1 `current_key_epoch` when a conditional update loses a race).
  - **N3 (kept disabled):** Left `observability.enabled: false` in `sync-server/wrangler.jsonc` pending explicit `invocation_logs: false` live-tail privacy verification (see `sync-server/README.md`).
- **M2 (partial, deferred):** `syncKey` remains `extractable: true` (required by Web Crypto export/wrap during pairing and rotation). `previousSyncKeys` retention is bounded (`<= 5`, `<= 30d`).
- **M5 (partial, deferred):** 5-attempt pairing lockout and `pair_init_new` limit (`10 / 10 min`) remain unchanged by design alongside the `pair_init_existing` limit (`20 / 10 min`) and atomic slot cap.
- **M6 (partial, deferred):** Server 90-day cleanup and client 60-day `syncAppliedOps` pruning are active; `syncTombstones` retention and a "Delete Sync Group" endpoint remain deferred.
- **F10 (Low, deferred):** Single-use `/v1/pair/:pairingId/result` row deletion retained instead of adding a `consumed_at` D1 migration.
- **F12 (Info, deferred):** `0.047%` SAS modulo bias and fail-safe `/reveal` lost-response retry left unchanged for v2 parity.
- **L1 (deferred enforcement):** CSP stays report-only pending cross-browser validation and custom-relay `connect-src` decision.
- **L2–L4, L12, L14–L15 (deferred):** Tracked outside Phases 3B–3C-2.
- **Device revocation boundary:** Revoking a device blocks API access immediately (`403 device_revoked`), drops pending deliveries, and rotates the group key epoch; data already decrypted locally on that device before revocation cannot be remotely erased.

---

## 14. Release Roadmap & Remaining Actions

### Roadmap Status
- **Phase 2A — H1:** Secure key rotation — **Completed & deployed.**
- **Phase 2B — H2:** Device pairing and SAS hardening — **Completed & deployed.**
- **Phase 2C — M1, M3, M4:** Protocol validation — **Completed & deployed.**
- **Phase 2D — M7, M8, M9:** Backend hardening — **Completed & deployed.**
- **Phase 2E — M10, M11:** Device recovery and key rotation — **Completed & deployed.**
- **Phase 2F:** Remaining security improvements — **Completed & deployed (with documented deferrals).**
- **Phase 2G:** Full regression testing, production cutover (`46ed187`), and frontend stability releases (`10571e1`, `dfa89d7`) — **Deployed.**
- **Phase 3A:** Final security gap review — **Completed (read-only).**
- **Phase 3B:** Targeted hardening (`L16`, `N2`, `N5`, `N1` prep) — **Locally implemented, unreleased.**
- **Phase 3C-1:** Mandatory dedicated `PAIRING_LOOKUP_SECRET` enforcement (no `RATE_LIMIT_SALT` fallback) — **Locally implemented, unreleased.**
- **Phase 3C-2:** Remaining Worker hardening (`L11`, `N4`, `N3` kept disabled) — **Locally implemented, unreleased.**

### Completed Cutover Steps (`46ed187`)
1. Released `46ed187` to `main` and pushed to `origin/main`.
2. Exported and checksum-verified remote D1 backup `imthereader-sync-relay-pre-0002-20261225T0839Z.sql`.
3. Applied `0002_epoch_idempotency.sql` remotely on `imthereader-sync-relay`.
4. Configured distinct `PAIRING_LOOKUP_SECRET` (32 CSPRNG bytes) alongside existing `RATE_LIMIT_SALT` (names only verified via `wrangler secret list`).
5. Deployed Worker version `d5cf3eef-3616-4c68-aa84-364c0c789c75` and verified `GET /v1/health` (`pairingProtocolVersion: 2`), CORS, `401` unauth, `400` v1 downgrade, and `400` malformed UTF-8.
6. Deployed Cloudflare Pages `imthereader` (`9539e1d2-d226-49ab-85d8-a8fa217c2405`, followed by `10571e1` → `84cb5d8c-ce98-4a95-9fc4-243dbe500b85` and `dfa89d7` → `28b2f0b4-78d5-4f3c-8667-ea449b2b5eca`).

### Remaining Manual / Future Operational Items
1. Complete manual live testing on Desktop Firefox, physical Android Chrome, and physical iOS Safari/WebKit against `https://imthereader.pages.dev` (including confirming live `Content-Security-Policy-Report-Only` headers and absence of enforcing `Content-Security-Policy`).
2. **Future Worker config change (not executed in Phase 3B):** Remove `https://imthereader.vercel.app` from `sync-server/wrangler.jsonc` `ALLOWED_ORIGINS` so only `https://imthereader.pages.dev` is allowed, then redeploy the Worker and disconnect/retire the Vercel project.
3. Decide whether custom self-hosted relay URLs must be permitted in `connect-src` before promoting CSP from report-only to enforce mode (`L1`).
4. Review and release the locally implemented Phase 3B, Phase 3C-1, and Phase 3C-2 changes once verified.

---

## 15. Rollback Considerations

- **D1 migration `0002`:** Nullable columns `last_epoch_device_id` and `last_epoch_token` are ignored by the v1 Worker. Do **not** drop columns during an emergency rollback; leave the schema additive and roll back compute only.
- **Worker + Frontend pairing coupling:** Rolling back the Worker to v1 while Pages serves the v2 frontend breaks **new pairing** and L-new `rotationToken` replay. Roll back Worker and Pages **together** if reverting Pairing Protocol v2.
- **`PAIRING_LOOKUP_SECRET` changes:** Adding or rotating `PAIRING_LOOKUP_SECRET` only invalidates in-flight 5-minute pairing codes; existing paired devices and sync groups are unaffected.
- **Rollback references:** Prior v1 Worker version ID `5c7d62b2-02f5-4b9e-bce3-22e35a6957e9`; pre-0002 remote D1 backup `imthereader-sync-relay-pre-0002-20261225T0839Z.sql` (SHA-256 `2396F19B4C8DCB2BA4A61E7B7CFD372E81ABB483D8AB5644A3A08E8A36861671`).
- **Client data preservation:** Local IndexedDB (`DB_VERSION = 2`) books, notes, highlights, bookmarks, and reading progress remain intact across rollbacks, revocations, and `re_pair_required` states.
