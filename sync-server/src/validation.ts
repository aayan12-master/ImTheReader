import {
  MAX_ACK_IDS,
  MAX_BATCH_PACKETS,
  MAX_ENC_DEVICE_INFO_CHARS,
  MAX_PACKET_AAD_CHARS,
  MAX_PACKET_CIPHERTEXT_BYTES,
  MAX_PACKET_IV_BYTES,
  MAX_WRAPPED_BUNDLE_JSON_CHARS,
  MIN_PACKET_CIPHERTEXT_BYTES,
  PAIR_CODE_MIN_TTL_MS,
  PAIR_CODE_TTL_MS,
  PAIRING_PROTOCOL_VERSION,
  SYNC_PROTOCOL_VERSION,
} from './env.ts';
import { canonicalizePacketAad, decodeBase64Strict } from './crypto.ts';
import { ApiError } from './http.ts';

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const PACKET_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const ALLOWED_PACKET_KEYS = new Set([
  'v',
  'packetId',
  'groupId',
  'senderDeviceId',
  'deviceSeq',
  'keyEpoch',
  'iv',
  'ciphertext',
  'aad',
]);

const ALLOWED_WRAPPED_BUNDLE_KEYS = new Set([
  'v',
  'purpose',
  'contextId',
  'fromDeviceId',
  'toDeviceId',
  'keyEpoch',
  'iv',
  'ciphertext',
  'aad',
]);

export interface ValidatedSyncPacket {
  v: 1;
  packetId: string;
  groupId: string;
  senderDeviceId: string;
  deviceSeq: number;
  keyEpoch: number;
  iv: string;
  ciphertext: string;
  aad: string;
  byteSize: number;
}

export function assertSafeId(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new ApiError(
      400,
      'invalid_identifier',
      `${fieldName} must be 8–128 characters matching [A-Za-z0-9._:-].`
    );
  }
  return value;
}

export function assertPacketId(value: unknown): string {
  if (typeof value !== 'string' || !PACKET_ID_RE.test(value)) {
    throw new ApiError(
      400,
      'invalid_packet_id',
      'packetId must be 1–128 characters matching [A-Za-z0-9._:-].'
    );
  }
  return value;
}

export function assertLookupId(value: unknown): string {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new ApiError(
      400,
      'invalid_lookup_id',
      'lookupId must be a 64-character lowercase SHA-256 hex digest.'
    );
  }
  return value;
}

export function clampPairTtlMs(value: unknown): number {
  if (value === undefined || value === null) return PAIR_CODE_TTL_MS;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError(400, 'invalid_ttl', 'ttlMs must be a finite number.');
  }
  return Math.min(PAIR_CODE_TTL_MS, Math.max(PAIR_CODE_MIN_TTL_MS, Math.floor(value)));
}

export function validateEncDeviceInfo(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_ENC_DEVICE_INFO_CHARS) {
    throw new ApiError(
      400,
      'invalid_device_info',
      `encDeviceInfoB must be a string up to ${MAX_ENC_DEVICE_INFO_CHARS} characters.`
    );
  }
  return value;
}

export function assertSha256Hex(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new ApiError(
      400,
      'invalid_hash',
      `${fieldName} must be a 64-character lowercase SHA-256 hex digest.`
    );
  }
  return value;
}

export function assertPairingNonce(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid_nonce', `${fieldName} must be a base64 string.`);
  }
  const bytes = decodeBase64Strict(value, 32);
  if (bytes.byteLength !== 32) {
    throw new ApiError(400, 'invalid_nonce', `${fieldName} must decode to exactly 32 bytes.`);
  }
  return value;
}

export interface WrappedBundleExpectedContext {
  pairingId: string;
  contextId?: string;
  fromDeviceId: string;
  toDeviceId: string;
  keyEpoch: number;
  transcriptHash: string;
}

