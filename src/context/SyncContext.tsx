import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  PairedDeviceRecord,
  SyncConflictRecord,
  SyncPendingBookRecord,
} from '../types/sync';
import {
  getAllPairedDevices,
  getAllSyncConflicts,
  getAllSyncPendingBooks,
} from '../storage/db';
import { createIdbSyncStoreDriver } from '../sync/idbSyncDriver';
import { registerActiveSyncEngine } from '../sync/syncBridge';
import {
  SyncEngine,
  type PendingInitiatorPairing,
  type PendingJoinerPairing,
  type SyncResultSummary,
  type SyncStatusSnapshot,
} from '../sync/syncEngine';
import { useLibrary } from './LibraryContext';
import { useTheme } from './ThemeContext';

const INITIAL_STATUS: SyncStatusSnapshot = {
  status: 'disabled',
  enabled: false,
  paired: false,
  deviceId: '',
  deviceName: 'ImTheReader Device',
  keyEpoch: 1,
  pendingOutboxCount: 0,
  conflictCount: 0,
  pendingBookCount: 0,
};

interface SyncContextValue {
  statusSnapshot: SyncStatusSnapshot;
  devices: PairedDeviceRecord[];
  conflicts: SyncConflictRecord[];
  pendingBooks: SyncPendingBookRecord[];
  refreshSyncState: () => Promise<void>;
  refreshDevicePresence: (options?: { force?: boolean }) => Promise<void>;
  syncNow: () => Promise<SyncResultSummary>;
  startPairingAsInitiator: (params: {
    serverUrl: string;
    deviceName?: string;
    ttlMs?: number;
  }) => Promise<PendingInitiatorPairing>;
  pollInitiatorPairingStatus: () => Promise<PendingInitiatorPairing>;
  approvePairing: (params: { sasConfirmed: boolean }) => Promise<void>;
  cancelPairing: () => Promise<void>;
  claimPairingAsJoiner: (params: {
    serverUrl: string;
    code: string;
    deviceName?: string;
  }) => Promise<PendingJoinerPairing>;
  pollJoinerPairingResult: (params?: {
    sasConfirmed?: boolean;
  }) => Promise<'pending' | 'sas_ready' | 'approved'>;
  getPendingJoinerPairing: () => PendingJoinerPairing | null;
  revokeDevice: (targetDeviceId: string) => Promise<{ newKeyEpoch: number }>;
  unlinkLocalDevice: () => Promise<void>;
  setSyncEnabled: (enabled: boolean) => Promise<void>;
  setDeviceName: (name: string) => Promise<void>;
  resolveConflict: (
    conflictId: string,
    choice: 'keep_local' | 'use_remote' | 'merged',
    mergedText?: string
  ) => Promise<void>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

/**
 * Headless sync lifecycle provider (no Settings UI yet — Phase 2D).
 * Keeps sync completely inert when disabled so offline/local-first reading has zero overhead.
 */
export const SyncProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { settings, restoreRemotePreferences } = useTheme();
  const { refreshLibrary } = useLibrary();

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const restoreRemoteRef = useRef(restoreRemotePreferences);
  restoreRemoteRef.current = restoreRemotePreferences;

  const refreshLibraryRef = useRef(refreshLibrary);
  refreshLibraryRef.current = refreshLibrary;

  const [statusSnapshot, setStatusSnapshot] =
    useState<SyncStatusSnapshot>(INITIAL_STATUS);
  const [devices, setDevices] = useState<PairedDeviceRecord[]>([]);
  const [conflicts, setConflicts] = useState<SyncConflictRecord[]>([]);
  const [pendingBooks, setPendingBooks] = useState<SyncPendingBookRecord[]>([]);

  const loadAuxState = useCallback(async () => {
    try {
      const [devs, confs, pend] = await Promise.all([
        getAllPairedDevices(),
        getAllSyncConflicts(),
        getAllSyncPendingBooks(),
      ]);
      setDevices(devs);
      setConflicts(confs);
      setPendingBooks(pend);
    } catch {
      // Ignore if IndexedDB is unavailable in restricted contexts
    }
  }, []);

