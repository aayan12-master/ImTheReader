import type { SyncEngine } from './syncEngine';

let activeEngine: SyncEngine | null = null;
let scheduleTimer: ReturnType<typeof setTimeout> | null = null;
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;

export function registerActiveSyncEngine(engine: SyncEngine | null): void {
  activeEngine = engine;
  if (!engine) {
    if (scheduleTimer) {
      clearTimeout(scheduleTimer);
      scheduleTimer = null;
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }
}

export function getActiveSyncEngine(): SyncEngine | null {
  return activeEngine;
}

/**
 * Debounces outbound sync pushes (2s quiet window, 15s max wait during active reading)
 * per Phase 1 §3 without blocking local IndexedDB writes.
 */
export function notifyLocalSyncMutation(immediate = false): void {
  const engine = activeEngine;
  if (!engine) return;

  if (immediate) {
    if (scheduleTimer) {
      clearTimeout(scheduleTimer);
      scheduleTimer = null;
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    void engine.syncNow().catch(() => undefined);
    return;
  }

  if (scheduleTimer) {
    clearTimeout(scheduleTimer);
  }
  scheduleTimer = setTimeout(() => {
    scheduleTimer = null;
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    void engine.syncNow().catch(() => undefined);
  }, 2_000);

  if (!maxWaitTimer) {
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = null;
      if (scheduleTimer) {
        clearTimeout(scheduleTimer);
        scheduleTimer = null;
      }
      void engine.syncNow().catch(() => undefined);
    }, 15_000);
  }
}
