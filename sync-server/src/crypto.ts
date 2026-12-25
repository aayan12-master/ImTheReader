import { ApiError } from './http.ts';

const encoder = new TextEncoder();

export interface PublicP256Jwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function decodeBase64Strict(value: string, maxDecodedBytes: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError(400, 'invalid_base64', 'Expected non-empty base64 string.');
  }
  const maxEncodedLen = Math.ceil(maxDecodedBytes / 3) * 4 + 4;
  if (value.length > maxEncodedLen) {
    throw new ApiError(413, 'payload_too_large', 'Encoded binary field exceeds limit.');
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new ApiError(400, 'invalid_base64', 'Malformed base64 encoding.');
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new ApiError(400, 'invalid_base64', 'Failed to decode base64 string.');
  }
  if (binary.length > maxDecodedBytes) {
    throw new ApiError(413, 'payload_too_large', 'Decoded binary field exceeds limit.');
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeBase64UrlExact32(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new ApiError(400, 'invalid_jwk', `Invalid P-256 coordinate: ${fieldName}.`);
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '=';
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new ApiError(400, 'invalid_jwk', `Malformed base64url coordinate: ${fieldName}.`);
  }
  if (binary.length !== 32) {
    throw new ApiError(400, 'invalid_jwk', `P-256 coordinate ${fieldName} must be 32 bytes.`);
  }
  return value;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    toArrayBuffer(encoder.encode(message))
  );
  return bytesToHex(new Uint8Array(sig));
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  if (bytesA.byteLength !== bytesB.byteLength) {
    return false;
  }
  const subtleWithTiming = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (typeof subtleWithTiming.timingSafeEqual === 'function') {
    return subtleWithTiming.timingSafeEqual(bytesA, bytesB);
  }
  let diff = 0;
  for (let i = 0; i < bytesA.byteLength; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

/**
 * Validates that a JWK is strictly a PUBLIC P-256 key (never accepts private `d`),
 * and verifies the coordinates represent a valid curve point via Web Crypto import.
 */
export async function validatePublicP256Jwk(
  raw: unknown,
  role: 'sign' | 'ecdh',
  label: string
): Promise<PublicP256Jwk> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'invalid_jwk', `${label} must be a JWK object.`);
  }
  const obj = raw as Record<string, unknown>;
  if ('d' in obj) {
    throw new ApiError(400, 'invalid_jwk', `${label} must not contain private key material.`);
  }
  if (obj.kty !== 'EC' || obj.crv !== 'P-256') {
    throw new ApiError(400, 'invalid_jwk', `${label} must be an EC P-256 public key.`);
  }
  if (Array.isArray(obj.key_ops)) {
    const ops = obj.key_ops.map((item) => String(item));
    if (ops.includes('sign') || ops.includes('deriveBits') || ops.includes('deriveKey')) {
      throw new ApiError(400, 'invalid_jwk', `${label} must not declare private key_ops.`);
    }
  }
  const x = decodeBase64UrlExact32(obj.x, `${label}.x`);
  const y = decodeBase64UrlExact32(obj.y, `${label}.y`);
  const sanitized: PublicP256Jwk = { kty: 'EC', crv: 'P-256', x, y };

  try {
    await crypto.subtle.importKey(
      'jwk',
      sanitized,
      role === 'sign'
        ? { name: 'ECDSA', namedCurve: 'P-256' }
        : { name: 'ECDH', namedCurve: 'P-256' },
      false,
      role === 'sign' ? ['verify'] : []
    );
  } catch {
    throw new ApiError(400, 'invalid_jwk', `${label} is not a valid P-256 public key point.`);
  }

  return sanitized;
}

export function canonicalizeJwk(jwk: PublicP256Jwk): string {
  return JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
}

function jwkCoordsObj(jwk: PublicP256Jwk): PublicP256Jwk {
  return {
    crv: 'P-256',
    kty: 'EC',
    x: jwk.x,
    y: jwk.y,
  };
}

export function canonicalizePairingCommitA(params: {
  groupId: string;
  initiatorDeviceId: string;
  pubSignA: PublicP256Jwk;
  idEcdhPubA: PublicP256Jwk;
  ePubA: PublicP256Jwk;
  nonceA: string;
}): string {
  return JSON.stringify({
    ePubA: jwkCoordsObj(params.ePubA),
    groupId: params.groupId,
    idEcdhPubA: jwkCoordsObj(params.idEcdhPubA),
    initiatorDeviceId: params.initiatorDeviceId,
    nonceA: params.nonceA,
    pubSignA: jwkCoordsObj(params.pubSignA),
    purpose: 'pair_commit_a',
    v: 2,
  });
}

