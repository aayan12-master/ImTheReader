import type {
  EncryptedSyncPacket,
  PairingRevealA,
  PairingRevealB,
  WrappedKeyBundle,
} from '../types/sync';
import { signSyncRequest } from './crypto';

export class RelayHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'RelayHttpError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }

  get isRetryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export interface RelayAuthContext {
  deviceId: string;
  signPrivateKey: CryptoKey;
}

export interface RelayTransportOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface RelayPairInitResponse {
  v: 2;
  pairingId: string;
  groupId: string;
  expiresAt: number;
  status: 'waiting';
  currentKeyEpoch: number;
}

export interface RelayPairClaimResponse {
  v: 2;
  pairingId: string;
  groupId: string;
  initiatorDeviceId: string;
  commitA: string;
  pubSignA: JsonWebKey;
  expiresAt: number;
}

export interface RelayPairStatusResponse {
  v: 2;
  pairingId: string;
  status: 'waiting' | 'claimed' | 'approved' | 'expired';
  expiresAt: number;
  claimerDeviceId?: string | null;
  pubSignB?: JsonWebKey | null;
  commitB?: string | null;
  revealA?: PairingRevealA | null;
  revealB?: PairingRevealB | null;
  encDeviceInfoB?: string | null;
}

export interface RelayPairRevealResponse {
  v: 2;
  pairingId: string;
  role: 'initiator' | 'claimer';
  accepted: boolean;
}

export interface RelayPairApproveResponse {
  v: 2;
  pairingId: string;
  status: 'approved';
  registeredDeviceId: string;
  currentKeyEpoch: number;
}

export type RelayPairResultResponse =
  | {
      v: 2;
      status: 'pending';
      stage: 'awaiting_initiator_reveal' | 'awaiting_claimer_reveal' | 'awaiting_approval';
      expiresAt: number;
      revealA?: PairingRevealA | null;
    }
  | {
      v: 2;
      status: 'approved';
      groupId: string;
      initiatorDeviceId: string;
      initiatorPubSignJwk: JsonWebKey;
      revealA: PairingRevealA;
      wrappedBundle: WrappedKeyBundle;
      rosterSig: string;
      keyEpoch: number;
    };

export interface RelayDeviceInfo {
  deviceId: string;
  pubSignJwk: JsonWebKey;
  keyEpochHint: number;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface RelayPushResponse {
  acceptedOpIds: string[];
  rejectedOpIds: Array<{ opId: string; reason: string }>;
  currentKeyEpoch: number;
  deliveredTo: number;
}

export interface RelayPullResponse {
  packets: EncryptedSyncPacket[];
  hasMore: boolean;
  retentionGap: boolean;
  currentKeyEpoch: number;
}

export interface RelayAckResponse {
  ackedCount: number;
  deletedPacketsCount: number;
}

export function normalizeRelayBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Sync server URL is required.');
  }
  const parsed = new URL(trimmed);
  if (
    parsed.protocol !== 'https:' &&
    !(
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    )
  ) {
    throw new Error('Sync server URL must use HTTPS (except localhost for development).');
  }
  return trimmed;
}

/**
 * Signed HTTP transport implementing the Phase 2B Cloudflare Workers + D1 API contract verbatim.
 * Signs exact `URL.pathname` (excluding query string) per API_CONTRACT.md.
 */
export class RelayTransport {
  readonly baseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => number;

  constructor(options: RelayTransportOptions) {
    this.baseUrl = normalizeRelayBaseUrl(options.baseUrl);
    this.#fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
  }

