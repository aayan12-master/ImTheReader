import type { Env } from './env.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extraHeaders?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    extraHeaders?: Record<string, string>
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extraHeaders = extraHeaders;
  }
}

const ALLOWED_HEADERS = [
  'Content-Type',
  'X-Sync-Device-Id',
  'X-Sync-Timestamp',
  'X-Sync-Nonce',
  'X-Sync-Signature',
].join(', ');

export function resolveCorsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  const allowlist = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (allowlist.includes(origin)) {
    return origin;
  }
  throw new ApiError(403, 'origin_not_allowed', 'Origin is not permitted by CORS policy.');
}

export function buildResponseHeaders(
  corsOrigin: string | null,
  isHttps: boolean,
  extra?: Record<string, string>
): Headers {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  if (isHttps) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (corsOrigin) {
    headers.set('Access-Control-Allow-Origin', corsOrigin);
    headers.set('Vary', 'Origin');
  }
  return headers;
}

export function jsonResponse(
  data: unknown,
  status: number,
  corsOrigin: string | null,
  isHttps: boolean,
  extraHeaders?: Record<string, string>
): Response {
  const headers = buildResponseHeaders(corsOrigin, isHttps, extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

export function corsPreflightResponse(
  corsOrigin: string | null,
  isHttps: boolean
): Response {
  const headers = buildResponseHeaders(corsOrigin, isHttps);
  if (corsOrigin) {
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    headers.set('Access-Control-Max-Age', '86400');
  }
  return new Response(null, { status: 204, headers });
}

export function assertHttpsOrDev(url: URL, env: Env): boolean {
  const isHttps = url.protocol === 'https:';
  const envName = env.ENVIRONMENT?.trim().toLowerCase();
  const allowInsecure =
    env.ALLOW_INSECURE_HTTP === 'true' &&
    (envName === 'development' || envName === 'test');
  if (!isHttps && !allowInsecure) {
    throw new ApiError(400, 'https_required', 'HTTPS is required for all relay requests.');
  }
  return isHttps;
}

export function assertJsonContentType(request: Request): void {
  const raw = request.headers.get('Content-Type') ?? '';
  const mediaType = raw.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new ApiError(
      415,
      'unsupported_media_type',
      'Content-Type must be application/json.'
    );
  }
}

export async function readBodyTextWithLimit(
  request: Request,
  maxBytes: number
): Promise<string> {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      throw new ApiError(400, 'invalid_content_length', 'Invalid Content-Length header.');
    }
    const declaredLength = Number(contentLengthHeader.trim());
    if (declaredLength > maxBytes) {
      throw new ApiError(
        413,
        'payload_too_large',
        `Request body exceeds ${maxBytes} byte limit.`
      );
    }
  }

  if (!request.body) {
    return '';
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ApiError(
          413,
          'payload_too_large',
          `Request body exceeds ${maxBytes} byte limit.`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(merged);
  } catch {
    throw new ApiError(400, 'invalid_encoding', 'Request body must be valid UTF-8.');
  }
}

export function parseJsonObject(rawBody: string): Record<string, unknown> {
  if (rawBody.trim().length === 0) {
    throw new ApiError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ApiError(400, 'invalid_json', 'Malformed JSON request body.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Emits coarse operational telemetry only — never request bodies, ciphertexts,
 * lookupIds, deviceIds, nonces, or client IP addresses.
 */
export function logCoarseEvent(
  routePattern: string,
  status: number,
  errorCode?: string
): void {
  if (errorCode) {
    console.warn(JSON.stringify({ route: routePattern, status, error: errorCode }));
  }
}