export function canonicalizePairingCommitB(params: {
  claimerDeviceId: string;
  pubSignB: PublicP256Jwk;
  idEcdhPubB: PublicP256Jwk;
  ePubB: PublicP256Jwk;
  nonceB: string;
}): string {
  return JSON.stringify({
    claimerDeviceId: params.claimerDeviceId,
    ePubB: jwkCoordsObj(params.ePubB),
    idEcdhPubB: jwkCoordsObj(params.idEcdhPubB),
    nonceB: params.nonceB,
    pubSignB: jwkCoordsObj(params.pubSignB),
    purpose: 'pair_commit_b',
    v: 2,
  });
}

export function canonicalizePairingRevealAMessage(params: {
  pairingId: string;
  groupId: string;
  initiatorDeviceId: string;
  claimerDeviceId: string;
  pubSignA: PublicP256Jwk;
  pubSignB: PublicP256Jwk;
  idEcdhPubA: PublicP256Jwk;
  commitA: string;
  commitB: string;
  ePubA: PublicP256Jwk;
  nonceA: string;
}): string {
  return JSON.stringify({
    claimerDeviceId: params.claimerDeviceId,
    commitA: params.commitA,
    commitB: params.commitB,
    ePubA: jwkCoordsObj(params.ePubA),
    groupId: params.groupId,
    idEcdhPubA: jwkCoordsObj(params.idEcdhPubA),
    initiatorDeviceId: params.initiatorDeviceId,
    nonceA: params.nonceA,
    pairingId: params.pairingId,
    pubSignA: jwkCoordsObj(params.pubSignA),
    pubSignB: jwkCoordsObj(params.pubSignB),
    purpose: 'pair_reveal_a',
    v: 2,
  });
}

export function canonicalizePairingTranscript(params: {
  pairingId: string;
  groupId: string;
  initiatorDeviceId: string;
  claimerDeviceId: string;
  pubSignA: PublicP256Jwk;
  pubSignB: PublicP256Jwk;
  idEcdhPubA: PublicP256Jwk;
  idEcdhPubB: PublicP256Jwk;
  commitA: string;
  commitB: string;
  ePubA: PublicP256Jwk;
  ePubB: PublicP256Jwk;
  nonceA: string;
  nonceB: string;
}): string {
  return JSON.stringify({
    claimerDeviceId: params.claimerDeviceId,
    commitA: params.commitA,
    commitB: params.commitB,
    ePubA: jwkCoordsObj(params.ePubA),
    ePubB: jwkCoordsObj(params.ePubB),
    groupId: params.groupId,
    idEcdhPubA: jwkCoordsObj(params.idEcdhPubA),
    idEcdhPubB: jwkCoordsObj(params.idEcdhPubB),
    initiatorDeviceId: params.initiatorDeviceId,
    nonceA: params.nonceA,
    nonceB: params.nonceB,
    pairingId: params.pairingId,
    pubSignA: jwkCoordsObj(params.pubSignA),
    pubSignB: jwkCoordsObj(params.pubSignB),
    purpose: 'pair_transcript',
    v: 2,
  });
}

export async function verifyCanonicalSignature(params: {
  publicJwk: PublicP256Jwk;
  signatureBase64: unknown;
  message: string;
}): Promise<boolean> {
  if (typeof params.signatureBase64 !== 'string') return false;
  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64Strict(params.signatureBase64, 64);
  } catch {
    return false;
  }
  if (sigBytes.byteLength !== 64) return false;
  let pubKey: CryptoKey;
  try {
    pubKey = await crypto.subtle.importKey(
      'jwk',
      params.publicJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  } catch {
    return false;
  }
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    toArrayBuffer(sigBytes),
    toArrayBuffer(encoder.encode(params.message))
  );
}

export function canonicalizePacketAad(aad: {
  v: number;
  groupId: string;
  senderDeviceId: string;
  packetId: string;
  deviceSeq: number;
  keyEpoch: number;
}): string {
  return JSON.stringify({
    deviceSeq: aad.deviceSeq,
    groupId: aad.groupId,
    keyEpoch: aad.keyEpoch,
    packetId: aad.packetId,
    senderDeviceId: aad.senderDeviceId,
    v: aad.v,
  });
}

export async function verifyRequestSignature(params: {
  publicJwk: PublicP256Jwk;
  signatureBase64: string;
  method: string;
  pathname: string;
  rawBody: string;
  timestampMs: number;
  nonce: string;
}): Promise<boolean> {
  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64Strict(params.signatureBase64, 64);
  } catch {
    return false;
  }
  if (sigBytes.byteLength !== 64) {
    return false;
  }

  let pubKey: CryptoKey;
  try {
    pubKey = await crypto.subtle.importKey(
      'jwk',
      params.publicJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  } catch {
    return false;
  }

  const bodyHash = await sha256Hex(params.rawBody);
  const canonical = `${params.method.toUpperCase()}\n${params.pathname}\n${bodyHash}\n${params.timestampMs}\n${params.nonce}`;

  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    toArrayBuffer(sigBytes),
    toArrayBuffer(encoder.encode(canonical))
  );
}
