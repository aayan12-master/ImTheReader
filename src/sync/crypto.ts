import {
  SYNC_MAX_PACKET_BYTES,
  SYNC_PROTOCOL_VERSION,
  type EncryptedSyncPacket,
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
  v: 1;
  purpose: 'pair_wrap' | 'key_rotation';
  contextId: string;
  fromDeviceId: string;
  toDeviceId: string;
  keyEpoch: number;
}): string {
  return JSON.stringify({
    contextId: meta.contextId,
    fromDeviceId: meta.fromDeviceId,
    keyEpoch: meta.keyEpoch,
    purpose: meta.purpose,
    toDeviceId: meta.toDeviceId,
    v: meta.v,
  });
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await getSubtle().digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Generates an 8-character Crockford Base32 one-time pairing code (`XXXX-XXXX`, 40 bits entropy).
 * Never used directly as a permanent encryption key.
 */
export function generatePairingCode(): string {
  const rand = new Uint8Array(8);
  globalThis.crypto.getRandomValues(rand);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += CROCKFORD_ALPHABET[rand[i] & 31];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizePairingCode(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(cleaned)) {
    throw new Error('Pairing code must be 8 valid characters (e.g., K7M2-9P4R).');
  }
  return cleaned;
}

export async function computePairingLookupId(rawCode: string): Promise<string> {
  const normalized = normalizePairingCode(rawCode);
  return sha256Hex(`imthereader-pair-lookup-v1:${normalized}`);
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
}): Promise<CryptoKey> {
  const normalized = normalizePairingCode(params.rawCode);
  return deriveEcdhAesKey({
    privateKey: params.ephemeralPrivateKey,
    peerPublicJwk: params.peerEphemeralPubJwk,
    salt: textEncoder.encode(`${params.lookupId}:${normalized}`),
    info: 'imthereader-pair-wrap-v1',
  });
}

/**
 * Derives a deterministic 6-digit Short Authentication String (SAS) shown on both
 * devices during pairing so the user can confirm no active MITM replaced public keys.
 */
export async function derivePairingSasCode(params: {
  ephemeralPrivateKey: CryptoKey;
  peerEphemeralPubJwk: JsonWebKey;
  initiatorPubJwk: JsonWebKey;
  claimerPubJwk: JsonWebKey;
}): Promise<string> {
  const subtle = getSubtle();
  const peerKey = await importEcdhPublicJwk(params.peerEphemeralPubJwk);
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: peerKey },
    params.ephemeralPrivateKey,
    256
  );
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, [
    'deriveBits',
  ]);
  const saltInput = JSON.stringify({
    c: { x: params.claimerPubJwk.x, y: params.claimerPubJwk.y },
    i: { x: params.initiatorPubJwk.x, y: params.initiatorPubJwk.y },
  });
  const derived = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(textEncoder.encode(saltInput)),
      info: toArrayBuffer(textEncoder.encode('imthereader-sas-v1')),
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
}): Promise<WrappedKeyBundle> {
  const subtle = getSubtle();
  const rawSyncKey = await subtle.exportKey('raw', params.syncKey);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const aad = canonicalizeWrapAad({
    v: SYNC_PROTOCOL_VERSION,
    purpose: params.purpose,
    contextId: params.contextId,
    fromDeviceId: params.fromDeviceId,
    toDeviceId: params.toDeviceId,
    keyEpoch: params.keyEpoch,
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
    v: SYNC_PROTOCOL_VERSION,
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
}): Promise<CryptoKey> {
  const subtle = getSubtle();
  const expectedAad = canonicalizeWrapAad({
    v: SYNC_PROTOCOL_VERSION,
    purpose: params.expectedPurpose,
    contextId: params.expectedContextId,
    fromDeviceId: params.expectedFromDeviceId,
    toDeviceId: params.expectedToDeviceId,
    keyEpoch: params.expectedKeyEpoch,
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