export function validateWrappedBundleJson(
  value: unknown,
  expected: WrappedBundleExpectedContext
): string {
  if (!expected || typeof expected !== 'object') {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'Missing expected pairing context for wrappedBundle validation.'
    );
  }
  const expectedPairingId = assertSafeId(expected.pairingId, 'pairingId');
  const expectedContextId =
    expected.contextId !== undefined
      ? assertSafeId(expected.contextId, 'contextId')
      : expectedPairingId;
  if (expectedContextId !== expectedPairingId) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'Expected wrappedBundle contextId does not match pairingId.'
    );
  }
  const expectedFromDeviceId = assertSafeId(expected.fromDeviceId, 'fromDeviceId');
  const expectedToDeviceId = assertSafeId(expected.toDeviceId, 'toDeviceId');
  if (expectedFromDeviceId === expectedToDeviceId) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'wrappedBundle sender and recipient must be distinct devices.'
    );
  }
  if (
    typeof expected.keyEpoch !== 'number' ||
    !Number.isSafeInteger(expected.keyEpoch) ||
    expected.keyEpoch < 1
  ) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'Expected wrappedBundle keyEpoch must be a positive safe integer.'
    );
  }
  const expectedTranscriptHash = assertSha256Hex(expected.transcriptHash, 'transcriptHash');

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_wrapped_bundle', 'wrappedBundle must be an object.');
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_WRAPPED_BUNDLE_KEYS.has(key)) {
      throw new ApiError(
        400,
        'invalid_wrapped_bundle',
        `Unexpected field "${key}" in wrappedBundle.`
      );
    }
  }
  if (
    obj.v !== PAIRING_PROTOCOL_VERSION ||
    obj.purpose !== 'pair_wrap' ||
    typeof obj.contextId !== 'string' ||
    typeof obj.fromDeviceId !== 'string' ||
    typeof obj.toDeviceId !== 'string' ||
    typeof obj.keyEpoch !== 'number' ||
    !Number.isSafeInteger(obj.keyEpoch) ||
    obj.keyEpoch < 1 ||
    typeof obj.iv !== 'string' ||
    typeof obj.ciphertext !== 'string' ||
    typeof obj.aad !== 'string'
  ) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'wrappedBundle must use pairing protocol v2 with valid fields.'
    );
  }
  const contextId = assertSafeId(obj.contextId, 'contextId');
  const fromDeviceId = assertSafeId(obj.fromDeviceId, 'fromDeviceId');
  const toDeviceId = assertSafeId(obj.toDeviceId, 'toDeviceId');
  if (
    contextId !== expectedPairingId ||
    fromDeviceId !== expectedFromDeviceId ||
    toDeviceId !== expectedToDeviceId ||
    obj.keyEpoch !== expected.keyEpoch
  ) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'wrappedBundle metadata does not match the pairing session.'
    );
  }
  const expectedAad = JSON.stringify({
    contextId: expectedPairingId,
    fromDeviceId: expectedFromDeviceId,
    keyEpoch: expected.keyEpoch,
    purpose: 'pair_wrap',
    toDeviceId: expectedToDeviceId,
    transcriptHash: expectedTranscriptHash,
    v: PAIRING_PROTOCOL_VERSION,
  });
  if (obj.aad !== expectedAad) {
    throw new ApiError(
      400,
      'invalid_wrapped_bundle',
      'wrappedBundle AAD does not match the authenticated pairing transcript.'
    );
  }
  const ivBytes = decodeBase64Strict(obj.iv, MAX_PACKET_IV_BYTES);
  if (ivBytes.byteLength !== MAX_PACKET_IV_BYTES) {
    throw new ApiError(400, 'invalid_wrapped_bundle', 'wrappedBundle IV must be 12 bytes.');
  }
  const ctBytes = decodeBase64Strict(obj.ciphertext, 4096);
  if (ctBytes.byteLength < MIN_PACKET_CIPHERTEXT_BYTES) {
    throw new ApiError(400, 'invalid_wrapped_bundle', 'wrappedBundle ciphertext is too short.');
  }
  const serialized = JSON.stringify(obj);
  if (serialized.length > MAX_WRAPPED_BUNDLE_JSON_CHARS) {
    throw new ApiError(413, 'payload_too_large', 'wrappedBundle exceeds size limit.');
  }
  return serialized;
}

export function validateRosterSig(value: unknown): string {
  const bytes = decodeBase64Strict(String(value ?? ''), 64);
  if (bytes.byteLength !== 64) {
    throw new ApiError(400, 'invalid_roster_sig', 'rosterSig must be a 64-byte base64 ECDSA signature.');
  }
  return String(value);
}

