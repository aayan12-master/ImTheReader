# ImTheReader Encrypted Metadata Sync Relay (`sync-server`)

Standalone, zero-runtime-dependency **Cloudflare Workers + D1 (SQLite)** relay server for ImTheReader's code-based metadata synchronization.

> **Zero-plaintext design:** This server never accepts, inspects, or stores `.epub`/`.txt` ebook files, full book contents, plaintext titles, authors, notes, quotes, encryption keys, or raw client IP addresses. It only coordinates pairing slots, device public signing keys (`ECDSA P-256`), opaque AES-GCM-256 ciphertexts (capped at 256 KB per packet / 1 MB per batch / 25 MB pending mailbox per group), per-device ACK tracking, replay nonces, and TTL cleanup.

See [API_CONTRACT.md](./API_CONTRACT.md) for the exact HTTP, signature, packet, and error specification.

---

## Verified Cloudflare Platform & Free-Tier Limits

Verified against official Cloudflare documentation (`developers.cloudflare.com`):

| Resource | Free Plan Limit | How This Relay Stays Within It |
| --- | --- | --- |
| Worker requests | 100,000 / day | Local-first pull/push (no constant polling) |
| Worker CPU time | 10 ms / invocation | Native Web Crypto (`ECDSA P-256` / `SHA-256`), ≤ 50 packets/batch |
| Worker memory | 128 MB / isolate | Streaming body byte cap (`64 KB` control / `1 MB` push) |
| Cron Triggers | 5 / account | Uses 1 hourly cron (`0 * * * *`) |
| D1 databases | 10 / account, 500 MB per DB (5 GB total) | Ciphertext rows are deleted immediately once all active peers ACK |
| D1 rows read / written | 5M read / 100k written per day | Indexed lookups & immediate ACK deletion |
| D1 queries / invocation | 50 (`db.batch()` counts as **1** query!) | Push fanout, ACK deletion, approve, and cleanup run inside `db.batch()` |
| D1 bound params / statement | 100 | `IN (...)` clauses chunked to `50` items max |
| D1 SQL length / row size | 100 KB SQL / 2 MB row | Packet ciphertext hard-capped at `256 KB` (~`342 KB` base64) |
| Rate Limiting binding | Available on Free plan; `period` must be `10` or `60` s, per-PoP approximate | Paired with D1 HMAC-IP bucket (`10 / 10 min`) for exact cross-PoP pairing limits |

---

## Environment Variables & Secrets

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `DB` | D1 binding | Yes | Bound in `wrangler.jsonc` (`imthereader-sync-relay`) |
| `PAIR_RATE_LIMITER` | Rate Limit binding | Recommended | Fast edge shield (`10 req / 60 s`) on pairing endpoints |
| `SYNC_RATE_LIMITER` | Rate Limit binding | Recommended | Fast edge shield (`120 req / 60 s`) on sync/device endpoints |
| `ENVIRONMENT` | Plain var | Yes | Must be `"production"` in production. Only explicit `"development"` or `"test"` enables the local dev salt or `ALLOW_INSECURE_HTTP`. Missing or misspelled values fail closed (`500`). |
| `ALLOWED_ORIGINS` | Plain var | Yes | Comma-separated **exact** HTTPS origins allowed by CORS (never `*` in production) |
| `ALLOW_INSECURE_HTTP` | Plain var | Local only | Must be unset or `"false"` in production; honored **only** when `ENVIRONMENT` is `"development"` or `"test"` |
| `RATE_LIMIT_SALT` | **Secret** | Yes (prod) | Random ≥ 16-char secret (32 random bytes / 64 hex recommended) used to HMAC-hash client IPs before storing rate-limit buckets. Fails closed (`500`) if missing or `< 16` chars outside `"development"`/`"test"`. |
| `PAIRING_LOOKUP_SECRET` | **Secret** | **Yes (all environments)** | Dedicated random ≥ 16-char secret (32 random bytes / 64 hex recommended) for server-side HMAC derivation of `pairings.lookup_id`. **Required in every environment, including local development and tests.** Missing, empty, whitespace-only, or `< 16`-char values fail closed with `500 server_misconfigured`. `RATE_LIMIT_SALT` is never used for pairing lookup derivation. |

**Never commit secrets or `.dev.vars`.** Only `.dev.vars.example` belongs in Git.

---

## Pairing Protocol v2 & Coordinated Cutover

This relay enforces **Pairing Protocol v2** (`pairingProtocolVersion: 2` in `GET /v1/health`):
- 12-character Crockford Base32 pairing codes (60 bits CSPRNG entropy) with server-secret HMAC `lookup_id`.
- Mandatory two-party **commit-before-reveal** via `POST /v1/pair/:pairingId/reveal` binding both devices' long-term ECDSA signing keys (`pubSignA`, `pubSignB`) and long-term ECDH identity keys (`idEcdhPubA`, `idEcdhPubB`), strictly rejecting reuse of ephemeral pairing keys as permanent identity keys.
- Transcript-bound 6-digit SAS verification and confirmation required on **both** devices.
- Strict v1 downgrade rejection (`400 unsupported_pairing_version`) across `/v1/pair/init`, `/v1/pair/claim`, `/v1/pair/:id/reveal`, and `/v1/pair/:id/approve`.

