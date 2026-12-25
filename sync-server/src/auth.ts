import {
  LAST_SEEN_THROTTLE_MS,
  NONCE_TTL_MS,
  RATE_LIMIT_WINDOW_MS,
  REQUEST_CLOCK_SKEW_MS,
  type D1Database,
  type Env,
} from './env.ts';
import {
  hmacSha256Hex,
  validatePublicP256Jwk,
  verifyRequestSignature,
  type PublicP256Jwk,
} from './crypto.ts';
import { ApiError } from './http.ts';
import { assertSafeId } from './validation.ts';

const NONCE_RE = /^[A-Za-z0-9._:-]{16,128}$/;
const TIMESTAMP_RE = /^\d{10,16}$/;

export interface AuthHeaders {
  deviceId: string;
  timestampMs: number;
  nonce: string;
  signatureBase64: string;
}

export interface AuthenticatedDevice {
  deviceId: string;
  groupId: string;
  pubSignJwk: PublicP256Jwk;
  keyEpochHint: number;
  currentKeyEpoch: number;
  retentionGapAt: number | null;
}

interface DeviceJoinRow {
  device_id: string;
  group_id: string;
  pub_sign_jwk: string;
  key_epoch_hint: number;
  revoked_at: number | null;
  retention_gap_at: number | null;
  current_key_epoch: number;
}

export function extractAuthHeaders(request: Request, nowMs: number): AuthHeaders {
  const rawDeviceId = request.headers.get('X-Sync-Device-Id');
  const rawTs = request.headers.get('X-Sync-Timestamp');
  const rawNonce = request.headers.get('X-Sync-Nonce');
  const rawSig = request.headers.get('X-Sync-Signature');

  if (!rawDeviceId || !rawTs || !rawNonce || !rawSig) {
    throw new ApiError(401, 'missing_auth_headers', 'Missing required sync authentication headers.');
  }

  const deviceId = assertSafeId(rawDeviceId.trim(), 'X-Sync-Device-Id');
  const tsTrimmed = rawTs.trim();
  if (!TIMESTAMP_RE.test(tsTrimmed)) {
    throw new ApiError(401, 'invalid_timestamp', 'Invalid X-Sync-Timestamp format.');
  }
  const timestampMs = Number(tsTrimmed);
  if (!Number.isSafeInteger(timestampMs) || Math.abs(nowMs - timestampMs) > REQUEST_CLOCK_SKEW_MS) {
    throw new ApiError(401, 'timestamp_skew', 'Request timestamp is outside the allowed ±5 minute window.');
  }

  const nonce = rawNonce.trim();
  if (!NONCE_RE.test(nonce)) {
    throw new ApiError(401, 'invalid_nonce', 'Invalid X-Sync-Nonce format.');
  }

  const signatureBase64 = rawSig.trim();
  if (signatureBase64.length === 0 || signatureBase64.length > 256) {
    throw new ApiError(401, 'invalid_signature', 'Invalid X-Sync-Signature header.');
  }

  return { deviceId, timestampMs, nonce, signatureBase64 };
}

export async function consumeNonce(
  db: D1Database,
  nonceScopeKey: string,
  nonce: string,
  nowMs: number
): Promise<void> {
  const res = await db
    .prepare(
      'INSERT OR IGNORE INTO request_nonces (device_id, nonce, expires_at) VALUES (?, ?, ?)'
    )
    .bind(nonceScopeKey, nonce, nowMs + NONCE_TTL_MS)
    .run();

  if (res.meta.changes !== 1) {
    throw new ApiError(401, 'replay_detected', 'Request nonce has already been used.');
  }
}

export async function authenticateSelfSignedRequest(params: {
  request: Request;
  env: Env;
  pathname: string;
  rawBody: string;
  publicJwk: PublicP256Jwk;
  nonceNamespace: string;
  nowMs: number;
  onInvalidSignature?: () => Promise<void>;
}): Promise<AuthHeaders> {
  const headers = extractAuthHeaders(params.request, params.nowMs);
  const ok = await verifyRequestSignature({
    publicJwk: params.publicJwk,
    signatureBase64: headers.signatureBase64,
    method: params.request.method,
    pathname: params.pathname,
    rawBody: params.rawBody,
    timestampMs: headers.timestampMs,
    nonce: headers.nonce,
  });

  if (!ok) {
    if (params.onInvalidSignature) {
      await params.onInvalidSignature();
    }
    throw new ApiError(401, 'invalid_signature', 'Request signature verification failed.');
  }

  await consumeNonce(
    params.env.DB,
    `${params.nonceNamespace}:${headers.deviceId}`,
    headers.nonce,
    params.nowMs
  );
  return headers;
}

