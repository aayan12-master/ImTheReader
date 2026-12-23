export interface ParsedHlc {
  ts: number;
  counter: number;
  deviceId: string;
}

const MAX_TS_DIGITS = 13;
const MAX_COUNTER = 99_999;

export function formatHlc(ts: number, counter: number, deviceId: string): string {
  const safeTs = Math.max(0, Math.min(9_999_999_999_999, Math.trunc(ts)));
  const safeCounter = Math.max(0, Math.min(MAX_COUNTER, Math.trunc(counter)));
  const cleanDevice = deviceId.trim() || 'unknown';
  return `${String(safeTs).padStart(MAX_TS_DIGITS, '0')}-${String(safeCounter).padStart(5, '0')}-${cleanDevice}`;
}

export function parseHlc(raw: unknown): ParsedHlc | null {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^(\d{13})-(\d{5})-(.+)$/);
  if (!m) return null;
  const ts = Number(m[1]);
  const counter = Number(m[2]);
  const deviceId = m[3];
  if (!Number.isFinite(ts) || !Number.isFinite(counter) || !deviceId) {
    return null;
  }
  return { ts, counter, deviceId };
}

/**
 * Deterministic total ordering across Hybrid Logical Clocks:
 * compares physical timestamp, then logical counter, then deviceId.
 */
export function compareHlc(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.ts !== pb.ts) return pa.ts < pb.ts ? -1 : 1;
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1;
  if (pa.deviceId !== pb.deviceId) return pa.deviceId < pb.deviceId ? -1 : 1;
  return 0;
}

export interface HlcGenerator {
  tick: (nowMs?: number) => string;
  receive: (remoteHlc: string, nowMs?: number) => string;
  current: () => string | undefined;
}

/**
 * Maintains a device-local Hybrid Logical Clock resilient to modest clock skew
 * while ensuring strictly monotonic event ordering within a device.
 */
export function createHlcGenerator(
  deviceId: string,
  initialHlc?: string
): HlcGenerator {
  const initial = parseHlc(initialHlc);
  let lastTs = initial?.ts ?? 0;
  let lastCounter = initial?.counter ?? 0;
  let hasEmitted = Boolean(initial);

  return {
    tick(nowMs = Date.now()) {
      const physical = Math.max(0, Math.trunc(nowMs));
      if (!hasEmitted) {
        hasEmitted = true;
        lastTs = physical;
        lastCounter = 0;
      } else if (physical > lastTs) {
        lastTs = physical;
        lastCounter = 0;
      } else {
        lastCounter = Math.min(MAX_COUNTER, lastCounter + 1);
      }
      return formatHlc(lastTs, lastCounter, deviceId);
    },
    receive(remoteHlc: string, nowMs = Date.now()) {
      const remote = parseHlc(remoteHlc);
      if (!remote) {
        return this.tick(nowMs);
      }
      const physical = Math.max(0, Math.trunc(nowMs));
      const nextTs = Math.max(lastTs, remote.ts, physical);
      let nextCounter = 0;
      if (!hasEmitted && remote.ts === nextTs) {
        nextCounter = Math.min(MAX_COUNTER, remote.counter + 1);
      } else if (nextTs === lastTs && nextTs === remote.ts) {
        nextCounter = Math.min(MAX_COUNTER, Math.max(lastCounter, remote.counter) + 1);
      } else if (nextTs === lastTs) {
        nextCounter = Math.min(MAX_COUNTER, lastCounter + 1);
      } else if (nextTs === remote.ts) {
        nextCounter = Math.min(MAX_COUNTER, remote.counter + 1);
      } else {
        nextCounter = 0;
      }
      hasEmitted = true;
      lastTs = nextTs;
      lastCounter = nextCounter;
      return formatHlc(lastTs, lastCounter, deviceId);
    },
    current() {
      return hasEmitted ? formatHlc(lastTs, lastCounter, deviceId) : undefined;
    },
  };
}
