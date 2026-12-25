import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CloudOff,
  FileWarning,
  GitMerge,
  KeyRound,
  Laptop,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
} from 'lucide-react';
import { useLibrary } from '../../context/LibraryContext';
import { useSync } from '../../context/SyncContext';
import type {
  PendingInitiatorPairing,
  PendingJoinerPairing,
} from '../../sync/syncEngine';
import { RelayHttpError } from '../../sync/transport';
import type { SyncConflictRecord, SyncStatus } from '../../types/sync';
import { formatRelativeTime } from '../../utils/format';

interface SyncDevicesSectionProps {
  onNotify: (message: string, tone: 'success' | 'error') => void;
}

const DEFAULT_ENV_RELAY_URL =
  typeof import.meta !== 'undefined' &&
  typeof import.meta.env?.VITE_SYNC_SERVER_URL === 'string'
    ? import.meta.env.VITE_SYNC_SERVER_URL.trim()
    : '';

function getStatusMeta(status: SyncStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'synced':
      return {
        label: 'Synced',
        className:
          'border-[var(--site-terracotta-strong)]/45 bg-[var(--site-elevated)] text-[var(--site-ink)]',
      };
    case 'synchronizing':
      return {
        label: 'Synchronizing',
        className:
          'border-[var(--site-terracotta)]/55 bg-[var(--site-terracotta)]/15 text-[var(--site-ink)]',
      };
    case 'waiting_for_device':
      return {
        label: 'Waiting for another device',
        className:
          'border-[var(--site-border-strong)] bg-[var(--site-elevated)] text-[var(--site-ink)]',
      };
    case 'paired':
      return {
        label: 'Paired',
        className:
          'border-[var(--site-terracotta-strong)]/40 bg-[var(--site-elevated)] text-[var(--site-ink)]',
      };
    case 'offline_pending':
      return {
        label: 'Offline — changes pending',
        className:
          'border-[var(--site-orange)]/45 bg-[var(--site-orange)]/10 text-[var(--site-ink)]',
      };
    case 're_pair_required':
      return {
        label: 'Re-pair required',
        className:
          'border-[var(--site-orange)]/70 bg-[var(--site-orange)]/15 text-[var(--site-ink)]',
      };
    case 'error':
      return {
        label: 'Sync error',
        className:
          'border-[var(--site-orange)]/60 bg-[var(--site-orange)]/15 text-[var(--site-ink)]',
      };
    case 'not_connected':
      return {
        label: 'Not connected',
        className:
          'border-[var(--site-border-strong)] bg-[var(--site-bg)] text-[var(--site-charcoal)]',
      };
    case 'disabled':
    default:
      return {
        label: 'Disabled',
        className:
          'border-[var(--site-border)] bg-[var(--site-bg)] text-[var(--site-muted)]',
      };
  }
}