export async function authenticateMemberDevice(params: {
  request: Request;
  env: Env;
  pathname: string;
  rawBody: string;
  nowMs: number;
}): Promise<AuthenticatedDevice> {
  const headers = extractAuthHeaders(params.request, params.nowMs);
  const row = await params.env.DB.prepare(
    `SELECT d.device_id, d.group_id, d.pub_sign_jwk, d.key_epoch_hint,
            d.revoked_at, d.retention_gap_at, g.current_key_epoch
     FROM devices d
     INNER JOIN groups g ON g.group_id = d.group_id
     WHERE d.device_id = ?`
  )
    .bind(headers.deviceId)
    .first<DeviceJoinRow>();

  if (!row) {
    throw new ApiError(401, 'unknown_device', 'Device is not registered with this relay.');
  }

  if (row.revoked_at !== null) {
    throw new ApiError(403, 'device_revoked', 'This device has been revoked from the sync group.');
  }

  const parsedJwk = await validatePublicP256Jwk(
    JSON.parse(row.pub_sign_jwk) as unknown,
    'sign',
    'stored pubSignJwk'
  );

  const ok = await verifyRequestSignature({
    publicJwk: parsedJwk,
    signatureBase64: headers.signatureBase64,
    method: params.request.method,
    pathname: params.pathname,
    rawBody: params.rawBody,
    timestampMs: headers.timestampMs,
    nonce: headers.nonce,
  });
  if (!ok) {
    throw new ApiError(401, 'invalid_signature', 'Request signature verification failed.');
  }

  await consumeNonce(params.env.DB, `member:${headers.deviceId}`, headers.nonce, params.nowMs);

  // Conditional DB-side throttle avoids write amplification on bursty sync traffic
  // without caching stale auth/revocation state in memory.
  await params.env.DB.prepare(
    'UPDATE devices SET last_seen_at = ? WHERE device_id = ? AND last_seen_at <= ?'
  )
    .bind(params.nowMs, row.device_id, params.nowMs - LAST_SEEN_THROTTLE_MS)
    .run();

  return {
    deviceId: row.device_id,
    groupId: row.group_id,
    pubSignJwk: parsedJwk,
    keyEpochHint: row.key_epoch_hint,
    currentKeyEpoch: row.current_key_epoch,
    retentionGapAt: row.retention_gap_at,
  };
}

function isExplicitDevOrTestEnv(env: Env): boolean {
  const envName = env.ENVIRONMENT?.trim().toLowerCase();
  return envName === 'development' || envName === 'test';
}

function getRateLimitSalt(env: Env): string {
  const configured = env.RATE_LIMIT_SALT?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  if (isExplicitDevOrTestEnv(env)) {
    return 'dev-only-non-production-salt-do-not-use-in-prod';
  }
  throw new ApiError(
    500,
    'server_misconfigured',
    'RATE_LIMIT_SALT secret must be configured (>= 16 characters).'
  );
}

/**
 * Derives the D1 storage lookup key using a server-side secret HMAC so a D1-only
 * dump cannot brute-force pairing lookup IDs offline.
 * When `PAIRING_LOOKUP_SECRET` is configured (non-empty), it must be >= 16 chars
 * or the Worker fails closed (`500 server_misconfigured`) — never silently falling
 * back to `RATE_LIMIT_SALT`. When omitted/empty, falls back to the validated
 * `RATE_LIMIT_SALT` with strict domain separation.
 */
export async function derivePairingStorageLookupId(
  clientLookupId: string,
  env: Env
): Promise<string> {
  const dedicatedRaw = env.PAIRING_LOOKUP_SECRET;
  const dedicated = typeof dedicatedRaw === 'string' ? dedicatedRaw.trim() : '';
  if (dedicated.length > 0 && dedicated.length < 16) {
    throw new ApiError(
      500,
      'server_misconfigured',
      'PAIRING_LOOKUP_SECRET must be at least 16 characters when configured.'
    );
  }
  const secret = dedicated.length >= 16 ? dedicated : getRateLimitSalt(env);
  return hmacSha256Hex(secret, `imthereader-pair-lookup-storage-v2:${clientLookupId}`);
}

export async function getHashedClientKey(
  request: Request,
  env: Env,
  bucket: string
): Promise<string> {
  const ip =
    request.headers.get('CF-Connecting-IP')?.trim() ||
    (env.ALLOW_INSECURE_HTTP === 'true' ? 'local-loopback' : 'unknown');
  const salt = getRateLimitSalt(env);
  return hmacSha256Hex(salt, `${bucket}:${ip}`);
}

export async function enforceEdgeRateLimit(
  request: Request,
  env: Env,
  tier: 'pair' | 'sync'
): Promise<void> {
  const binding = tier === 'pair' ? env.PAIR_RATE_LIMITER : env.SYNC_RATE_LIMITER;
  if (!binding) return;
  const key = await getHashedClientKey(request, env, `edge:${tier}`);
  const { success } = await binding.limit({ key });
  if (!success) {
    throw new ApiError(
      429,
      'rate_limited',
      'Too many requests. Please slow down and try again shortly.',
      { 'Retry-After': '60' }
    );
  }
}

/**
 * Atomic D1-backed sliding-window counter keyed by HMAC-SHA-256(salt, bucket:ip).
 * Guarantees strict cross-PoP enforcement beyond Cloudflare's per-PoP Rate Limiting binding
 * without storing any raw client IP addresses.
 */
export async function enforceDistributedIpRateLimit(params: {
  request: Request;
  env: Env;
  bucket: string;
  limit: number;
  windowMs?: number;
  nowMs: number;
}): Promise<void> {
  const windowMs = params.windowMs ?? RATE_LIMIT_WINDOW_MS;
  const bucketKey = await getHashedClientKey(params.request, params.env, params.bucket);
  const newWindowEnd = params.nowMs + windowMs;

  const row = await params.env.DB.prepare(
    `INSERT INTO ip_rate_limits (bucket_key, count, window_end)
     VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE WHEN ip_rate_limits.window_end <= ? THEN 1 ELSE ip_rate_limits.count + 1 END,
       window_end = CASE WHEN ip_rate_limits.window_end <= ? THEN ? ELSE ip_rate_limits.window_end END
     RETURNING count, window_end`
  )
    .bind(bucketKey, newWindowEnd, params.nowMs, params.nowMs, newWindowEnd)
    .first<{ count: number; window_end: number }>();

  if (row && row.count > params.limit) {
    const retryAfterSec = Math.max(1, Math.ceil((row.window_end - params.nowMs) / 1000));
    throw new ApiError(
      429,
      'rate_limited',
      'Too many pairing requests from this address. Please try again later.',
      { 'Retry-After': String(retryAfterSec) }
    );
  }
}
