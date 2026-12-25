import {
  PAIRING_CODE_LENGTH,
  PAIRING_PROTOCOL_VERSION,
  SYNC_MAX_PACKET_BYTES,
  SYNC_PROTOCOL_VERSION,
  type DeviceRosterEntry,
  type EncryptedSyncPacket,
  type PairingTranscriptFields,
  type SyncOperationPayload,
  type SyncPacketAad,
  type WrappedKeyBundle,
} from '../types/sync';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 32 chars, omits I/L/O/U
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this environment.');
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]);
    }
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function canonicalizeAad(aad: SyncPacketAad): string {
  return JSON.stringify({
    deviceSeq: aad.deviceSeq,
    groupId: aad.groupId,
    keyEpoch: aad.keyEpoch,
    packetId: aad.packetId,
    senderDeviceId: aad.senderDeviceId,
    v: aad.v,
  });
}

function canonicalizeWrapAad(meta: {
  v: typeof SYNC_PROTOCOL_VERSION | typeof PAIRING_PROTOCOL_VERSION;
  purpose: 'pair_wrap' | 'key_rotation';
  contextId: string;
  fromDeviceId: string;
  toDeviceId: string;
  keyEpoch: number;
  transcriptHash?: string;
}): string {
  return JSON.stringify({
    contextId: meta.contextId,
    fromDeviceId: meta.fromDeviceId,
    keyEpoch: meta.keyEpoch,
    purpose: meta.purpose,
    toDeviceId: meta.toDeviceId,
    ...(meta.transcriptHash !== undefined ? { transcriptHash: meta.transcriptHash } : {}),
    v: meta.v,
  });
}

export interface KeyRotationSignatureFields {
  groupId: string;
  senderDeviceId: string;
  opId: string;
  deviceSeq: number;
  hlc: string;
  oldKeyEpoch: number;
  newKeyEpoch: number;
  bundles: Record<string, WrappedKeyBundle>;
}

function canonicalizePublicJwkForSig(jwk: JsonWebKey | undefined): {
  crv?: string;
  kty?: string;
  x?: string;
  y?: string;
} | null {
  if (!jwk || typeof jwk !== 'object') return null;
  return {
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  };
}

function canonicalizeWrappedBundleForSig(bundle: WrappedKeyBundle): Record<string, unknown> {
  return {
    aad: bundle.aad,
    ciphertext: bundle.ciphertext,
    contextId: bundle.contextId,
    ephemeralPubJwk: canonicalizePublicJwkForSig(bundle.ephemeralPubJwk),
    fromDeviceId: bundle.fromDeviceId,
    iv: bundle.iv,
    keyEpoch: bundle.keyEpoch,
    purpose: bundle.purpose,
    toDeviceId: bundle.toDeviceId,
    v: bundle.v,
  };
}

/**
 * Deterministic canonical JSON representation signed by the rotating sender's
 * long-term ECDSA P-256 identity key. Binds group, sender, op metadata,
 * old/new key epochs, protocol version, and every sorted recipient key bundle.
 */
