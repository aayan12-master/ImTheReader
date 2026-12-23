import type {
  BookFormat,
  BookLocation,
  Bookmark,
  Highlight,
  ReadingSession,
  ReadingStatus,
} from '../types';

export const SYNC_PROTOCOL_VERSION = 1;
export const SYNC_MAX_PACKET_BYTES = 256 * 1024; // 256 KB ciphertext hard cap
export const SYNC_MAX_QUOTE_CHARS = 4096;
export const SYNC_MAX_NOTE_BYTES = 16 * 1024;
export const SYNC_MAX_DESCRIPTION_CHARS = 600;
export const SYNC_PAIR_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const SYNC_RETENTION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SYNC_REQUEST_CLOCK_SKEW_MS = 5 * 60 * 1000; // ±5 minutes

/**
 * Preferences that intentionally stay device-local by default per Phase 1 decision.
 */
export const DEVICE_LOCAL_PREF_KEYS = new Set<string>([
  'libraryView',
  'accessibility',
]);

export const FORBIDDEN_SYNC_PAYLOAD_KEYS = [
  'buffer',
  'fileBytes',
  'fileData',
  'bookFiles',
  'binary',
  'blob',
  'rawText',
  'fullText',
  'coverDataUrl',
  'epubLocationsCache',
] as const;

export type SyncStatus =
  | 'disabled'
  | 'not_connected'
  | 'waiting_for_device'
  | 'paired'
  | 'synchronizing'
  | 'synced'
  | 'offline_pending'
  | 'error';

export type SyncEntityType =
  | 'book_meta'
  | 'book_progress'
  | 'book_notes'
  | 'bookmark'
  | 'highlight'
  | 'session'
  | 'highlight_style'
  | 'preference'
  | 'device_meta'
  | 'key_rotation'
  | 'snapshot_request'
  | 'snapshot_chunk';

export interface SyncOperationPayload {
  opId: string;
  senderDeviceId: string;
  deviceSeq: number;
  hlc: string;
  baseHlc?: string;
  entityType: SyncEntityType;
  entityId: string;
  bookSha256?: string;
  action: 'upsert' | 'delete';
  data?: Record<string, unknown>;
}

export interface SyncPacketAad {
  v: typeof SYNC_PROTOCOL_VERSION;
  groupId: string;
  senderDeviceId: string;
  packetId: string;
  deviceSeq: number;
  keyEpoch: number;
}

export interface EncryptedSyncPacket {
  v: typeof SYNC_PROTOCOL_VERSION;
  packetId: string;
  groupId: string;
  senderDeviceId: string;
  deviceSeq: number;
  keyEpoch: number;
  iv: string; // base64 12-byte random IV
  ciphertext: string; // base64 AES-GCM-256 output incl. 16-byte tag
  aad: string; // canonical JSON string of SyncPacketAad
}

export interface PairedDeviceRecord {
  deviceId: string;
  name: string;
  identitySignPubJwk: JsonWebKey;
  identityEcdhPubJwk: JsonWebKey;
  pairedAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
  isCurrentDevice: boolean;
}

export interface SyncEntityHlcIndex {
  bookMeta: Record<string, string>; // key: bookSha256
  bookProgress: Record<string, string>; // key: bookSha256
  bookNotes: Record<string, string>; // key: bookSha256
  highlights: Record<string, string>; // key: highlightId
  styles: Record<string, string>; // key: styleId
  prefs: Record<string, string>; // key: pref field path (e.g. "reader.fontSize")
}

export interface SyncStateRecord {
  key: 'local';
  enabled: boolean;
  serverUrl?: string;
  groupId?: string;
  deviceId: string;
  deviceName: string;
  keyEpoch: number;
  nextSeq: number;
  lastHlc?: string;
  lastSyncedAt?: number;
  lastError?: string;
  entityHlcs?: SyncEntityHlcIndex;
  // Structured-cloneable Web Crypto keys stored strictly in local IndexedDB
  identitySignPublicKey?: CryptoKey;
  identitySignPrivateKey?: CryptoKey;
  identitySignPublicJwk?: JsonWebKey;
  identityEcdhPublicKey?: CryptoKey;
  identityEcdhPrivateKey?: CryptoKey;
  identityEcdhPublicJwk?: JsonWebKey;
  syncKey?: CryptoKey;
  previousSyncKeys?: Record<number, CryptoKey>;
}

export interface SyncOutboxItem {
  opId: string;
  deviceSeq: number;
  entityType: SyncEntityType;
  entityId: string;
  bookSha256?: string;
  action: 'upsert' | 'delete';
  hlc: string;
  baseHlc?: string;
  payload: SyncOperationPayload;
  createdAt: number;
  attempts: number;
  nextRetryAt: number;
  status: 'pending' | 'in_flight' | 'acked' | 'failed';
  lastError?: string;
}

export interface SyncAppliedOpRecord {
  opId: string;
  senderDeviceId: string;
  deviceSeq: number;
  hlc: string;
  appliedAt: number;
}

export interface SyncPendingBookRecord {
  sha256: string;
  format: BookFormat;
  title: string;
  subtitle?: string;
  author: string;
  description?: string;
  categories?: string[];
  language?: string;
  publisher?: string;
  fileSize: number;
  pageCount?: number;
  chapterCount?: number;
  estimatedMinutes?: number;
  status: ReadingStatus;
  isFavorite: boolean;
  personalNotes: string;
  addedAt: number;
  lastOpenedAt?: number;
  completedAt?: number;
  progress: BookLocation;
  readingSeconds: number;
  bookmarks: Bookmark[];
  highlights: Highlight[];
  sessions: ReadingSession[];
  updatedHlc: string;
  metaHlc?: string;
  progressHlc?: string;
  notesHlc?: string;
  awaitingLocalFile: true;
  libraryRemoved?: boolean;
}

export interface SyncTombstoneRecord {
  key: string; // `${entityType}:${entityId}`
  entityType: SyncEntityType;
  entityId: string;
  bookSha256?: string;
  deletedHlc: string;
  deletedAt: number;
  deletedByDeviceId: string;
}

export interface SyncConflictRecord {
  conflictId: string;
  entityKey: string; // e.g. `book_notes:${sha256}` or `highlight_note:${hlId}`
  entityType: 'book_notes' | 'highlight_note';
  bookSha256: string;
  localText: string;
  remoteText: string;
  localHlc: string;
  remoteHlc: string;
  remoteDeviceId: string;
  remoteDeviceName?: string;
  detectedAt: number;
  resolved: boolean;
}

export interface WrappedKeyBundle {
  v: typeof SYNC_PROTOCOL_VERSION;
  purpose: 'pair_wrap' | 'key_rotation';
  contextId: string; // pairingId or `epoch-${keyEpoch}`
  fromDeviceId: string;
  toDeviceId: string;
  keyEpoch: number;
  iv: string;
  ciphertext: string;
  aad: string;
  ephemeralPubJwk?: JsonWebKey;
}