function formatCountdown(expiresAt: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const SyncDevicesSection: React.FC<SyncDevicesSectionProps> = ({
  onNotify,
}) => {
  const { books, importFiles } = useLibrary();
  const {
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
  } = useSync();

  const [relayUrl, setRelayUrl] = useState(
    () => statusSnapshot.serverUrl || DEFAULT_ENV_RELAY_URL
  );
  const [localNameDraft, setLocalNameDraft] = useState(
    () => statusSnapshot.deviceName
  );
  const [joinCode, setJoinCode] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [optimisticEnabled, setOptimisticEnabled] = useState<boolean | null>(
    null
  );
  const [sectionError, setSectionError] = useState<string | null>(null);

  // Pairing transient state (UI holds non-secret display info only)
  const [initPairing, setInitPairing] =
    useState<PendingInitiatorPairing | null>(null);
  const [joinPairing, setJoinPairing] =
    useState<PendingJoinerPairing | null>(null);
  const [sasConfirmed, setSasConfirmed] = useState(false);
  const [joinSasConfirmed, setJoinSasConfirmed] = useState(false);
  const [clockTick, setClockTick] = useState(() => Date.now());

  // Device management confirmations
  const [editingOwnName, setEditingOwnName] = useState(false);
  const [ownNameInput, setOwnNameInput] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  // Conflict review editing
  const [mergingConflictId, setMergingConflictId] = useState<string | null>(
    null
  );
  const [mergeDraft, setMergeDraft] = useState('');

  // Missing-book import feedback
  const [attachNotice, setAttachNotice] = useState<{
    message: string;
    tone: 'success' | 'error';
  } | null>(null);
  const [attachTargetSha, setAttachTargetSha] = useState<string | null>(null);
  const attachFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (statusSnapshot.serverUrl && !relayUrl) {
      setRelayUrl(statusSnapshot.serverUrl);
    }
  }, [statusSnapshot.serverUrl, relayUrl]);

  useEffect(() => {
    if (!editingOwnName && statusSnapshot.deviceName) {
      setLocalNameDraft(statusSnapshot.deviceName);
    }
  }, [statusSnapshot.deviceName, editingOwnName]);

  // Clear stale local sync errors automatically if a background reconnect succeeds.
  useEffect(() => {
    if (statusSnapshot.status === 'synced' && !statusSnapshot.lastError && !busyAction) {
      setSectionError(null);
    }
  }, [statusSnapshot.status, statusSnapshot.lastError, busyAction]);

  // Refresh relative-time labels every 60s while Sync & Devices is mounted
  // (and every 1s while an active pairing countdown is displayed).
  useEffect(() => {
    const intervalMs = initPairing || joinPairing ? 1000 : 60_000;
    const id = window.setInterval(() => setClockTick(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [initPairing, joinPairing]);

  // Refresh known-peer presence timestamps (throttled in SyncEngine) when paired & online.
  useEffect(() => {
    if (!statusSnapshot.paired || !statusSnapshot.enabled || !navigator.onLine) {
      return;
    }
    void refreshDevicePresence();
  }, [statusSnapshot.paired, statusSnapshot.enabled, refreshDevicePresence]);

  // Gentle auto-poll during active pairing (stops cleanly once SAS is ready/claimed/approved/expired,
  // and immediately surfaces fatal/tampering errors or repeated transient errors — F6).
  const [initPollHalted, setInitPollHalted] = useState(false);
  const [joinPollHalted, setJoinPollHalted] = useState(false);
  const initPollFailCountRef = useRef(0);
  const joinPollFailCountRef = useRef(0);

  useEffect(() => {
    if (!initPairing) {
      setInitPollHalted(false);
      initPollFailCountRef.current = 0;
    }
  }, [initPairing]);

  useEffect(() => {
    if (!joinPairing) {
      setJoinPollHalted(false);
      joinPollFailCountRef.current = 0;
    }
  }, [joinPairing]);

  useEffect(() => {
    if (
      !initPairing ||
      initPollHalted ||
      (initPairing.status === 'claimed' && initPairing.sasCode)
    ) {
      return;
    }
    const id = window.setInterval(() => {
      void pollInitiatorPairingStatus()
        .then((next) => {
          initPollFailCountRef.current = 0;
          setInitPairing(next);
          if (next.status === 'expired') {
            setSasConfirmed(false);
            setInitPollHalted(true);
            setSectionError('Pairing code expired. Generate a new code.');
          }
        })
        .catch((err) => {
          const isTransient = err instanceof RelayHttpError && err.isRetryable;
          const msg =
            err instanceof Error
              ? err.message
              : 'Unable to check pairing status.';
          if (!isTransient) {
            setInitPollHalted(true);
            setSasConfirmed(false);
            setSectionError(msg);
          } else {
            initPollFailCountRef.current += 1;
            if (initPollFailCountRef.current >= 2) {
              setSectionError(`Connection issue while checking pairing status: ${msg}`);
            }
          }
        });
    }, 1500);
    return () => window.clearInterval(id);
  }, [initPairing, initPollHalted, pollInitiatorPairingStatus]);

  useEffect(() => {
    if (!joinPairing || joinPollHalted || joinPairing.sasCode) return;
    const id = window.setInterval(() => {
      void pollJoinerPairingResult()
        .then((res) => {
          joinPollFailCountRef.current = 0;
          if (res === 'sas_ready') {
            const updated = getPendingJoinerPairing();
            if (updated) setJoinPairing(updated);
          } else if (res === 'approved') {
            setJoinPairing(null);
            setJoinSasConfirmed(false);
            setJoinCode('');
            onNotify('Device paired and initial sync completed.', 'success');
          }
        })
        .catch((err) => {
          const isTransient = err instanceof RelayHttpError && err.isRetryable;
          const msg =
            err instanceof Error ? err.message : 'Unable to complete pairing.';
          if (!isTransient) {
            setJoinPollHalted(true);
            setJoinSasConfirmed(false);
            setSectionError(msg);
          } else {
            joinPollFailCountRef.current += 1;
            if (joinPollFailCountRef.current >= 2) {
              setSectionError(`Connection issue while checking pairing result: ${msg}`);
            }
          }
        });
    }, 1500);
    return () => window.clearInterval(id);
  }, [
    joinPairing,
    joinPollHalted,
    pollJoinerPairingResult,
    getPendingJoinerPairing,
    onNotify,
  ]);

  const unresolvedConflicts = useMemo(
    () => conflicts.filter((c) => !c.resolved),
    [conflicts]
  );

  const bookTitleBySha = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of books) {
      if (b.contentSha256) map.set(b.contentSha256.toLowerCase(), b.title);
    }
    for (const pb of pendingBooks) {
      const key = pb.sha256.toLowerCase();
      if (!map.has(key)) map.set(key, pb.title);
    }
    return map;
  }, [books, pendingBooks]);

  const statusMeta = getStatusMeta(statusSnapshot.status);
  const effectiveEnabled = optimisticEnabled ?? statusSnapshot.enabled;
  const isOffline =
    typeof navigator !== 'undefined' ? !navigator.onLine : false;

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setOptimisticEnabled(nextEnabled);
    setBusyAction('toggle');
    setSectionError(null);
    try {
      await setSyncEnabled(nextEnabled);
      onNotify(
        nextEnabled
          ? 'Sync enabled on this device.'
          : 'Sync paused. Local reading continues normally.',
        'success'
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to update sync setting.';
      setSectionError(msg);
      onNotify(msg, 'error');
    } finally {
      setOptimisticEnabled(null);
      setBusyAction(null);
    }
  };

  const handleSyncNow = async () => {
    setBusyAction('sync');
    setSectionError(null);
    try {
      const res = await syncNow();
      await refreshSyncState();
      onNotify(
        `Sync complete (${res.pushed} sent, ${res.applied} received${
          res.conflictsCreated > 0
            ? `, ${res.conflictsCreated} conflict(s) to review`
            : ''
        }).`,
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed.';
      setSectionError(msg);
      onNotify(msg, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartPairInit = async () => {
    setBusyAction('pair-init');
    setSectionError(null);
    setSasConfirmed(false);
    try {
      const session = await startPairingAsInitiator({
        serverUrl: relayUrl,
        deviceName: localNameDraft.trim() || undefined,
      });
      setInitPollHalted(false);
      initPollFailCountRef.current = 0;
      setInitPairing(session);
      setJoinPairing(null);
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to start device pairing.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckInitStatus = async () => {
    if (!initPairing) return;
    setBusyAction('pair-poll');
    setSectionError(null);
    try {
      const next = await pollInitiatorPairingStatus();
      setInitPairing(next);
      if (next.status === 'expired') {
        setInitPairing(null);
        setSasConfirmed(false);
        setSectionError('Pairing code expired. Generate a new code.');
      }
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to check pairing status.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprovePairing = async () => {
    if (!sasConfirmed) return;
    setBusyAction('pair-approve');
    setSectionError(null);
    try {
      await approvePairing({ sasConfirmed: true });
      setInitPairing(null);
      setSasConfirmed(false);
      await refreshSyncState();
      onNotify('Device approved and initial metadata synced.', 'success');
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to approve paired device.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelPairing = async () => {
    setBusyAction('pair-cancel');
    setSectionError(null);
    try {
      await cancelPairing();
      setInitPairing(null);
      setJoinPairing(null);
      setSasConfirmed(false);
      setJoinSasConfirmed(false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClaimJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('pair-claim');
    setSectionError(null);
    setJoinSasConfirmed(false);
    try {
      const session = await claimPairingAsJoiner({
        serverUrl: relayUrl,
        code: joinCode,
        deviceName: localNameDraft.trim() || undefined,
      });
      setJoinPollHalted(false);
      joinPollFailCountRef.current = 0;
      setJoinPairing(session);
      setInitPairing(null);
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to claim pairing code.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckJoinResult = async () => {
    if (!joinPairing) return;
    setBusyAction('join-poll');
    setSectionError(null);
    try {
      const res = await pollJoinerPairingResult({
        sasConfirmed: joinPairing.sasCode ? joinSasConfirmed : false,
      });
      if (res === 'sas_ready') {
        const updated = getPendingJoinerPairing();
        if (updated) setJoinPairing(updated);
      } else if (res === 'approved') {
        setJoinPairing(null);
        setJoinSasConfirmed(false);
        setJoinCode('');
        await refreshSyncState();
        onNotify('Device paired and synced successfully.', 'success');
      }
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to complete pairing.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveOwnName = async () => {
    const trimmed = ownNameInput.trim();
    if (!trimmed) return;
    setBusyAction('rename');
    try {
      await setDeviceName(trimmed);
      setLocalNameDraft(trimmed);
      setEditingOwnName(false);
      onNotify('Device name updated.', 'success');
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to update device name.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmRevoke = async (targetId: string) => {
    setBusyAction(`revoke-${targetId}`);
    setSectionError(null);
    try {
      const res = await revokeDevice(targetId);
      setConfirmRevokeId(null);
      await refreshSyncState();
      onNotify(
        `Device revoked and encryption key rotated to epoch ${res.newKeyEpoch}.`,
        'success'
      );
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to revoke device.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmUnlink = async () => {
    setBusyAction('unlink');
    setSectionError(null);
    try {
      await unlinkLocalDevice();
      setInitPairing(null);
      setJoinPairing(null);
      setConfirmUnlink(false);
      await refreshSyncState();
      onNotify(
        'This device was unlinked from sync. All local books and notes remain intact.',
        'success'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleResolveConflict = async (
    conflict: SyncConflictRecord,
    choice: 'keep_local' | 'use_remote' | 'merged',
    mergedText?: string
  ) => {
    setBusyAction(`conflict-${conflict.conflictId}`);
    setSectionError(null);
    try {
      await resolveConflict(conflict.conflictId, choice, mergedText);
      setMergingConflictId(null);
      setMergeDraft('');
      await refreshSyncState();
      onNotify(
        statusSnapshot.paired
          ? 'Conflict resolved and queued for synchronization.'
          : 'Conflict resolved locally.',
        'success'
      );
    } catch (err) {
      setSectionError(
        err instanceof Error ? err.message : 'Unable to resolve conflict.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTriggerAttachImport = (sha256: string) => {
    setAttachTargetSha(sha256.toLowerCase());
    setAttachNotice(null);
    attachFileInputRef.current?.click();
  };

  const handleAttachFileSelected = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const targetPending = pendingBooks.find(
      (pb) => pb.sha256.toLowerCase() === attachTargetSha
    );
    setBusyAction('attach-book');
    setAttachNotice(null);
    try {
      const res = await importFiles([file]);
      await refreshSyncState();
      if (res.errors.length > 0) {
        setAttachNotice({ message: res.errors[0], tone: 'error' });
      } else if (res.attachedBooks.length > 0) {
        const titles = res.attachedBooks.map((b) => b.title).join(', ');
        setAttachNotice({
          message: `Matched original file and attached synced reading state for "${titles}".`,
          tone: 'success',
        });
        onNotify(`Synced reading state attached to "${titles}".`, 'success');
      } else if (res.duplicates.length > 0) {
        setAttachNotice({
          message:
            'This file is already in My Library, so it did not match the missing synced book.',
          tone: 'error',
        });
      } else if (targetPending) {
        setAttachNotice({
          message: `Imported file did not match the SHA-256 fingerprint for "${targetPending.title}". The missing book metadata remains waiting until the exact original file is imported.`,
          tone: 'error',
        });
      }
    } catch (err) {
      setAttachNotice({
        message:
          err instanceof Error
            ? err.message
            : 'Unable to import matching book file.',
        tone: 'error',
      });
    } finally {
      setBusyAction(null);
      setAttachTargetSha(null);
    }
  };

  return (
    <section
      aria-labelledby="sync-devices-heading"
      data-testid="sync-devices-section"
      className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-6 min-w-0"
    >
      {/* Header + Status + Enable Toggle + Sync Now */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 min-w-0">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="sync-devices-heading"
              className="font-editorial text-xl font-semibold inline-flex items-center gap-2"
            >
              <Link2 className="h-5 w-5 shrink-0 text-[var(--site-terracotta-strong)]" />
              Sync & Devices
            </h2>
            <span
              data-testid="sync-status-badge"
              data-sync-status={statusSnapshot.status}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${statusMeta.className}`}
            >
              {statusSnapshot.status === 'synchronizing' && (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              )}
              {statusSnapshot.status === 'offline_pending' && (
                <CloudOff className="h-3 w-3" aria-hidden="true" />
              )}
              {statusMeta.label}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--site-charcoal)]">
            Synchronize encrypted reading progress, bookmarks, highlights,
            notes, highlight styles, and reading preferences across your paired
            devices. Your EPUB and TXT files stay exclusively on each device.
          </p>
          <p className="text-[11px] text-[var(--site-muted)]">
            Library view mode and accessibility toggles always stay
            device-local. Encryption keys never leave your devices unencrypted.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <label className="inline-flex items-center gap-2 rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] px-3 py-2 min-h-[44px] text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              data-testid="sync-enable-toggle"
              checked={effectiveEnabled}
              disabled={busyAction === 'toggle'}
              onChange={(e) => void handleToggleEnabled(e.target.checked)}
              className="h-4 w-4 accent-[#C4867B]"
            />
            <span>{effectiveEnabled ? 'Sync enabled' : 'Enable sync'}</span>
          </label>

          <button
            type="button"
            data-testid="sync-now-btn"
            onClick={() => void handleSyncNow()}
            disabled={
              !statusSnapshot.enabled ||
              !statusSnapshot.paired ||
              statusSnapshot.status === 'synchronizing' ||
              busyAction === 'sync'
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2 min-h-[44px] text-xs font-medium hover:opacity-90 disabled:opacity-45"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                statusSnapshot.status === 'synchronizing' || busyAction === 'sync'
                  ? 'animate-spin'
                  : ''
              }`}
              aria-hidden="true"
            />
            <span>Sync Now</span>
          </button>
        </div>
      </div>

      {/* Status Metrics Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3">
          <p className="text-[var(--site-muted)]">Last successful sync</p>
          <p
            data-testid="sync-last-synced"
            className="mt-1 text-sm font-semibold tabular-nums"
          >
            {statusSnapshot.lastSyncedAt
              ? formatRelativeTime(statusSnapshot.lastSyncedAt, clockTick)
              : 'Never'}
          </p>
        </div>
        <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3">
          <p className="text-[var(--site-muted)]">Pending changes</p>
          <p
            data-testid="sync-pending-count"
            className="mt-1 text-sm font-semibold tabular-nums"
          >
            {statusSnapshot.pendingOutboxCount}
          </p>
        </div>
        <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3">
          <p className="text-[var(--site-muted)]">Note conflicts</p>
          <p
            data-testid="sync-conflict-count"
            className="mt-1 text-sm font-semibold tabular-nums"
          >
            {unresolvedConflicts.length}
          </p>
        </div>
        <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3">
          <p className="text-[var(--site-muted)]">Missing local files</p>
          <p
            data-testid="sync-missing-books-count"
            className="mt-1 text-sm font-semibold tabular-nums"
          >
            {pendingBooks.length}
          </p>
        </div>
      </div>

      {/* Offline Banner */}
      {(isOffline || statusSnapshot.status === 'offline_pending') && (
        <div
          role="status"
          data-testid="sync-offline-banner"
          className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-elevated)] p-3.5 text-xs text-[var(--site-ink)] flex items-start gap-2.5"
        >
          <CloudOff
            className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-orange)]"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">You are currently offline</p>
            <p className="mt-0.5">
              Your reading progress, highlights, notes, and settings stay saved
              locally and queue safely until your connection returns.
              {statusSnapshot.pendingOutboxCount > 0
                ? ` ${statusSnapshot.pendingOutboxCount} pending update(s) queued.`
                : ''}
            </p>
          </div>
        </div>
      )}

      {/* Re-pair Required Recovery Banner (M10) */}
      {(statusSnapshot.repairRequired || statusSnapshot.status === 're_pair_required') && (
        <div
          role="alert"
          data-testid="sync-repair-banner"
          className="rounded-xl border border-[var(--site-orange)]/65 bg-[var(--site-orange)]/15 p-4 text-xs text-[var(--site-ink)] space-y-2.5"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-orange)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold">Re-pair required to resume sync</p>
              <p className="text-[var(--site-charcoal)] leading-relaxed">
                This device missed an encryption-key update while offline beyond
                the relay retention window. Sync is paused so old-epoch updates
                are not retried. Your local books, notes, highlights, bookmarks,
                and reading progress remain completely safe on this device.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 pl-6">
            <button
              type="button"
              data-testid="sync-check-recovery-btn"
              onClick={() => void handleSyncNow()}
              disabled={busyAction === 'sync'}
              className="rounded-lg border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-1.5 min-h-[38px] text-xs font-medium text-[var(--site-ink)] hover:bg-[var(--site-hover)]"
            >
              Check for Recovery
            </button>
            <button
              type="button"
              data-testid="sync-repair-unlink-btn"
              onClick={() => setConfirmUnlink(true)}
              className="rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)] px-3 py-1.5 min-h-[38px] text-xs font-medium hover:opacity-90"
            >
              Unlink &amp; Re-pair
            </button>
          </div>
        </div>
      )}

      {/* Error / Retry Banner */}
      {!statusSnapshot.repairRequired &&
        statusSnapshot.status !== 're_pair_required' &&
        (sectionError || statusSnapshot.lastError) && (
        <div
          role="alert"
          data-testid="sync-error-banner"
          className="rounded-xl border border-[var(--site-orange)]/50 bg-[var(--site-orange)]/10 p-3.5 text-xs text-[var(--site-ink)] flex flex-wrap items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle
              className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-orange)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">Synchronization needs attention</p>
              <p className="mt-0.5 break-words [overflow-wrap:anywhere] text-[var(--site-charcoal)]">
                {sectionError || statusSnapshot.lastError}
              </p>
            </div>
          </div>
          {statusSnapshot.enabled && statusSnapshot.paired && (
            <button
              type="button"
              data-testid="sync-retry-btn"
              onClick={() => void handleSyncNow()}
              disabled={busyAction === 'sync'}
              className="rounded-lg border border-[var(--site-orange)]/50 bg-[var(--site-surface)] px-3 py-1.5 min-h-[38px] text-xs font-medium text-[var(--site-ink)] hover:bg-[var(--site-hover)] shrink-0"
            >
              Retry Sync
            </button>
          )}
        </div>
      )}

      {/* Pairing Controls (Relay URL + Pair New Device + Join With Code) */}
      <div className="space-y-4 pt-2 border-t border-[var(--site-border)]">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <label className="block space-y-1 text-xs min-w-0">
            <span className="font-medium text-[var(--site-charcoal)]">
              Sync Relay URL
            </span>
            <input
              type="url"
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
              placeholder="https://your-relay.workers.dev"
              data-testid="sync-relay-url-input"
              className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
            />
          </label>
          <label className="block space-y-1 text-xs min-w-0">
            <span className="font-medium text-[var(--site-charcoal)]">
              This Device Label
            </span>
            <input
              type="text"
              maxLength={64}
              value={localNameDraft}
              onChange={(e) => setLocalNameDraft(e.target.value)}
              placeholder="e.g., Reading Laptop"
              data-testid="sync-device-name-input"
              className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Card 1: Initiate pairing (Device A) */}
          <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-4 flex flex-col justify-between gap-3 min-w-0">
            <div className="space-y-2">
              <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
                <KeyRound
                  className="h-4 w-4 text-[var(--site-terracotta-strong)]"
                  aria-hidden="true"
                />
                Pair New Device
              </h3>
              <p className="text-xs leading-relaxed text-[var(--site-muted)]">
                Generate a temporary one-time code to add another phone, tablet,
                or computer to this encrypted sync group.
              </p>

              {initPairing && (
                <div
                  data-testid="pair-initiator-panel"
                  className="mt-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] p-3.5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--site-muted)]">
                      Pairing Code
                    </span>
                    <span className="text-[11px] tabular-nums text-[var(--site-muted)]">
                      Expires in {formatCountdown(initPairing.expiresAt, clockTick)}
                    </span>
                  </div>
                  <p
                    data-testid="pair-generated-code"
                    className="font-mono text-2xl font-semibold tracking-[0.18em] text-center select-all py-1"
                  >
                    {initPairing.code}
                  </p>

                  {(initPairing.status === 'waiting' ||
                    (initPairing.status === 'claimed' && !initPairing.sasCode)) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--site-charcoal)]">
                      <span className="inline-flex items-center gap-1.5">
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                        {initPairing.status === 'waiting'
                          ? 'Waiting for device to enter code…'
                          : 'Completing cryptographic verification…'}
                      </span>
                      <button
                        type="button"
                        data-testid="pair-check-status-btn"
                        onClick={() => void handleCheckInitStatus()}
                        disabled={busyAction === 'pair-poll'}
                        className="rounded-lg border border-[var(--site-border-strong)] px-2.5 py-1.5 min-h-[36px] text-xs font-medium hover:bg-[var(--site-hover)]"
                      >
                        Check now
                      </button>
                    </div>
                  )}

                  {initPairing.status === 'claimed' && initPairing.sasCode && (
                    <div
                      data-testid="pair-sas-initiator"
                      className="rounded-xl border border-[var(--site-terracotta)]/50 bg-[var(--site-elevated)] p-3 space-y-2.5"
                    >
                      <p className="text-xs font-semibold">
                        Verify 6-digit security code (SAS)
                      </p>
                      <p className="text-[11px] text-[var(--site-charcoal)]">
                        Confirm that this exact 6-digit code appears on the new
                        device before approving.
                      </p>
                      <p
                        data-testid="pair-sas-code-a"
                        className="font-mono text-xl font-semibold tracking-[0.28em] text-center py-1"
                      >
                        {initPairing.sasCode}
                      </p>
                      <label className="flex items-start gap-2 text-xs cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid="pair-sas-confirm-checkbox"
                          checked={sasConfirmed}
                          onChange={(e) => setSasConfirmed(e.target.checked)}
                          className="h-4 w-4 mt-0.5 accent-[#C4867B] shrink-0"
                        />
                        <span>
                          I verified that both devices display the exact same
                          6-digit code.
                        </span>
                      </label>
                      <button
                        type="button"
                        data-testid="pair-approve-btn"
                        disabled={!sasConfirmed || busyAction === 'pair-approve'}
                        onClick={() => void handleApprovePairing()}
                        className="w-full justify-center inline-flex items-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:opacity-90 disabled:opacity-45"
                      >
                        <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {busyAction === 'pair-approve'
                            ? 'Approving…'
                            : 'Approve Device'}
                        </span>
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    data-testid="pair-cancel-btn"
                    onClick={() => void handleCancelPairing()}
                    className="w-full rounded-lg border border-[var(--site-border)] px-3 py-2 min-h-[40px] text-xs font-medium hover:bg-[var(--site-hover)]"
                  >
                    Cancel Pairing
                  </button>
                </div>
              )}
            </div>

            {!initPairing && (
              <button
                type="button"
                data-testid="pair-generate-btn"
                onClick={() => void handleStartPairInit()}
                disabled={!relayUrl.trim() || busyAction === 'pair-init'}
                className="w-full sm:w-auto self-start justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:bg-[var(--site-hover)] disabled:opacity-50"
              >
                <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {busyAction === 'pair-init'
                    ? 'Generating Code…'
                    : 'Generate Pairing Code'}
                </span>
              </button>
            )}
          </div>

          {/* Card 2: Enter pairing code (Device B) */}
          <form
            onSubmit={handleClaimJoin}
            className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-4 flex flex-col justify-between gap-3 min-w-0"
          >
            <div className="space-y-2">
              <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
                <Smartphone
                  className="h-4 w-4 text-[var(--site-terracotta-strong)]"
                  aria-hidden="true"
                />
                Enter Pairing Code
              </h3>
              <p className="text-xs leading-relaxed text-[var(--site-muted)]">
                Enter the 12-character code displayed on your already-paired
                device to join its encrypted sync group.
              </p>

              {!joinPairing ? (
                <div className="space-y-1.5 pt-1">
                  {statusSnapshot.paired && (
                    <p
                      data-testid="pair-already-paired-note"
                      className="text-[11px] text-[var(--site-charcoal)]"
                    >
                      This device is already paired. Unlink it below before
                      joining a different sync group.
                    </p>
                  )}
                  <label className="block space-y-1 text-xs">
                    <span className="font-medium text-[var(--site-charcoal)]">
                      Pairing Code
                    </span>
                    <input
                      type="text"
                      value={joinCode}
                      onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                      placeholder="K7M2-9P4R-3X8W"
                      maxLength={32}
                      disabled={statusSnapshot.paired}
                      data-testid="pair-join-code-input"
                      className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 font-mono text-base sm:text-sm uppercase tracking-[0.14em] disabled:opacity-50"
                    />
                  </label>
                </div>
              ) : (
                <div
                  data-testid="pair-joiner-sas-panel"
                  className="mt-2 rounded-xl border border-[var(--site-terracotta)]/50 bg-[var(--site-surface)] p-3.5 space-y-2.5"
                >
                  {joinPairing.sasCode ? (
                    <>
                      <p className="text-xs font-semibold">
                        Confirm this 6-digit code on your other device
                      </p>
                      <p
                        data-testid="pair-sas-code-b"
                        className="font-mono text-xl font-semibold tracking-[0.28em] text-center py-1"
                      >
                        {joinPairing.sasCode}
                      </p>
                      <label className="flex items-start gap-2 text-xs cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid="pair-join-sas-confirm-checkbox"
                          checked={joinSasConfirmed}
                          onChange={(e) => setJoinSasConfirmed(e.target.checked)}
                          className="h-4 w-4 mt-0.5 accent-[#C4867B] shrink-0"
                        />
                        <span>
                          I verified that both devices display the exact same
                          6-digit code.
                        </span>
                      </label>
                      <button
                        type="button"
                        data-testid="pair-join-check-btn"
                        disabled={!joinSasConfirmed || busyAction === 'join-poll'}
                        onClick={() => void handleCheckJoinResult()}
                        className="w-full justify-center inline-flex items-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:opacity-90 disabled:opacity-45"
                      >
                        <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {busyAction === 'join-poll'
                            ? 'Completing…'
                            : 'Confirm & Join'}
                        </span>
                      </button>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--site-charcoal)]">
                      <span className="inline-flex items-center gap-1.5">
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                        Exchanging secure commitments…
                      </span>
                      <button
                        type="button"
                        data-testid="pair-join-check-btn"
                        onClick={() => void handleCheckJoinResult()}
                        disabled={busyAction === 'join-poll'}
                        className="rounded-lg border border-[var(--site-border-strong)] px-2.5 py-1.5 min-h-[36px] text-xs font-medium hover:bg-[var(--site-hover)]"
                      >
                        Check status
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCancelPairing()}
                    className="w-full rounded-lg border border-[var(--site-border)] px-3 py-2 min-h-[40px] text-xs font-medium hover:bg-[var(--site-hover)]"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>

            {!joinPairing && (
              <button
                type="submit"
                data-testid="pair-claim-btn"
                disabled={
                  statusSnapshot.paired ||
                  !relayUrl.trim() ||
                  joinCode.replace(/[\s-]+/g, '').length < 12 ||
                  busyAction === 'pair-claim'
                }
                className="w-full sm:w-auto self-start justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-terracotta)]/50 bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:bg-[var(--site-hover)] disabled:opacity-50"
              >
                <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {busyAction === 'pair-claim'
                    ? 'Connecting…'
                    : 'Pair This Device'}
                </span>
              </button>
            )}
          </form>
        </div>
      </div>

      {/* Connected Devices */}
      <div className="space-y-3 pt-2 border-t border-[var(--site-border)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-editorial text-lg font-semibold">
              Connected Devices
            </h3>
            <p className="text-[11px] text-[var(--site-muted)]">
              Revoking a device blocks future sync updates immediately and
              rotates your group key (epoch {statusSnapshot.keyEpoch}). Data
              already downloaded by that device cannot be remotely erased.
            </p>
          </div>
          {statusSnapshot.paired && (
            <div>
              {!confirmUnlink ? (
                <button
                  type="button"
                  data-testid="sync-unlink-btn"
                  onClick={() => setConfirmUnlink(true)}
                  className="rounded-lg px-3 py-1.5 min-h-[38px] text-xs font-medium text-[var(--site-orange)] hover:bg-[var(--site-orange)]/10"
                >
                  Unlink This Device
                </button>
              ) : (
                <div
                  role="alertdialog"
                  aria-label="Confirm unlink device"
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--site-orange)]/40 bg-[var(--site-orange)]/10 px-3 py-2 text-xs"
                >
                  <span>Unlink from sync? Local books stay intact.</span>
                  <button
                    type="button"
                    data-testid="sync-confirm-unlink-btn"
                    onClick={() => void handleConfirmUnlink()}
                    disabled={busyAction === 'unlink'}
                    className="rounded-lg bg-[var(--site-orange)] px-3 py-1.5 min-h-[34px] font-medium text-white"
                  >
                    Unlink
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmUnlink(false)}
                    className="px-2 py-1.5 min-h-[34px] font-medium"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {devices.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-bg)] p-4 text-xs text-[var(--site-muted)]">
            No devices are paired yet. Generate a pairing code or enter a code
            from another device above.
          </div>
        ) : (
          <div className="space-y-2.5" data-testid="sync-devices-list">
            {devices.map((device) => {
              const isRevoked = Boolean(device.revokedAt);
              const isConfirmingRevoke = confirmRevokeId === device.deviceId;
              return (
                <div
                  key={device.deviceId}
                  data-testid={`sync-device-row-${device.deviceId}`}
                  className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3.5 space-y-2.5 min-w-0"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <Laptop
                        className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-terracotta-strong)]"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold break-words [overflow-wrap:anywhere]">
                            {device.name}
                          </span>
                          {device.isCurrentDevice && (
                            <span className="rounded-full bg-[var(--site-elevated)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--site-charcoal)]">
                              This device
                            </span>
                          )}
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                              isRevoked
                                ? 'border-[var(--site-orange)]/45 bg-[var(--site-orange)]/12 text-[var(--site-ink)]'
                                : 'border-[var(--site-terracotta-strong)]/35 bg-[var(--site-elevated)] text-[var(--site-ink)]'
                            }`}
                          >
                            {isRevoked ? 'Revoked' : 'Active'}
                          </span>
                        </div>
                        <p
                          className="mt-0.5 text-[11px] text-[var(--site-muted)]"
                          title={
                            device.lastSeenAt
                              ? `${new Date(device.lastSeenAt).toLocaleString()} (updated on sync; ~10 min server interval)`
                              : 'Updated after sync (~10 min server interval)'
                          }
                        >
                          Last seen:{' '}
                          {device.lastSeenAt
                            ? formatRelativeTime(device.lastSeenAt, clockTick)
                            : device.isCurrentDevice
                              ? 'Active now'
                              : 'Not seen yet'}
                          {isRevoked && device.revokedAt
                            ? ` · Revoked ${formatRelativeTime(device.revokedAt, clockTick)}`
                            : ''}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-2 shrink-0">
                      {device.isCurrentDevice && !editingOwnName && (
                        <button
                          type="button"
                          onClick={() => {
                            setOwnNameInput(device.name);
                            setEditingOwnName(true);
                          }}
                          className="rounded-lg border border-[var(--site-border)] px-3 py-1.5 min-h-[38px] text-xs font-medium hover:bg-[var(--site-hover)]"
                        >
                          Rename
                        </button>
                      )}
                      {!device.isCurrentDevice && !isRevoked && (
                        <button
                          type="button"
                          data-testid={`revoke-device-btn-${device.deviceId}`}
                          onClick={() => setConfirmRevokeId(device.deviceId)}
                          className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 min-h-[38px] text-xs font-medium text-[var(--site-orange)] hover:bg-[var(--site-orange)]/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Revoke</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {device.isCurrentDevice && editingOwnName && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--site-border)]">
                      <input
                        type="text"
                        maxLength={64}
                        value={ownNameInput}
                        onChange={(e) => setOwnNameInput(e.target.value)}
                        aria-label="Rename this device"
                        className="min-w-[160px] flex-1 min-h-[40px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-1.5 text-sm"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveOwnName()}
                        disabled={busyAction === 'rename'}
                        className="rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-3 py-2 min-h-[40px] text-xs font-medium"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingOwnName(false)}
                        className="rounded-xl border border-[var(--site-border)] px-3 py-2 min-h-[40px] text-xs font-medium"
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  {isConfirmingRevoke && (
                    <div
                      role="alertdialog"
                      aria-label={`Confirm revoking ${device.name}`}
                      data-testid={`revoke-confirm-dialog-${device.deviceId}`}
                      className="rounded-xl border border-[var(--site-orange)]/45 bg-[var(--site-orange)]/10 p-3 text-xs space-y-2.5"
                    >
                      <p className="font-semibold text-[var(--site-ink)]">
                        Revoke “{device.name}”?
                      </p>
                      <p className="text-[var(--site-charcoal)] leading-relaxed">
                        This device will immediately lose access to future sync
                        updates and the group encryption key will rotate. Data
                        already downloaded by that device cannot be remotely
                        erased.
                      </p>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(null)}
                          className="rounded-lg border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-1.5 min-h-[38px] font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          data-testid={`confirm-revoke-btn-${device.deviceId}`}
                          disabled={busyAction === `revoke-${device.deviceId}`}
                          onClick={() => void handleConfirmRevoke(device.deviceId)}
                          className="rounded-lg bg-[var(--site-orange)] px-3.5 py-1.5 min-h-[38px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {busyAction === `revoke-${device.deviceId}`
                            ? 'Revoking…'
                            : 'Confirm Revoke'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Conflict Review */}
      <div
        className="space-y-3 pt-2 border-t border-[var(--site-border)]"
        data-testid="sync-conflicts-section"
      >
        <div>
          <h3 className="font-editorial text-lg font-semibold inline-flex items-center gap-2">
            <GitMerge
              className="h-4 w-4 text-[var(--site-terracotta-strong)]"
              aria-hidden="true"
            />
            Conflict Review
          </h3>
          <p className="text-[11px] text-[var(--site-muted)]">
            Concurrent note edits are preserved verbatim until you pick a
            version or merge them manually.
          </p>
        </div>

        {unresolvedConflicts.length === 0 ? (
          <p className="text-xs text-[var(--site-muted)]">
            No unresolved note conflicts.
          </p>
        ) : (
          <div className="space-y-3" data-testid="sync-conflicts-list">
            {unresolvedConflicts.map((conflict) => {
              const title =
                bookTitleBySha.get(conflict.bookSha256.toLowerCase()) ??
                'Synced Book';
              const isMerging = mergingConflictId === conflict.conflictId;
              return (
                <article
                  key={conflict.conflictId}
                  data-testid={`sync-conflict-card-${conflict.conflictId}`}
                  className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-4 space-y-3 min-w-0"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold break-words [overflow-wrap:anywhere]">
                        {title} ·{' '}
                        {conflict.entityType === 'book_notes'
                          ? 'Book Notes'
                          : 'Highlight Note'}
                      </p>
                      <p className="text-[11px] text-[var(--site-muted)]">
                        Detected {formatRelativeTime(conflict.detectedAt)}
                        {conflict.remoteDeviceName
                          ? ` · From ${conflict.remoteDeviceName}`
                          : ''}
                      </p>
                    </div>
                    <span className="rounded-full border border-[var(--site-orange)]/45 bg-[var(--site-orange)]/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--site-ink)]">
                      Unresolved
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="rounded-lg border border-[var(--site-border)] bg-[var(--site-surface)] p-3 space-y-1 min-w-0">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--site-muted)]">
                        This device
                      </p>
                      <p className="text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        {conflict.localText || '(Empty)'}
                      </p>
                    </div>
                    <div className="rounded-lg border border-[var(--site-border)] bg-[var(--site-surface)] p-3 space-y-1 min-w-0">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--site-muted)]">
                        Remote version
                        {conflict.remoteDeviceName
                          ? ` (${conflict.remoteDeviceName})`
                          : ''}
                      </p>
                      <p className="text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        {conflict.remoteText || '(Empty)'}
                      </p>
                    </div>
                  </div>

                  {isMerging ? (
                    <div className="space-y-2.5">
                      <label className="block space-y-1 text-xs">
                        <span className="font-medium">Merged note text</span>
                        <textarea
                          rows={4}
                          data-testid={`conflict-merge-textarea-${conflict.conflictId}`}
                          value={mergeDraft}
                          onChange={(e) => setMergeDraft(e.target.value)}
                          className="w-full rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
                        />
                      </label>
                      <div className="flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setMergingConflictId(null);
                            setMergeDraft('');
                          }}
                          className="rounded-xl border border-[var(--site-border)] px-3.5 py-2 min-h-[40px] text-xs font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          data-testid={`conflict-save-merge-btn-${conflict.conflictId}`}
                          onClick={() =>
                            void handleResolveConflict(
                              conflict,
                              'merged',
                              mergeDraft
                            )
                          }
                          className="rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2 min-h-[40px] text-xs font-medium"
                        >
                          Save Merged Note
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        data-testid={`conflict-keep-local-${conflict.conflictId}`}
                        onClick={() =>
                          void handleResolveConflict(conflict, 'keep_local')
                        }
                        className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3.5 py-2 min-h-[40px] text-xs font-medium hover:bg-[var(--site-hover)]"
                      >
                        Keep This Device
                      </button>
                      <button
                        type="button"
                        data-testid={`conflict-use-remote-${conflict.conflictId}`}
                        onClick={() =>
                          void handleResolveConflict(conflict, 'use_remote')
                        }
                        className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3.5 py-2 min-h-[40px] text-xs font-medium hover:bg-[var(--site-hover)]"
                      >
                        Use Remote Version
                      </button>
                      <button
                        type="button"
                        data-testid={`conflict-manual-merge-${conflict.conflictId}`}
                        onClick={() => {
                          setMergingConflictId(conflict.conflictId);
                          setMergeDraft(
                            [conflict.localText, conflict.remoteText]
                              .filter(Boolean)
                              .join('\n\n')
                          );
                        }}
                        className="rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-3.5 py-2 min-h-[40px] text-xs font-medium hover:opacity-90"
                      >
                        Merge Manually
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Missing Local Books */}
      <div
        className="space-y-3 pt-2 border-t border-[var(--site-border)]"
        data-testid="sync-missing-books-section"
      >
        <div>
          <h3 className="font-editorial text-lg font-semibold inline-flex items-center gap-2">
            <FileWarning
              className="h-4 w-4 text-[var(--site-terracotta-strong)]"
              aria-hidden="true"
            />
            Missing Local Books
          </h3>
          <p className="text-[11px] text-[var(--site-muted)]">
            These books have synchronized metadata and annotations, but the
            original EPUB or TXT file is not stored on this device yet. Import
            the exact matching original file to resume reading.
          </p>
        </div>

        <input
          ref={attachFileInputRef}
          type="file"
          accept=".epub,.txt"
          data-testid="sync-attach-file-input"
          onChange={(e) => void handleAttachFileSelected(e)}
          className="hidden"
        />

        {attachNotice && (
          <div
            role={attachNotice.tone === 'error' ? 'alert' : 'status'}
            data-testid="sync-attach-notice"
            className={`rounded-xl border p-3 text-xs flex items-start gap-2 text-[var(--site-ink)] ${
              attachNotice.tone === 'error'
                ? 'border-[var(--site-orange)]/50 bg-[var(--site-orange)]/10'
                : 'border-[var(--site-terracotta-strong)]/45 bg-[var(--site-elevated)]'
            }`}
          >
            {attachNotice.tone === 'error' ? (
              <AlertTriangle
                className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-orange)]"
                aria-hidden="true"
              />
            ) : (
              <Check
                className="h-4 w-4 shrink-0 mt-0.5 text-[var(--site-terracotta-strong)]"
                aria-hidden="true"
              />
            )}
            <span>{attachNotice.message}</span>
          </div>
        )}

        {pendingBooks.length === 0 ? (
          <p className="text-xs text-[var(--site-muted)]">
            All synchronized books have matching local files on this device.
          </p>
        ) : (
          <div className="space-y-2.5" data-testid="sync-missing-books-list">
            {pendingBooks.map((pb) => (
              <div
                key={pb.sha256}
                data-testid={`sync-missing-book-${pb.sha256.slice(0, 12)}`}
                className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold break-words [overflow-wrap:anywhere]">
                      {pb.title}
                    </span>
                    <span className="rounded-md bg-[var(--site-elevated)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--site-charcoal)]">
                      {pb.format}
                    </span>
                    {pb.libraryRemoved && (
                      <span className="rounded-full border border-[var(--site-orange)]/40 bg-[var(--site-orange)]/10 px-2 py-0.5 text-[10px] font-semibold text-[var(--site-ink)]">
                        Removed on another device
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[var(--site-charcoal)]">
                    {pb.author} · {pb.progress.percentage}% saved ·{' '}
                    {pb.bookmarks.length} bookmark(s) · {pb.highlights.length}{' '}
                    highlight(s)
                  </p>
                  <p className="text-[11px] text-[var(--site-muted)]">
                    Import the matching original {pb.format.toUpperCase()} file
                    (fingerprint{' '}
                    <code className="font-mono">{pb.sha256.slice(0, 12)}…</code>)
                    to attach this state automatically.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid={`sync-attach-btn-${pb.sha256.slice(0, 12)}`}
                  disabled={busyAction === 'attach-book'}
                  onClick={() => handleTriggerAttachImport(pb.sha256)}
                  className="w-full sm:w-auto justify-center inline-flex items-center gap-1.5 rounded-xl border border-[var(--site-terracotta)]/50 bg-[var(--site-surface)] px-3.5 py-2 min-h-[42px] text-xs font-medium hover:bg-[var(--site-hover)] shrink-0"
                >
                  <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Import Matching File</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