export function validatePushBatch(
  rawPackets: unknown,
  authGroupId: string,
  authDeviceId: string
): ValidatedSyncPacket[] {
  if (!Array.isArray(rawPackets)) {
    throw new ApiError(400, 'invalid_packets', 'packets must be an array.');
  }
  if (rawPackets.length === 0) {
    throw new ApiError(400, 'invalid_packets', 'packets array must not be empty.');
  }
  if (rawPackets.length > MAX_BATCH_PACKETS) {
    throw new ApiError(
      413,
      'batch_too_large',
      `Batch exceeds maximum of ${MAX_BATCH_PACKETS} packets.`
    );
  }

  const out: ValidatedSyncPacket[] = [];
  for (const item of rawPackets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ApiError(400, 'invalid_packet', 'Each packet must be an object.');
    }
    const obj = item as Record<string, unknown>;
    // Strict allowlist prevents plaintext fields or binary uploads from ever slipping onto the envelope.
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_PACKET_KEYS.has(key)) {
        throw new ApiError(
          400,
          'invalid_packet',
          `Unexpected field "${key}" in encrypted packet envelope.`
        );
      }
    }

    if (obj.v !== SYNC_PROTOCOL_VERSION) {
      throw new ApiError(400, 'invalid_packet', 'Unsupported packet protocol version.');
    }
    const packetId = assertPacketId(obj.packetId);
    const groupId = assertSafeId(obj.groupId, 'groupId');
    const senderDeviceId = assertSafeId(obj.senderDeviceId, 'senderDeviceId');

    if (groupId !== authGroupId) {
      throw new ApiError(403, 'group_mismatch', 'Packet groupId does not match authenticated device.');
    }
    if (senderDeviceId !== authDeviceId) {
      throw new ApiError(403, 'sender_mismatch', 'Packet senderDeviceId does not match authenticated device.');
    }

    const deviceSeq = obj.deviceSeq;
    const keyEpoch = obj.keyEpoch;
    if (typeof deviceSeq !== 'number' || !Number.isSafeInteger(deviceSeq) || deviceSeq < 1) {
      throw new ApiError(400, 'invalid_packet', 'deviceSeq must be a positive safe integer.');
    }
    if (typeof keyEpoch !== 'number' || !Number.isSafeInteger(keyEpoch) || keyEpoch < 1) {
      throw new ApiError(400, 'invalid_packet', 'keyEpoch must be a positive integer.');
    }

    const iv = obj.iv;
    const ciphertext = obj.ciphertext;
    const aad = obj.aad;
    if (typeof iv !== 'string' || typeof ciphertext !== 'string' || typeof aad !== 'string') {
      throw new ApiError(400, 'invalid_packet', 'iv, ciphertext, and aad must be strings.');
    }
    if (aad.length > MAX_PACKET_AAD_CHARS) {
      throw new ApiError(413, 'payload_too_large', 'Packet AAD exceeds size limit.');
    }

    const expectedAad = canonicalizePacketAad({
      v: SYNC_PROTOCOL_VERSION,
      groupId,
      senderDeviceId,
      packetId,
      deviceSeq,
      keyEpoch,
    });
    if (aad !== expectedAad) {
      throw new ApiError(400, 'invalid_packet_aad', 'Packet AAD does not match envelope metadata.');
    }

    const ivBytes = decodeBase64Strict(iv, MAX_PACKET_IV_BYTES);
    if (ivBytes.byteLength !== MAX_PACKET_IV_BYTES) {
      throw new ApiError(400, 'invalid_packet', 'Packet IV must decode to exactly 12 bytes.');
    }

    const ctBytes = decodeBase64Strict(ciphertext, MAX_PACKET_CIPHERTEXT_BYTES);
    if (ctBytes.byteLength < MIN_PACKET_CIPHERTEXT_BYTES) {
      throw new ApiError(400, 'invalid_packet', 'Packet ciphertext is shorter than AES-GCM tag.');
    }

    const aadByteLength = new TextEncoder().encode(aad).byteLength;
    out.push({
      v: 1,
      packetId,
      groupId,
      senderDeviceId,
      deviceSeq,
      keyEpoch,
      iv,
      ciphertext,
      aad,
      byteSize: ivBytes.byteLength + ctBytes.byteLength + aadByteLength,
    });
  }

  return out;
}

export function validateAckPacketIds(rawIds: unknown, allowEmpty: boolean): string[] {
  if (!Array.isArray(rawIds)) {
    throw new ApiError(400, 'invalid_ack', 'packetIds must be an array.');
  }
  if (!allowEmpty && rawIds.length === 0) {
    throw new ApiError(400, 'invalid_ack', 'packetIds must not be empty.');
  }
  if (rawIds.length > MAX_ACK_IDS) {
    throw new ApiError(400, 'invalid_ack', `Maximum ${MAX_ACK_IDS} packetIds per ack request.`);
  }
  const unique = new Set<string>();
  for (const id of rawIds) {
    unique.add(assertPacketId(id));
  }
  return Array.from(unique);
}
