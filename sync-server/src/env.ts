export interface D1Meta {
  changes: number;
  duration?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[]
  ): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface Env {
  DB: D1Database;
  ENVIRONMENT?: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_INSECURE_HTTP?: string;
  RATE_LIMIT_SALT?: string;
  PAIRING_LOOKUP_SECRET?: string;
  PAIR_RATE_LIMITER?: RateLimitBinding;
  SYNC_RATE_LIMITER?: RateLimitBinding;
}

export const SYNC_PROTOCOL_VERSION = 1;
export const PAIRING_PROTOCOL_VERSION = 2;
export const MAX_PACKET_CIPHERTEXT_BYTES = 256 * 1024; // 256 KB
export const MIN_PACKET_CIPHERTEXT_BYTES = 16; // AES-GCM 128-bit auth tag
export const MAX_PACKET_IV_BYTES = 12; // 96-bit AES-GCM IV
export const MAX_PACKET_AAD_CHARS = 1024;
export const MAX_BATCH_PACKETS = 50;
export const MAX_PUSH_BODY_BYTES = 1024 * 1024; // 1 MB
export const MAX_CONTROL_BODY_BYTES = 64 * 1024; // 64 KB
export const MAX_GROUP_MAILBOX_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_ENC_DEVICE_INFO_CHARS = 4096;
export const MAX_WRAPPED_BUNDLE_JSON_CHARS = 8192;
export const MAX_ACK_IDS = 100;
export const MAX_PULL_LIMIT = 50;
export const D1_IN_CHUNK_SIZE = 50; // safely below D1's 100 bound-parameter limit

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PAIR_CODE_MIN_TTL_MS = 60 * 1000; // 1 minute
export const PAIR_MAX_ATTEMPTS = 5;
export const PAIR_MAX_ACTIVE_PER_GROUP = 5;
// Max active (non-revoked) devices per sync group, including the initiating device.
// Chosen for generous multi-device personal reading while keeping worst-case fanout bounded.
export const MAX_DEVICES_PER_GROUP = 16;
// Max SQL statements per D1 db.batch() invocation during sync-push fanout.
// With MAX_DEVICES_PER_GROUP = 16 (<= 15 recipients/packet), each packet uses <= 16 statements.
export const MAX_FANOUT_STATEMENTS_PER_BATCH = 200;

export const REQUEST_CLOCK_SKEW_MS = 5 * 60 * 1000; // ±5 minutes
export const NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const LAST_SEEN_THROTTLE_MS = 10 * 60 * 1000; // 10 minutes
export const PACKET_RETENTION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Retain revoked device rows and inactive solo groups for 90 days (3x packet retention TTL)
// so offline peers returning after prolonged absence still observe clean group state.
export const REVOKED_DEVICE_RETENTION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const INACTIVE_SOLO_GROUP_RETENTION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const CLEANUP_DELETE_BATCH_LIMIT = 500;
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const PAIR_CLAIM_IP_LIMIT = 10;
export const PAIR_INIT_IP_LIMIT = 10;