  async #request<T>(params: {
    method: 'GET' | 'POST';
    path: string; // may include query string
    body?: unknown;
    auth?: RelayAuthContext;
  }): Promise<T> {
    const fullUrl = `${this.baseUrl}${params.path}`;
    const urlObj = new URL(fullUrl);
    const bodyText =
      params.method === 'POST' && params.body !== undefined
        ? JSON.stringify(params.body)
        : '';

    const headers = new Headers();
    if (params.method === 'POST') {
      headers.set('Content-Type', 'application/json');
    }

    if (params.auth) {
      const timestampMs = this.#now();
      const nonce = `n-${crypto.randomUUID()}`;
      const signature = await signSyncRequest({
        privateKey: params.auth.signPrivateKey,
        method: params.method,
        path: urlObj.pathname,
        bodyText,
        timestampMs,
        nonce,
      });
      headers.set('X-Sync-Device-Id', params.auth.deviceId);
      headers.set('X-Sync-Timestamp', String(timestampMs));
      headers.set('X-Sync-Nonce', nonce);
      headers.set('X-Sync-Signature', signature);
    }

    let response: Response;
    try {
      response = await this.#fetchImpl(fullUrl, {
        method: params.method,
        headers,
        body: params.method === 'POST' ? bodyText : undefined,
      });
    } catch (err) {
      throw new RelayHttpError(
        0,
        'network_error',
        err instanceof Error ? err.message : 'Unable to reach sync relay.'
      );
    }

    let json: Record<string, unknown> = {};
    try {
      json = (await response.json()) as Record<string, unknown>;
    } catch {
      json = {};
    }

    if (!response.ok) {
      const retryRaw = response.headers.get('Retry-After');
      const retryAfterSec =
        retryRaw && /^\d+$/.test(retryRaw.trim()) ? Number(retryRaw.trim()) : undefined;
      throw new RelayHttpError(
        response.status,
        typeof json.error === 'string' ? json.error : `http_${response.status}`,
        typeof json.message === 'string'
          ? json.message
          : `Relay returned HTTP ${response.status}.`,
        retryAfterSec
      );
    }

    return json as T;
  }

  health(): Promise<{ ok: boolean; apiVersion: number }> {
    return this.#request({ method: 'GET', path: '/v1/health' });
  }

  pairInit(
    auth: RelayAuthContext,
    body: {
      v: 2;
      lookupId: string;
      groupId: string;
      commitA: string;
      pubSignA?: JsonWebKey;
      ttlMs?: number;
    }
  ): Promise<RelayPairInitResponse> {
    return this.#request({ method: 'POST', path: '/v1/pair/init', body, auth });
  }

  pairClaim(
    auth: RelayAuthContext,
    body: {
      v: 2;
      lookupId: string;
      commitB: string;
      pubSignB: JsonWebKey;
      encDeviceInfoB?: string;
    }
  ): Promise<RelayPairClaimResponse> {
    return this.#request({ method: 'POST', path: '/v1/pair/claim', body, auth });
  }

  pairReveal(
    auth: RelayAuthContext,
    pairingId: string,
    body:
      | {
          v: 2;
          role: 'initiator';
          ePubA: JsonWebKey;
          idEcdhPubA: JsonWebKey;
          nonceA: string;
          sigA: string;
        }
      | {
          v: 2;
          role: 'claimer';
          ePubB: JsonWebKey;
          idEcdhPubB: JsonWebKey;
          nonceB: string;
          sigB: string;
        }
  ): Promise<RelayPairRevealResponse> {
    return this.#request({
      method: 'POST',
      path: `/v1/pair/${encodeURIComponent(pairingId)}/reveal`,
      body,
      auth,
    });
  }

  pairStatus(
    auth: RelayAuthContext,
    pairingId: string
  ): Promise<RelayPairStatusResponse> {
    return this.#request({
      method: 'GET',
      path: `/v1/pair/${encodeURIComponent(pairingId)}/status`,
      auth,
    });
  }

  pairApprove(
    auth: RelayAuthContext,
    pairingId: string,
    body: {
      v: 2;
      claimerDeviceId: string;
      claimerPubSignJwk: JsonWebKey;
      wrappedBundle: WrappedKeyBundle;
      rosterSig: string;
    }
  ): Promise<RelayPairApproveResponse> {
    return this.#request({
      method: 'POST',
      path: `/v1/pair/${encodeURIComponent(pairingId)}/approve`,
      body,
      auth,
    });
  }

  pairCancel(
    auth: RelayAuthContext,
    pairingId: string
  ): Promise<{ pairingId: string; status: 'cancelled' }> {
    return this.#request({
      method: 'POST',
      path: `/v1/pair/${encodeURIComponent(pairingId)}/cancel`,
      body: {},
      auth,
    });
  }

  pairResult(
    auth: RelayAuthContext,
    pairingId: string
  ): Promise<RelayPairResultResponse> {
    return this.#request({
      method: 'GET',
      path: `/v1/pair/${encodeURIComponent(pairingId)}/result`,
      auth,
    });
  }

  listDevices(
    auth: RelayAuthContext
  ): Promise<{
    groupId: string;
    currentKeyEpoch: number;
    devices: RelayDeviceInfo[];
  }> {
    return this.#request({ method: 'GET', path: '/v1/devices', auth });
  }

  revokeDevice(
    auth: RelayAuthContext,
    targetDeviceId: string,
    body?: { newKeyEpoch?: number }
  ): Promise<{
    revoked: boolean;
    alreadyRevoked: boolean;
    targetDeviceId: string;
    revokedAt: number;
    currentKeyEpoch: number;
  }> {
    return this.#request({
      method: 'POST',
      path: `/v1/devices/${encodeURIComponent(targetDeviceId)}/revoke`,
      body: body ?? {},
      auth,
    });
  }

  advanceEpoch(
    auth: RelayAuthContext,
    newKeyEpoch: number,
    rotationToken?: string
  ): Promise<{
    groupId: string;
    currentKeyEpoch: number;
    idempotentReplay?: boolean;
    rotationToken?: string;
  }> {
    return this.#request({
      method: 'POST',
      path: '/v1/sync/epoch',
      body: {
        newKeyEpoch,
        ...(rotationToken !== undefined ? { rotationToken } : {}),
      },
      auth,
    });
  }

  pushPackets(
    auth: RelayAuthContext,
    packets: EncryptedSyncPacket[]
  ): Promise<RelayPushResponse> {
    return this.#request({
      method: 'POST',
      path: '/v1/sync/push',
      body: { packets },
      auth,
    });
  }

  pullPackets(auth: RelayAuthContext, limit = 50): Promise<RelayPullResponse> {
    const safeLimit = Math.min(50, Math.max(1, Math.trunc(limit)));
    return this.#request({
      method: 'GET',
      path: `/v1/sync/pull?limit=${safeLimit}`,
      auth,
    });
  }

  ackPackets(
    auth: RelayAuthContext,
    packetIds: string[],
    clearRetentionGap = false
  ): Promise<RelayAckResponse> {
    return this.#request({
      method: 'POST',
      path: '/v1/sync/ack',
      body: { packetIds, ...(clearRetentionGap ? { clearRetentionGap: true } : {}) },
      auth,
    });
  }
}