export function canonicalizeKeyRotationMessage(fields: KeyRotationSignatureFields): string {
  const sortedBundles: Record<string, Record<string, unknown>> = {};
  for (const recipientId of Object.keys(fields.bundles).sort()) {
    sortedBundles[recipientId] = canonicalizeWrappedBundleForSig(fields.bundles[recipientId]);
  }
  return JSON.stringify({
    bundles: sortedBundles,
    deviceSeq: fields.deviceSeq,
    groupId: fields.groupId,
    hlc: fields.hlc,
    newKeyEpoch: fields.newKeyEpoch,
    oldKeyEpoch: fields.oldKeyEpoch,
    opId: fields.opId,
    purpose: 'key_rotation_envelope',
    senderDeviceId: fields.senderDeviceId,
    v: SYNC_PROTOCOL_VERSION,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidWrappedBundleShape(value: unknown): value is WrappedKeyBundle {
  if (!isPlainObject(value)) return false;
  return (
    value.v === SYNC_PROTOCOL_VERSION &&
    value.purpose === 'key_rotation' &&
    typeof value.contextId === 'string' &&
    typeof value.fromDeviceId === 'string' &&
    typeof value.toDeviceId === 'string' &&
    typeof value.keyEpoch === 'number' &&
    Number.isSafeInteger(value.keyEpoch) &&
    typeof value.iv === 'string' &&
    typeof value.ciphertext === 'string' &&
    typeof value.aad === 'string' &&
    sanitizePublicP256Jwk(value.ephemeralPubJwk) !== null
  );
}

export function normalizeKeyRotationBundles(
  raw: unknown
): Record<string, WrappedKeyBundle> | null {
  if (!isPlainObject(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length === 0) return null;
  const out: Record<string, WrappedKeyBundle> = {};
  for (const [recipientId, bundle] of entries) {
    if (!recipientId || !isValidWrappedBundleShape(bundle)) {
      return null;
    }
    if (bundle.toDeviceId !== recipientId) {
      return null;
    }
    out[recipientId] = bundle;
  }
  return out;
}

export async function signKeyRotationPayload(params: {
  privateKey: CryptoKey;
  fields: KeyRotationSignatureFields;
}): Promise<string> {
  const canonical = canonicalizeKeyRotationMessage(params.fields);
  const sigBuf = await getSubtle().sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    params.privateKey,
    toArrayBuffer(textEncoder.encode(canonical))
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

export async function verifyKeyRotationSignature(params: {
  publicJwk: JsonWebKey;
  signatureBase64: unknown;
  fields: KeyRotationSignatureFields;
}): Promise<boolean> {
  if (typeof params.signatureBase64 !== 'string' || params.signatureBase64.length === 0) {
    return false;
  }
  if (
    params.signatureBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(params.signatureBase64)
  ) {
    return false;
  }
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64ToBytes(params.signatureBase64);
  } catch {
    return false;
  }
  if (sigBytes.byteLength !== 64) {
    return false;
  }
  if (
    !isPlainObject(params.publicJwk) ||
    'd' in params.publicJwk ||
    params.publicJwk.kty !== 'EC' ||
    params.publicJwk.crv !== 'P-256' ||
    typeof params.publicJwk.x !== 'string' ||
    typeof params.publicJwk.y !== 'string'
  ) {
    return false;
  }
  if (Array.isArray(params.publicJwk.key_ops)) {
    const ops = params.publicJwk.key_ops.map(String);
    if (ops.includes('sign') || ops.includes('deriveBits') || ops.includes('deriveKey')) {
      return false;
    }
  }
  try {
    const pubKey = await importEcdsaPublicJwk({
      kty: 'EC',
      crv: 'P-256',
      x: params.publicJwk.x,
      y: params.publicJwk.y,
    });
    const canonical = canonicalizeKeyRotationMessage(params.fields);
    return await getSubtle().verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(textEncoder.encode(canonical))
    );
  } catch {
    return false;
  }
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await getSubtle().digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Generates a 12-character Crockford Base32 one-time pairing code (`XXXX-XXXX-XXXX`, 60 bits entropy).
 * Never used directly as a permanent encryption key. `rand[i] & 31` is unbiased since 256 % 32 === 0.
 */
export function generatePairingCode(): string {
  const rand = new Uint8Array(PAIRING_CODE_LENGTH);
  globalThis.crypto.getRandomValues(rand);
  let chars = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    chars += CROCKFORD_ALPHABET[rand[i] & 31];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function normalizePairingCode(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(cleaned)) {
    throw new Error(
      'Pairing code must be 12 valid characters (e.g., K7M2-9P4R-3X8W).'
    );
  }
  return cleaned;
}

export async function computePairingLookupId(rawCode: string): Promise<string> {
  const normalized = normalizePairingCode(rawCode);
  return sha256Hex(`imthereader-pair-lookup-v2:${normalized}`);
}

export function generatePairingNonce(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

function canonicalizeJwkCoords(jwk: JsonWebKey): { crv: 'P-256'; kty: 'EC'; x: string; y: string } {
  if (
    !isPlainObject(jwk) ||
    'd' in jwk ||
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string'
  ) {
    throw new Error('Expected a public EC P-256 JWK.');
  }
  if (Array.isArray(jwk.key_ops)) {
    const ops = jwk.key_ops.map(String);
    if (ops.includes('sign') || ops.includes('deriveBits') || ops.includes('deriveKey')) {
      throw new Error('Public EC P-256 JWK must not declare private key_ops.');
    }
  }
  return {
    crv: 'P-256',
    kty: 'EC',
    x: jwk.x,
    y: jwk.y,
  };
}

export function sanitizePublicP256Jwk(raw: unknown): JsonWebKey | null {
  if (!isPlainObject(raw)) return null;
  try {
    return canonicalizeJwkCoords(raw as JsonWebKey);
  } catch {
    return null;
  }
}

export function areSameCanonicalPublicP256Jwks(a: unknown, b: unknown): boolean {
  const cleanA = sanitizePublicP256Jwk(a);
  const cleanB = sanitizePublicP256Jwk(b);
  if (!cleanA || !cleanB) return false;
  return cleanA.x === cleanB.x && cleanA.y === cleanB.y;
}

export function canonicalizePairingCommitA(params: {
  groupId: string;
  initiatorDeviceId: string;
  pubSignA: JsonWebKey;
  idEcdhPubA: JsonWebKey;
  ePubA: JsonWebKey;
  nonceA: string;
}): string {
  return JSON.stringify({
    ePubA: canonicalizeJwkCoords(params.ePubA),
    groupId: params.groupId,
    idEcdhPubA: canonicalizeJwkCoords(params.idEcdhPubA),
    initiatorDeviceId: params.initiatorDeviceId,
    nonceA: params.nonceA,
    pubSignA: canonicalizeJwkCoords(params.pubSignA),
    purpose: 'pair_commit_a',
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export function canonicalizePairingCommitB(params: {
  claimerDeviceId: string;
  pubSignB: JsonWebKey;
  idEcdhPubB: JsonWebKey;
  ePubB: JsonWebKey;
  nonceB: string;
}): string {
  return JSON.stringify({
    claimerDeviceId: params.claimerDeviceId,
    ePubB: canonicalizeJwkCoords(params.ePubB),
    idEcdhPubB: canonicalizeJwkCoords(params.idEcdhPubB),
    nonceB: params.nonceB,
    pubSignB: canonicalizeJwkCoords(params.pubSignB),
    purpose: 'pair_commit_b',
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export async function computePairingCommitA(params: {
  groupId: string;
  initiatorDeviceId: string;
  pubSignA: JsonWebKey;
  idEcdhPubA: JsonWebKey;
  ePubA: JsonWebKey;
  nonceA: string;
}): Promise<string> {
  return sha256Hex(canonicalizePairingCommitA(params));
}

export async function computePairingCommitB(params: {
  claimerDeviceId: string;
  pubSignB: JsonWebKey;
  idEcdhPubB: JsonWebKey;
  ePubB: JsonWebKey;
  nonceB: string;
}): Promise<string> {
  return sha256Hex(canonicalizePairingCommitB(params));
}

export function canonicalizePairingRevealAMessage(params: {
  pairingId: string;
  groupId: string;
  initiatorDeviceId: string;
  claimerDeviceId: string;
  pubSignA: JsonWebKey;
  pubSignB: JsonWebKey;
  idEcdhPubA: JsonWebKey;
  commitA: string;
  commitB: string;
  ePubA: JsonWebKey;
  nonceA: string;
}): string {
  return JSON.stringify({
    claimerDeviceId: params.claimerDeviceId,
    commitA: params.commitA,
    commitB: params.commitB,
    ePubA: canonicalizeJwkCoords(params.ePubA),
    groupId: params.groupId,
    idEcdhPubA: canonicalizeJwkCoords(params.idEcdhPubA),
    initiatorDeviceId: params.initiatorDeviceId,
    nonceA: params.nonceA,
    pairingId: params.pairingId,
    pubSignA: canonicalizeJwkCoords(params.pubSignA),
    pubSignB: canonicalizeJwkCoords(params.pubSignB),
    purpose: 'pair_reveal_a',
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export function canonicalizePairingTranscript(fields: PairingTranscriptFields): string {
  return JSON.stringify({
    claimerDeviceId: fields.claimerDeviceId,
    commitA: fields.commitA,
    commitB: fields.commitB,
    ePubA: canonicalizeJwkCoords(fields.ePubA),
    ePubB: canonicalizeJwkCoords(fields.ePubB),
    groupId: fields.groupId,
    idEcdhPubA: canonicalizeJwkCoords(fields.idEcdhPubA),
    idEcdhPubB: canonicalizeJwkCoords(fields.idEcdhPubB),
    initiatorDeviceId: fields.initiatorDeviceId,
    nonceA: fields.nonceA,
    nonceB: fields.nonceB,
    pairingId: fields.pairingId,
    pubSignA: canonicalizeJwkCoords(fields.pubSignA),
    pubSignB: canonicalizeJwkCoords(fields.pubSignB),
    purpose: 'pair_transcript',
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export interface DeviceRosterSignatureFields {
  groupId: string;
  issuerDeviceId: string;
  roster: DeviceRosterEntry[];
  rosterTimestampMs: number;
  rosterNonce: string;
}

export interface DeviceMetaSignatureFields {
  groupId: string;
  senderDeviceId: string;
  opId: string;
  deviceSeq: number;
  hlc: string;
  name: string;
  identitySignPubJwk: JsonWebKey;
  identityEcdhPubJwk: JsonWebKey;
  rosterDigest?: string;
}

export function canonicalizeDeviceRosterMessage(fields: DeviceRosterSignatureFields): string {
  const sorted = [...fields.roster].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  return JSON.stringify({
    groupId: fields.groupId,
    issuerDeviceId: fields.issuerDeviceId,
    purpose: 'device_roster',
    roster: sorted.map((entry) => ({
      deviceId: entry.deviceId,
      identityEcdhPubJwk: canonicalizeJwkCoords(entry.identityEcdhPubJwk),
      identitySignPubJwk: canonicalizeJwkCoords(entry.identitySignPubJwk),
      name: entry.name,
    })),
    rosterNonce: fields.rosterNonce,
    rosterTimestampMs: fields.rosterTimestampMs,
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export async function computeDeviceRosterDigest(params: {
  groupId: string;
  issuerDeviceId: string;
  roster: DeviceRosterEntry[];
  rosterTimestampMs: number;
  rosterNonce: string;
  rosterSig: string;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      message: canonicalizeDeviceRosterMessage(params),
      rosterSig: params.rosterSig,
    })
  );
}

export async function signDeviceRosterPayload(params: {
  privateKey: CryptoKey;
  fields: DeviceRosterSignatureFields;
}): Promise<string> {
  return signCanonicalMessage({
    privateKey: params.privateKey,
    message: canonicalizeDeviceRosterMessage(params.fields),
  });
}

export async function verifyDeviceRosterSignature(params: {
  publicJwk: JsonWebKey;
  signatureBase64: unknown;
  fields: DeviceRosterSignatureFields;
}): Promise<boolean> {
  try {
    return await verifyCanonicalSignature({
      publicJwk: params.publicJwk,
      signatureBase64: params.signatureBase64,
      message: canonicalizeDeviceRosterMessage(params.fields),
    });
  } catch {
    return false;
  }
}

export function canonicalizeDeviceMetaMessage(fields: DeviceMetaSignatureFields): string {
  return JSON.stringify({
    deviceId: fields.senderDeviceId,
    deviceSeq: fields.deviceSeq,
    groupId: fields.groupId,
    hlc: fields.hlc,
    identityEcdhPubJwk: canonicalizeJwkCoords(fields.identityEcdhPubJwk),
    identitySignPubJwk: canonicalizeJwkCoords(fields.identitySignPubJwk),
    name: fields.name,
    opId: fields.opId,
    purpose: 'device_meta_auth',
    ...(fields.rosterDigest !== undefined ? { rosterDigest: fields.rosterDigest } : {}),
    senderDeviceId: fields.senderDeviceId,
    v: PAIRING_PROTOCOL_VERSION,
  });
}

export async function signDeviceMetaPayload(params: {
  privateKey: CryptoKey;
  fields: DeviceMetaSignatureFields;
}): Promise<string> {
  return signCanonicalMessage({
    privateKey: params.privateKey,
    message: canonicalizeDeviceMetaMessage(params.fields),
  });
}

export async function verifyDeviceMetaSignature(params: {
  publicJwk: JsonWebKey;
  signatureBase64: unknown;
  fields: DeviceMetaSignatureFields;
}): Promise<boolean> {
  try {
    return await verifyCanonicalSignature({
      publicJwk: params.publicJwk,
      signatureBase64: params.signatureBase64,
      message: canonicalizeDeviceMetaMessage(params.fields),
    });
  } catch {
    return false;
  }
}

export async function computePairingTranscriptHash(
  fields: PairingTranscriptFields
): Promise<string> {
  return sha256Hex(canonicalizePairingTranscript(fields));
}

export async function signCanonicalMessage(params: {
  privateKey: CryptoKey;
  message: string;
}): Promise<string> {
  const sigBuf = await getSubtle().sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    params.privateKey,
    toArrayBuffer(textEncoder.encode(params.message))
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

export async function verifyCanonicalSignature(params: {
  publicJwk: JsonWebKey;
  signatureBase64: unknown;
  message: string;
}): Promise<boolean> {
  if (typeof params.signatureBase64 !== 'string' || params.signatureBase64.length === 0) {
    return false;
  }
  if (
    params.signatureBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(params.signatureBase64)
  ) {
    return false;
  }
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64ToBytes(params.signatureBase64);
  } catch {
    return false;
  }
  if (sigBytes.byteLength !== 64) {
    return false;
  }
  if (
    !isPlainObject(params.publicJwk) ||
    'd' in params.publicJwk ||
    params.publicJwk.kty !== 'EC' ||
    params.publicJwk.crv !== 'P-256' ||
    typeof params.publicJwk.x !== 'string' ||
    typeof params.publicJwk.y !== 'string'
  ) {
    return false;
  }
  if (Array.isArray(params.publicJwk.key_ops)) {
    const ops = params.publicJwk.key_ops.map(String);
    if (ops.includes('sign') || ops.includes('deriveBits') || ops.includes('deriveKey')) {
      return false;
    }
  }
  try {
    const pubKey = await importEcdsaPublicJwk({
      kty: 'EC',
      crv: 'P-256',
      x: params.publicJwk.x,
      y: params.publicJwk.y,
    });
    return await getSubtle().verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(textEncoder.encode(params.message))
    );
  } catch {
    return false;
  }
}

export interface DeviceIdentityKeys {
  signPublicKey: CryptoKey;
  signPrivateKey: CryptoKey; // non-extractable
  signPublicJwk: JsonWebKey;
  ecdhPublicKey: CryptoKey;
  ecdhPrivateKey: CryptoKey; // non-extractable
  ecdhPublicJwk: JsonWebKey;
}

export async function generateDeviceIdentityKeys(): Promise<DeviceIdentityKeys> {
  const subtle = getSubtle();
  const signPair = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );
  const ecdhPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const [signPublicJwk, ecdhPublicJwk] = await Promise.all([
    subtle.exportKey('jwk', signPair.publicKey),
    subtle.exportKey('jwk', ecdhPair.publicKey),
  ]);
  return {
    signPublicKey: signPair.publicKey,
    signPrivateKey: signPair.privateKey,
    signPublicJwk,
    ecdhPublicKey: ecdhPair.publicKey,
    ecdhPrivateKey: ecdhPair.privateKey,
    ecdhPublicJwk,
  };
}

export async function generateEphemeralEcdhKeyPair(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
}> {
  const subtle = getSubtle();
  const pair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const publicJwk = await subtle.exportKey('jwk', pair.publicKey);
  return { publicKey: pair.publicKey, privateKey: pair.privateKey, publicJwk };
}

/**
 * Generates a random 256-bit AES-GCM master key for a sync group epoch.
 * Extractable strictly so a trusted peer can wrap it under ECDH-derived keys
 * during pairing or epoch rotation.
 */
export async function generateSyncGroupKey(): Promise<CryptoKey> {
  return getSubtle().generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

async function importEcdhPublicJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return getSubtle().importKey(
    'jwk',
    jwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
}

async function importEcdsaPublicJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return getSubtle().importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify']
  );
}

async function deriveEcdhAesKey(params: {
  privateKey: CryptoKey;
  peerPublicJwk: JsonWebKey;
  salt: Uint8Array;
  info: string;
}): Promise<CryptoKey> {
  const subtle = getSubtle();
  const peerKey = await importEcdhPublicJwk(params.peerPublicJwk);
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    params.privateKey,
    256
  );
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(params.salt),
      info: toArrayBuffer(textEncoder.encode(params.info)),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function derivePairingWrapKey(params: {
  ephemeralPrivateKey: CryptoKey;
  peerEphemeralPubJwk: JsonWebKey;
  rawCode: string;
  lookupId: string;
  transcriptHash: string;
}): Promise<CryptoKey> {
  const normalized = normalizePairingCode(params.rawCode);
  return deriveEcdhAesKey({
    privateKey: params.ephemeralPrivateKey,
    peerPublicJwk: params.peerEphemeralPubJwk,
    salt: textEncoder.encode(
      `${params.transcriptHash}:${params.lookupId}:${normalized}`
    ),
    info: 'imthereader-pair-wrap-v2',
  });
}

/**
 * Derives a deterministic 6-digit Short Authentication String (SAS) bound to:
 * - ECDH shared secret of both ephemeral keys
 * - Full canonical PairingTranscriptFields hash (protocol version, pairingId, groupId,
 *   initiator/claimer device IDs, both long-term signing keys, both commitments, both
 *   ephemeral ECDH keys, and both reveal nonces).
 */
export async function derivePairingSasCode(params: {
  ephemeralPrivateKey: CryptoKey;
  peerEphemeralPubJwk: JsonWebKey;
  transcript: PairingTranscriptFields;
}): Promise<string> {
  const subtle = getSubtle();
  const peerKey = await importEcdhPublicJwk(params.peerEphemeralPubJwk);
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    params.ephemeralPrivateKey,
    256
  );
  const transcriptHash = await computePairingTranscriptHash(params.transcript);
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, [
    'deriveBits',
  ]);
  const derived = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(textEncoder.encode(transcriptHash)),
      info: toArrayBuffer(textEncoder.encode('imthereader-sas-v2')),
    },
    hkdfBase,
    32
  );
  const view = new DataView(derived);
  const num = (view.getUint32(0, false) & 0x7fffffff) % 1_000_000;
  return String(num).padStart(6, '0');
}

export async function wrapSyncKeyWithKey(params: {
  syncKey: CryptoKey;
  wrapKey: CryptoKey;
  purpose: 'pair_wrap' | 'key_rotation';
  contextId: string;
  fromDeviceId: string;
  toDeviceId: string;
  keyEpoch: number;
  ephemeralPubJwk?: JsonWebKey;
  version?: typeof SYNC_PROTOCOL_VERSION | typeof PAIRING_PROTOCOL_VERSION;
  transcriptHash?: string;
}): Promise<WrappedKeyBundle> {
  const subtle = getSubtle();
  const rawSyncKey = await subtle.exportKey('raw', params.syncKey);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const bundleVersion = params.version ?? SYNC_PROTOCOL_VERSION;
  const aad = canonicalizeWrapAad({
    v: bundleVersion,
    purpose: params.purpose,
    contextId: params.contextId,
    fromDeviceId: params.fromDeviceId,
    toDeviceId: params.toDeviceId,
    keyEpoch: params.keyEpoch,
    ...(params.transcriptHash !== undefined ? { transcriptHash: params.transcriptHash } : {}),
  });
  const ctBuf = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(textEncoder.encode(aad)),
    },
    params.wrapKey,
    rawSyncKey
  );
  return {
    v: bundleVersion,
    purpose: params.purpose,
    contextId: params.contextId,
    fromDeviceId: params.fromDeviceId,
    toDeviceId: params.toDeviceId,
    keyEpoch: params.keyEpoch,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ctBuf)),
    aad,
    ...(params.ephemeralPubJwk ? { ephemeralPubJwk: params.ephemeralPubJwk } : {}),
  };
}

export async function unwrapSyncKeyWithKey(params: {
  bundle: WrappedKeyBundle;
  wrapKey: CryptoKey;
  expectedPurpose: 'pair_wrap' | 'key_rotation';
  expectedContextId: string;
  expectedFromDeviceId: string;
  expectedToDeviceId: string;
  expectedKeyEpoch: number;
  expectedVersion?: typeof SYNC_PROTOCOL_VERSION | typeof PAIRING_PROTOCOL_VERSION;
  expectedTranscriptHash?: string;
}): Promise<CryptoKey> {
  const subtle = getSubtle();
  const expectedVersion = params.expectedVersion ?? SYNC_PROTOCOL_VERSION;
  if (params.bundle.v !== expectedVersion) {
    throw new Error('Wrapped key protocol version mismatch — refusing to import key.');
  }
  const expectedAad = canonicalizeWrapAad({
    v: expectedVersion,
    purpose: params.expectedPurpose,
    contextId: params.expectedContextId,
    fromDeviceId: params.expectedFromDeviceId,
    toDeviceId: params.expectedToDeviceId,
    keyEpoch: params.expectedKeyEpoch,
    ...(params.expectedTranscriptHash !== undefined
      ? { transcriptHash: params.expectedTranscriptHash }
      : {}),
  });
  if (params.bundle.aad !== expectedAad) {
    throw new Error('Wrapped key AAD mismatch — refusing to import key.');
  }
  const rawBuf = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(base64ToBytes(params.bundle.iv)),
      additionalData: toArrayBuffer(textEncoder.encode(expectedAad)),
    },
    params.wrapKey,
    toArrayBuffer(base64ToBytes(params.bundle.ciphertext))
  );
  return subtle.importKey('raw', rawBuf, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Wraps a rotated epoch syncKey pairwise for an existing trusted peer using
 * a fresh ephemeral ECDH P-256 keypair and the peer's long-term ECDH public key.
 */
export async function wrapSyncKeyForEpochRotation(params: {
  newSyncKey: CryptoKey;
  peerIdentityEcdhPubJwk: JsonWebKey;
  fromDeviceId: string;
  toDeviceId: string;
  newKeyEpoch: number;
}): Promise<WrappedKeyBundle> {
  const eph = await generateEphemeralEcdhKeyPair();
  const contextId = `epoch-${params.newKeyEpoch}`;
  const wrapKey = await deriveEcdhAesKey({
    privateKey: eph.privateKey,
    peerPublicJwk: params.peerIdentityEcdhPubJwk,
    salt: textEncoder.encode(`${contextId}:${params.fromDeviceId}:${params.toDeviceId}`),
    info: 'imthereader-epoch-rotate-v1',
  });
  return wrapSyncKeyWithKey({
    syncKey: params.newSyncKey,
    wrapKey,
    purpose: 'key_rotation',
    contextId,
    fromDeviceId: params.fromDeviceId,
    toDeviceId: params.toDeviceId,
    keyEpoch: params.newKeyEpoch,
    ephemeralPubJwk: eph.publicJwk,
  });
}

export async function unwrapSyncKeyForEpochRotation(params: {
  bundle: WrappedKeyBundle;
  myIdentityEcdhPrivateKey: CryptoKey;
  expectedFromDeviceId: string;
  myDeviceId: string;
  expectedNewKeyEpoch: number;
}): Promise<CryptoKey> {
  if (!params.bundle.ephemeralPubJwk) {
    throw new Error('Epoch rotation bundle is missing ephemeral public key.');
  }
  const contextId = `epoch-${params.expectedNewKeyEpoch}`;
  const wrapKey = await deriveEcdhAesKey({
    privateKey: params.myIdentityEcdhPrivateKey,
    peerPublicJwk: params.bundle.ephemeralPubJwk,
    salt: textEncoder.encode(
      `${contextId}:${params.expectedFromDeviceId}:${params.myDeviceId}`
    ),
    info: 'imthereader-epoch-rotate-v1',
  });
  return unwrapSyncKeyWithKey({
    bundle: params.bundle,
    wrapKey,
    expectedPurpose: 'key_rotation',
    expectedContextId: contextId,
    expectedFromDeviceId: params.expectedFromDeviceId,
    expectedToDeviceId: params.myDeviceId,
    expectedKeyEpoch: params.expectedNewKeyEpoch,
  });
}

export async function encryptSyncPayload(params: {
  payload: SyncOperationPayload;
  syncKey: CryptoKey;
  groupId: string;
  keyEpoch: number;
}): Promise<EncryptedSyncPacket> {
  const { payload, syncKey, groupId, keyEpoch } = params;
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength + 32 > SYNC_MAX_PACKET_BYTES) {
    throw new Error(
      `Sync payload exceeds ${SYNC_MAX_PACKET_BYTES} byte limit and cannot be sent.`
    );
  }
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const aadObj: SyncPacketAad = {
    v: SYNC_PROTOCOL_VERSION,
    groupId,
    senderDeviceId: payload.senderDeviceId,
    packetId: payload.opId,
    deviceSeq: payload.deviceSeq,
    keyEpoch,
  };
  const aad = canonicalizeAad(aadObj);
  const ctBuf = await getSubtle().encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(textEncoder.encode(aad)),
    },
    syncKey,
    toArrayBuffer(plaintext)
  );
  const ctBytes = new Uint8Array(ctBuf);
  if (ctBytes.byteLength > SYNC_MAX_PACKET_BYTES) {
    throw new Error(
      `Encrypted sync packet exceeds ${SYNC_MAX_PACKET_BYTES} byte cap.`
    );
  }
  return {
    v: SYNC_PROTOCOL_VERSION,
    packetId: payload.opId,
    groupId,
    senderDeviceId: payload.senderDeviceId,
    deviceSeq: payload.deviceSeq,
    keyEpoch,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ctBytes),
    aad,
  };
}

export async function decryptSyncPayload(params: {
  packet: EncryptedSyncPacket;
  syncKey: CryptoKey;
  expectedGroupId: string;
}): Promise<SyncOperationPayload> {
  const { packet, syncKey, expectedGroupId } = params;
  if (packet.v !== SYNC_PROTOCOL_VERSION) {
    throw new Error(`Unsupported sync packet version: ${String(packet.v)}`);
  }
  if (packet.groupId !== expectedGroupId) {
    throw new Error('Sync packet groupId mismatch.');
  }
  const expectedAad = canonicalizeAad({
    v: packet.v,
    groupId: packet.groupId,
    senderDeviceId: packet.senderDeviceId,
    packetId: packet.packetId,
    deviceSeq: packet.deviceSeq,
    keyEpoch: packet.keyEpoch,
  });
  if (packet.aad !== expectedAad) {
    throw new Error('Sync packet AAD mismatch — packet rejected.');
  }
  const ctBytes = base64ToBytes(packet.ciphertext);
  if (ctBytes.byteLength > SYNC_MAX_PACKET_BYTES) {
    throw new Error('Sync packet ciphertext exceeds allowed cap.');
  }
  const plainBuf = await getSubtle().decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(base64ToBytes(packet.iv)),
      additionalData: toArrayBuffer(textEncoder.encode(expectedAad)),
    },
    syncKey,
    toArrayBuffer(ctBytes)
  );
  const parsed = JSON.parse(textDecoder.decode(plainBuf)) as SyncOperationPayload;
  if (
    parsed.opId !== packet.packetId ||
    parsed.senderDeviceId !== packet.senderDeviceId ||
    parsed.deviceSeq !== packet.deviceSeq
  ) {
    throw new Error('Decrypted sync payload metadata does not match envelope.');
  }
  return parsed;
}

export async function signSyncRequest(params: {
  privateKey: CryptoKey;
  method: string;
  path: string;
  bodyText: string;
  timestampMs: number;
  nonce: string;
}): Promise<string> {
  const bodyHash = await sha256Hex(params.bodyText);
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${bodyHash}\n${params.timestampMs}\n${params.nonce}`;
  const sigBuf = await getSubtle().sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    params.privateKey,
    toArrayBuffer(textEncoder.encode(canonical))
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

export async function verifySyncRequestSignature(params: {
  publicJwk: JsonWebKey;
  signatureBase64: string;
  method: string;
  path: string;
  bodyText: string;
  timestampMs: number;
  nonce: string;
}): Promise<boolean> {
  const pubKey = await importEcdsaPublicJwk(params.publicJwk);
  const bodyHash = await sha256Hex(params.bodyText);
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${bodyHash}\n${params.timestampMs}\n${params.nonce}`;
  return getSubtle().verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    toArrayBuffer(base64ToBytes(params.signatureBase64)),
    toArrayBuffer(textEncoder.encode(canonical))
  );
}