  const engineRef = useRef<SyncEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new SyncEngine({
      store: createIdbSyncStoreDriver(),
      getSettings: () => settingsRef.current,
      onRemoteSettingsApplied: (next) => {
        restoreRemoteRef.current(next);
      },
      onRemoteLibraryChanged: async () => {
        await refreshLibraryRef.current();
      },
      onStatusChanged: (snap) => {
        setStatusSnapshot(snap);
        void loadAuxState();
      },
    });
  }

  const refreshSyncState = useCallback(async () => {
    const engine = engineRef.current!;
    const snap = await engine.getStatusSnapshot();
    setStatusSnapshot(snap);
    await loadAuxState();
  }, [loadAuxState]);

  const refreshDevicePresence = useCallback(
    async (options?: { force?: boolean }) => {
      const updated = await engineRef.current!.refreshDevicePresence(options);
      if (updated || options?.force) {
        await loadAuxState();
      }
    },
    [loadAuxState]
  );

  useEffect(() => {
    const engine = engineRef.current!;
    registerActiveSyncEngine(engine);

    void engine
      .ensureInitialized()
      .then(async (state) => {
        await loadAuxState();
        if (state.enabled && state.groupId && state.syncKey && navigator.onLine) {
          void engine.syncNow().catch(() => undefined);
        }
      })
      .catch(() => undefined);

    const onOnline = () => {
      void engine.syncNow().catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void engine.syncNow().catch(() => undefined);
      }
    };

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      registerActiveSyncEngine(null);
    };
  }, [loadAuxState]);

  const syncNow = useCallback(() => engineRef.current!.syncNow(), []);
  const startPairingAsInitiator = useCallback(
    (params: { serverUrl: string; deviceName?: string; ttlMs?: number }) =>
      engineRef.current!.startPairingAsInitiator(params),
    []
  );
  const pollInitiatorPairingStatus = useCallback(
    () => engineRef.current!.pollInitiatorPairingStatus(),
    []
  );
  const approvePairing = useCallback(
    (params: { sasConfirmed: boolean }) =>
      engineRef.current!.approvePairing(params),
    []
  );
  const cancelPairing = useCallback(() => engineRef.current!.cancelPairing(), []);
  const claimPairingAsJoiner = useCallback(
    (params: { serverUrl: string; code: string; deviceName?: string }) =>
      engineRef.current!.claimPairingAsJoiner(params),
    []
  );
  const pollJoinerPairingResult = useCallback(
    (params?: { sasConfirmed?: boolean }) =>
      engineRef.current!.pollJoinerPairingResult(params),
    []
  );
  const getPendingJoinerPairing = useCallback(
    () => engineRef.current!.getPendingJoinerPairing(),
    []
  );
  const revokeDevice = useCallback(
    (targetDeviceId: string) => engineRef.current!.revokeDevice(targetDeviceId),
    []
  );
  const unlinkLocalDevice = useCallback(
    () => engineRef.current!.unlinkLocalDevice(),
    []
  );
  const setSyncEnabled = useCallback(
    (enabled: boolean) => engineRef.current!.setEnabled(enabled),
    []
  );
  const setDeviceName = useCallback(
    (name: string) => engineRef.current!.setDeviceName(name),
    []
  );
  const resolveConflict = useCallback(
    (
      conflictId: string,
      choice: 'keep_local' | 'use_remote' | 'merged',
      mergedText?: string
    ) => engineRef.current!.resolveConflict(conflictId, choice, mergedText),
    []
  );

  const value = useMemo<SyncContextValue>(
    () => ({
      statusSnapshot,
      devices,
      conflicts,
      pendingBooks,
      refreshSyncState,
      refreshDevicePresence,
      syncNow,
      startPairingAsInitiator,
      pollInitiatorPairingStatus,
      approvePairing,
      cancelPairing,
      claimPairingAsJoiner,
      pollJoinerPairingResult,
      getPendingJoinerPairing,
      revokeDevice,
      unlinkLocalDevice,
      setSyncEnabled,
      setDeviceName,
      resolveConflict,
    }),
    [
      statusSnapshot,
      devices,
      conflicts,
      pendingBooks,
      refreshSyncState,
      refreshDevicePresence,
      syncNow,
      startPairingAsInitiator,
      pollInitiatorPairingStatus,
      approvePairing,
      cancelPairing,
      claimPairingAsJoiner,
      pollJoinerPairingResult,
      getPendingJoinerPairing,
      revokeDevice,
      unlinkLocalDevice,
      setSyncEnabled,
      setDeviceName,
      resolveConflict,
    ]
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
};

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used inside SyncProvider');
  return ctx;
}