**Coordinated client/server cutover:** Because v2 rejects v1 pairing clients, configure `PAIRING_LOOKUP_SECRET` first, then deploy the updated `sync-server` Worker and the updated frontend (`dist`) together. Existing paired devices continue syncing encrypted v1 packets across the cutover; only pairing requires v2 on both sides.

---

## Local Verification (No Cloudflare Account Needed)

From `sync-server/`:

```powershell
# TypeScript strict check for src/ (and test/ via tsconfig.test.json)
npm run typecheck

# Integration & security tests (real Node node:sqlite + real Web Crypto + client crypto)
npm test
```

From the repository root:

```powershell
npx tsc -b --noEmit
npm test
npm run build
npx playwright test --reporter=list
```

---

## Cloudflare Deployment Steps

Requires Node.js and a Cloudflare account (Free tier works).

1. **Authenticate Wrangler** (one-time):
   ```bash
   cd sync-server
   npx wrangler login
   ```

2. **Create the D1 database:**
   ```bash
   npx wrangler d1 create imthereader-sync-relay
   ```
   Copy the returned `database_id` into `sync-server/wrangler.jsonc` replacing `<REPLACE_WITH_D1_DATABASE_ID>`.

3. **Set your real frontend origin(s)** in `sync-server/wrangler.jsonc`:
   ```jsonc
   "ALLOWED_ORIGINS": "https://your-imthereader-domain.example"
   ```

4. **Apply D1 schema migrations** (`0001_init.sql` and `0002_epoch_idempotency.sql`):
   ```bash
   npx wrangler d1 migrations apply imthereader-sync-relay --remote
   ```
   *(For local `wrangler dev`, use `--local`.)*

5. **Set production secrets** (generate each separately with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`):
   ```bash
   npx wrangler secret put RATE_LIMIT_SALT
   npx wrangler secret put PAIRING_LOOKUP_SECRET
   ```

6. **Deploy the Worker:**
   ```bash
   npx wrangler deploy
   ```

7. **Verify deployment:**
   ```bash
   curl https://<your-worker-url>/v1/health
   # Expected: {"ok":true,"apiVersion":1,"pairingProtocolVersion":2}
   ```

8. **Local Wrangler dev testing:**
   Copy `.dev.vars.example` to `.dev.vars` and fill **both** a local random `RATE_LIMIT_SALT` and a distinct local random `PAIRING_LOOKUP_SECRET` (each ≥ 16 characters; 32 random bytes / 64 hex recommended). Local development and tests must provide their own dedicated `PAIRING_LOOKUP_SECRET` — missing, empty, whitespace-only, or `< 16`-char values fail closed with `500 server_misconfigured` in every environment. Then run:
   ```bash
   npx wrangler d1 migrations apply imthereader-sync-relay --local
   npx wrangler dev
   ```

## Security & Operational Notes

- **Zero raw IPs persisted:** `CF-Connecting-IP` is passed through `HMAC-SHA-256(RATE_LIMIT_SALT, bucket:ip)` before touching D1.
- **No sensitive logs & observability policy (`N3`):** Only `{ route, status, error }` JSON warnings are logged on errors — never bodies, ciphertexts, device IDs, lookup IDs, nonces, or IPs. `observability.enabled` remains `false` in `wrangler.jsonc` because Cloudflare's default `invocation_logs: true` records request URLs (which contain path IDs on `/v1/pair/:id/*` and `/v1/devices/:id/revoke`) and only auto-redacts header names matching `cookie`/`set-cookie`/`auth`/`jwt`/`key`/`secret`/`token` (leaving `X-Sync-Device-Id`, `X-Sync-Timestamp`, `X-Sync-Nonce`, `X-Sync-Signature`, and routing headers outside that pattern). If observability is enabled later, start with `"invocation_logs": false` and verify actual output via `wrangler tail` on a non-production Worker before enabling in production:
  ```jsonc
  "observability": {
    "enabled": true,
    "logs": {
      "enabled": true,
      "invocation_logs": false,
      "head_sampling_rate": 1,
      "persist": true
    }
  }
  ```
- **Device revocation limitation:** Revoking a device blocks API access immediately (`403 device_revoked`), drops pending deliveries, and coordinates `keyEpoch` rotation; data already decrypted locally on the revoked device before revocation cannot be remotely erased.
- **Key loss:** If all paired devices are lost simultaneously, encrypted packets on the relay are unrecoverable by design. Users should continue exporting offline **Metadata Backup & Restore** files.
- **Quota exhaustion:** Exceeding Cloudflare Free tier limits temporarily pauses sync (`429`/`503`); local reading in ImTheReader remains unaffected.
