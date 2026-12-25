import { runCleanup } from './cleanup.ts';
import type { Env, ExecutionContext, ScheduledEvent } from './env.ts';
import {
  handleAdvanceEpoch,
  handleListDevices,
  handleRevokeDevice,
} from './handlers/devices.ts';
import {
  handlePairApprove,
  handlePairCancel,
  handlePairClaim,
  handlePairInit,
  handlePairResult,
  handlePairReveal,
  handlePairStatus,
} from './handlers/pairing.ts';
import { handleSyncAck, handleSyncPull, handleSyncPush } from './handlers/sync.ts';
import {
  ApiError,
  assertHttpsOrDev,
  corsPreflightResponse,
  jsonResponse,
  logCoarseEvent,
  resolveCorsOrigin,
} from './http.ts';
import { assertSafeId } from './validation.ts';

const PAIR_STATUS_RE = /^\/v1\/pair\/([^/]+)\/status$/;
const PAIR_REVEAL_RE = /^\/v1\/pair\/([^/]+)\/reveal$/;
const PAIR_APPROVE_RE = /^\/v1\/pair\/([^/]+)\/approve$/;
const PAIR_CANCEL_RE = /^\/v1\/pair\/([^/]+)\/cancel$/;
const PAIR_RESULT_RE = /^\/v1\/pair\/([^/]+)\/result$/;
const DEVICE_REVOKE_RE = /^\/v1\/devices\/([^/]+)\/revoke$/;

function decodePathId(raw: string, fieldName: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new ApiError(400, 'invalid_identifier', `Malformed ${fieldName} path encoding.`);
  }
  return assertSafeId(decoded, fieldName);
}

export async function handleRelayRequest(
  request: Request,
  env: Env,
  nowMs: number = Date.now()
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  let corsOrigin: string | null = null;
  let isHttps = url.protocol === 'https:';
  let routePattern = pathname;

  try {
    isHttps = assertHttpsOrDev(url, env);
    corsOrigin = resolveCorsOrigin(request, env);

    if (method === 'OPTIONS') {
      return corsPreflightResponse(corsOrigin, isHttps);
    }

    if (pathname === '/v1/health') {
      routePattern = '/v1/health';
      if (method !== 'GET') {
        throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed for /v1/health.');
      }
      return jsonResponse(
        { ok: true, apiVersion: 1, pairingProtocolVersion: 2 },
        200,
        corsOrigin,
        isHttps
      );
    }

    if (pathname === '/v1/pair/init') {
      routePattern = '/v1/pair/init';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for /v1/pair/init.');
      }
      return await handlePairInit(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    if (pathname === '/v1/pair/claim') {
      routePattern = '/v1/pair/claim';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for /v1/pair/claim.');
      }
      return await handlePairClaim(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    const pairStatusMatch = PAIR_STATUS_RE.exec(pathname);
    if (pairStatusMatch) {
      routePattern = '/v1/pair/:id/status';
      if (method !== 'GET') {
        throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed for pairing status.');
      }
      const pairingId = decodePathId(pairStatusMatch[1], 'pairingId');
      return await handlePairStatus(request, env, pathname, pairingId, corsOrigin, isHttps, nowMs);
    }

    const pairRevealMatch = PAIR_REVEAL_RE.exec(pathname);
    if (pairRevealMatch) {
      routePattern = '/v1/pair/:id/reveal';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for pairing reveal.');
      }
      const pairingId = decodePathId(pairRevealMatch[1], 'pairingId');
      return await handlePairReveal(request, env, pathname, pairingId, corsOrigin, isHttps, nowMs);
    }

    const pairApproveMatch = PAIR_APPROVE_RE.exec(pathname);
    if (pairApproveMatch) {
      routePattern = '/v1/pair/:id/approve';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for pairing approval.');
      }
      const pairingId = decodePathId(pairApproveMatch[1], 'pairingId');
      return await handlePairApprove(request, env, pathname, pairingId, corsOrigin, isHttps, nowMs);
    }

    const pairCancelMatch = PAIR_CANCEL_RE.exec(pathname);
    if (pairCancelMatch) {
      routePattern = '/v1/pair/:id/cancel';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for pairing cancellation.');
      }
      const pairingId = decodePathId(pairCancelMatch[1], 'pairingId');
      return await handlePairCancel(request, env, pathname, pairingId, corsOrigin, isHttps, nowMs);
    }

    const pairResultMatch = PAIR_RESULT_RE.exec(pathname);
    if (pairResultMatch) {
      routePattern = '/v1/pair/:id/result';
      if (method !== 'GET') {
        throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed for pairing result.');
      }
      const pairingId = decodePathId(pairResultMatch[1], 'pairingId');
      return await handlePairResult(request, env, pathname, pairingId, corsOrigin, isHttps, nowMs);
    }

    if (pathname === '/v1/devices') {
      routePattern = '/v1/devices';
      if (method !== 'GET') {
        throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed for /v1/devices.');
      }
      return await handleListDevices(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    const revokeMatch = DEVICE_REVOKE_RE.exec(pathname);
    if (revokeMatch) {
      routePattern = '/v1/devices/:id/revoke';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for device revocation.');
      }
      const targetDeviceId = decodePathId(revokeMatch[1], 'deviceId');
      return await handleRevokeDevice(
        request,
        env,
        pathname,
        targetDeviceId,
        corsOrigin,
        isHttps,
        nowMs
      );
    }

    if (pathname === '/v1/sync/epoch') {
      routePattern = '/v1/sync/epoch';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for /v1/sync/epoch.');
      }
      return await handleAdvanceEpoch(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    if (pathname === '/v1/sync/push') {
      routePattern = '/v1/sync/push';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for /v1/sync/push.');
      }
      return await handleSyncPush(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    if (pathname === '/v1/sync/pull') {
      routePattern = '/v1/sync/pull';
      if (method !== 'GET') {
        throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed for /v1/sync/pull.');
      }
      return await handleSyncPull(request, env, url, corsOrigin, isHttps, nowMs);
    }

    if (pathname === '/v1/sync/ack') {
      routePattern = '/v1/sync/ack';
      if (method !== 'POST') {
        throw new ApiError(405, 'method_not_allowed', 'Only POST is allowed for /v1/sync/ack.');
      }
      return await handleSyncAck(request, env, pathname, corsOrigin, isHttps, nowMs);
    }

    routePattern = '/unknown';
    throw new ApiError(404, 'not_found', 'Endpoint not found.');
  } catch (err) {
    if (err instanceof ApiError) {
      logCoarseEvent(routePattern, err.status, err.code);
      return jsonResponse(
        { error: err.code, message: err.message },
        err.status,
        corsOrigin,
        isHttps,
        err.extraHeaders
      );
    }
    logCoarseEvent(routePattern, 500, 'internal_error');
    return jsonResponse(
      { error: 'internal_error', message: 'An unexpected server error occurred.' },
      500,
      corsOrigin,
      isHttps
    );
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    return handleRelayRequest(request, env, Date.now());
  },

  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(runCleanup(env, Date.now()));
  },
};
