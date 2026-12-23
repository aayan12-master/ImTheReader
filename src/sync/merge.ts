import type {
  BookLocation,
  BookRecord,
  Bookmark,
  Highlight,
  HighlightStyle,
  ReadingSession,
} from '../types';
import {
  DEVICE_LOCAL_PREF_KEYS,
  FORBIDDEN_SYNC_PAYLOAD_KEYS,
  SYNC_MAX_DESCRIPTION_CHARS,
  SYNC_MAX_NOTE_BYTES,
  SYNC_MAX_QUOTE_CHARS,
  type SyncConflictRecord,
  type SyncTombstoneRecord,
} from '../types/sync';
import { findDuplicateBookmark } from '../books/bookmarks';
import { isDuplicateHighlightRecord, mergePersonalNotesNonDestructively } from '../books/backup';
import { sanitizeHighlightStyles } from '../books/highlightStyles';
import { compareHlc } from './hlc';

const textEncoder = new TextEncoder();

/**
 * Throws if a sync payload accidentally carries binary/full-book content,
 * cover data URLs, rendering caches, or oversized user excerpts.
 */
export function assertNoForbiddenSyncData(value: unknown, context = 'payload'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoForbiddenSyncData(value[i], `${context}[${i}]`);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_SYNC_PAYLOAD_KEYS) {
    if (forbidden in obj) {
      throw new Error(
        `Forbidden non-sync field "${forbidden}" detected in ${context}.`
      );
    }
  }
  if (typeof obj.quote === 'string' && obj.quote.length > SYNC_MAX_QUOTE_CHARS) {
    throw new Error(
      `Highlight excerpt exceeds ${SYNC_MAX_QUOTE_CHARS} character sync cap in ${context}.`
    );
  }
  if (
    typeof obj.note === 'string' &&
    textEncoder.encode(obj.note).byteLength > SYNC_MAX_NOTE_BYTES
  ) {
    throw new Error(
      `Note text exceeds ${SYNC_MAX_NOTE_BYTES} byte sync cap in ${context}.`
    );
  }
  if (
    typeof obj.personalNotes === 'string' &&
    textEncoder.encode(obj.personalNotes).byteLength > SYNC_MAX_NOTE_BYTES * 4
  ) {
    throw new Error(`Personal notes exceed sync cap in ${context}.`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') {
      assertNoForbiddenSyncData(v, `${context}.${k}`);
    }
  }
}

export function isValidSyncLocation(
  loc: BookLocation | undefined,
  format: 'epub' | 'txt'
): boolean {
  if (!loc || typeof loc.percentage !== 'number' || !Number.isFinite(loc.percentage)) {
    return false;
  }
  if (loc.percentage < 0 || loc.percentage > 100) return false;
  if (format === 'epub') {
    if (loc.cfi !== undefined && (typeof loc.cfi !== 'string' || !loc.cfi.trim())) {
      return false;
    }
    return true;
  }
  if (loc.chapterIndex !== undefined && (!Number.isFinite(loc.chapterIndex) || loc.chapterIndex < 0)) {
    return false;
  }
  if (loc.charOffset !== undefined && (!Number.isFinite(loc.charOffset) || loc.charOffset < 0)) {
    return false;
  }
  if (loc.paragraphIndex !== undefined && (!Number.isFinite(loc.paragraphIndex) || loc.paragraphIndex < 0)) {
    return false;
  }
  return true;
}

export function buildTombstoneKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

export function buildPerDeviceSessionId(
  bookSha256: string,
  dateKey: string,
  deviceId: string
): string {
  return `ses-${bookSha256.toLowerCase()}-${dateKey}-${deviceId}`;
}

export function mergeBookProgress(params: {
  local: BookLocation;
  localHlc?: string;
  localStatus: BookRecord['status'];
  localCompletedAt?: number;
  remote: BookLocation;
  remoteHlc: string;
  format: 'epub' | 'txt';
}): {
  progress: BookLocation;
  status: BookRecord['status'];
  completedAt?: number;
  hlc: string;
  applied: boolean;
  largeJumpDelta: number;
} {
  const {
    local,
    localHlc,
    localStatus,
    localCompletedAt,
    remote,
    remoteHlc,
    format,
  } = params;

  if (!isValidSyncLocation(remote, format)) {
    return {
      progress: local,
      status: localStatus,
      completedAt: localCompletedAt,
      hlc: localHlc ?? remoteHlc,
      applied: false,
      largeJumpDelta: 0,
    };
  }

  if (localHlc && compareHlc(remoteHlc, localHlc) <= 0) {
    return {
      progress: local,
      status: localStatus,
      completedAt: localCompletedAt,
      hlc: localHlc,
      applied: false,
      largeJumpDelta: 0,
    };
  }

  const pct = Math.max(0, Math.min(100, Math.round(remote.percentage)));
  const largeJumpDelta = Math.abs(pct - (local.percentage ?? 0));
  let nextStatus = localStatus;
  let nextCompletedAt = localCompletedAt;
  if (pct >= 99 && localStatus !== 'completed') {
    nextStatus = 'completed';
    nextCompletedAt = localCompletedAt ?? Date.now();
  } else if (pct > 0 && localStatus === 'want_to_read') {
    nextStatus = 'currently_reading';
  }

  return {
    progress: { ...remote, percentage: pct },
    status: nextStatus,
    completedAt: nextCompletedAt,
    hlc: remoteHlc,
    applied: true,
    largeJumpDelta,
  };
}

export function mergeBookMeta(params: {
  local: BookRecord;
  localHlc?: string;
  remote: Partial<
    Pick<
      BookRecord,
      | 'title'
      | 'subtitle'
      | 'author'
      | 'description'
      | 'categories'
      | 'language'
      | 'publisher'
      | 'pageCount'
      | 'chapterCount'
      | 'estimatedMinutes'
      | 'status'
      | 'isFavorite'
      | 'completedAt'
      | 'lastOpenedAt'
    >
  >;
  remoteHlc: string;
}): { book: BookRecord; hlc: string; applied: boolean } {
  if (params.localHlc && compareHlc(params.remoteHlc, params.localHlc) <= 0) {
    return { book: params.local, hlc: params.localHlc, applied: false };
  }
  const r = params.remote;
  const cleanDescription =
    typeof r.description === 'string'
      ? r.description.trim().slice(0, SYNC_MAX_DESCRIPTION_CHARS)
      : params.local.description;

  const nextStatus = r.status ?? params.local.status;
  const nextCompletedAt =
    nextStatus === 'completed'
      ? r.completedAt ?? params.local.completedAt
      : undefined;

  return {
    applied: true,
    hlc: params.remoteHlc,
    book: {
      ...params.local,
      title: r.title?.trim() || params.local.title,
      subtitle: r.subtitle !== undefined ? r.subtitle : params.local.subtitle,
      author: r.author?.trim() || params.local.author,
      description: cleanDescription,
      categories: Array.isArray(r.categories) ? r.categories : params.local.categories,
      language: r.language !== undefined ? r.language : params.local.language,
      publisher: r.publisher !== undefined ? r.publisher : params.local.publisher,
      pageCount: r.pageCount !== undefined ? r.pageCount : params.local.pageCount,
      chapterCount:
        r.chapterCount !== undefined ? r.chapterCount : params.local.chapterCount,
      estimatedMinutes:
        r.estimatedMinutes !== undefined
          ? r.estimatedMinutes
          : params.local.estimatedMinutes,
      status: nextStatus,
      isFavorite: r.isFavorite !== undefined ? r.isFavorite : params.local.isFavorite,
      completedAt: nextCompletedAt,
      lastOpenedAt:
        r.lastOpenedAt !== undefined
          ? Math.max(params.local.lastOpenedAt ?? 0, r.lastOpenedAt)
          : params.local.lastOpenedAt,
      // Explicitly preserve local-only identity and caches
      id: params.local.id,
      contentSha256: params.local.contentSha256,
      coverDataUrl: params.local.coverDataUrl,
      epubLocationsCache: params.local.epubLocationsCache,
    },
  };
}

/**
 * Non-destructive concurrent text merge for `personalNotes` and `highlight.note`.
 * Reuses substring containment check when edits extend one another; otherwise
 * records a recoverable SyncConflictRecord so zero user text is silently lost.
 */
export function mergeConcurrentText(params: {
  entityType: 'book_notes' | 'highlight_note';
  entityKey: string;
  bookSha256: string;
  localText: string;
  localHlc?: string;
  remoteText: string;
  remoteHlc: string;
  remoteBaseHlc?: string;
  remoteDeviceId: string;
  remoteDeviceName?: string;
  now?: number;
}): {
  text: string;
  hlc: string;
  conflict?: SyncConflictRecord;
} {
  const {
    entityType,
    entityKey,
    bookSha256,
    localText,
    localHlc,
    remoteText,
    remoteHlc,
    remoteBaseHlc,
    remoteDeviceId,
    remoteDeviceName,
    now = Date.now(),
  } = params;

  const localTrim = localText.trim();
  const remoteTrim = remoteText.trim();

  if (localTrim === remoteTrim) {
    const winningHlc =
      !localHlc || compareHlc(remoteHlc, localHlc) > 0 ? remoteHlc : localHlc;
    return { text: localText, hlc: winningHlc };
  }

  // Empty side never destroys non-empty concurrent text
  if (!localTrim) {
    return { text: remoteText, hlc: remoteHlc };
  }
  if (!remoteTrim) {
    if (!localHlc || (remoteBaseHlc && compareHlc(localHlc, remoteBaseHlc) <= 0)) {
      return { text: '', hlc: remoteHlc };
    }
    return {
      text: localText,
      hlc: compareHlc(remoteHlc, localHlc) > 0 ? remoteHlc : localHlc,
    };
  }

  // Clean fast-forward edit based directly on the current local HLC
  if (localHlc && remoteBaseHlc && compareHlc(remoteBaseHlc, localHlc) === 0) {
    return { text: remoteText, hlc: remoteHlc };
  }

  // One version strictly contains the other -> preserve superset cleanly
  if (localTrim.includes(remoteTrim)) {
    return {
      text: localText,
      hlc: !localHlc || compareHlc(remoteHlc, localHlc) > 0 ? remoteHlc : localHlc,
    };
  }
  if (remoteTrim.includes(localTrim)) {
    return { text: remoteText, hlc: remoteHlc };
  }

  // True concurrent divergence: keep newer HLC active AND preserve losing draft in syncConflicts
  const remoteWins = !localHlc || compareHlc(remoteHlc, localHlc) > 0;
  const conflict: SyncConflictRecord = {
    conflictId: `conflict-${entityKey}-${remoteHlc}`,
    entityKey,
    entityType,
    bookSha256,
    localText,
    remoteText,
    localHlc: localHlc ?? '',
    remoteHlc,
    remoteDeviceId,
    remoteDeviceName,
    detectedAt: now,
    resolved: false,
  };

  return {
    text: remoteWins ? remoteText : localText,
    hlc: remoteWins ? remoteHlc : localHlc!,
    conflict,
  };
}

export function mergeBookmark(params: {
  existing: Bookmark[];
  localBookId: string;
  format: 'epub' | 'txt';
  incoming: Bookmark;
  incomingHlc: string;
  tombstone?: SyncTombstoneRecord;
}): { action: 'insert' | 'skip_duplicate' | 'skip_tombstoned'; bookmark?: Bookmark } {
  const { existing, localBookId, format, incoming, incomingHlc, tombstone } =
    params;
  if (tombstone && compareHlc(incomingHlc, tombstone.deletedHlc) <= 0) {
    return { action: 'skip_tombstoned' };
  }
  const candidate: Bookmark = { ...incoming, bookId: localBookId };
  if (
    existing.some((bm) => bm.id === candidate.id) ||
    findDuplicateBookmark(existing, candidate, format)
  ) {
    return { action: 'skip_duplicate' };
  }
  return { action: 'insert', bookmark: candidate };
}

export function mergeHighlight(params: {
  existing: Highlight[];
  localBookId: string;
  bookSha256: string;
  incoming: Highlight;
  incomingHlc: string;
  incomingBaseHlc?: string;
  existingHlc?: string;
  remoteDeviceId: string;
  remoteDeviceName?: string;
  tombstone?: SyncTombstoneRecord;
  now?: number;
}): {
  action: 'insert' | 'update' | 'skip_duplicate' | 'skip_tombstoned' | 'skip_stale';
  highlight?: Highlight;
  conflict?: SyncConflictRecord;
  hlc?: string;
} {
  const {
    existing,
    localBookId,
    bookSha256,
    incoming,
    incomingHlc,
    incomingBaseHlc,
    existingHlc,
    remoteDeviceId,
    remoteDeviceName,
    tombstone,
    now,
  } = params;

  if (tombstone && compareHlc(incomingHlc, tombstone.deletedHlc) <= 0) {
    return { action: 'skip_tombstoned' };
  }

  const safeQuote = incoming.quote.slice(0, SYNC_MAX_QUOTE_CHARS);
  const candidate: Highlight = {
    ...incoming,
    bookId: localBookId,
    quote: safeQuote,
  };

  const sameId = existing.find((h) => h.id === candidate.id);
  if (!sameId) {
    if (isDuplicateHighlightRecord(existing, localBookId, candidate)) {
      return { action: 'skip_duplicate' };
    }
    return { action: 'insert', highlight: candidate, hlc: incomingHlc };
  }

  if (existingHlc && compareHlc(incomingHlc, existingHlc) <= 0) {
    // Still check for concurrent divergent note edits
    const noteRes = mergeConcurrentText({
      entityType: 'highlight_note',
      entityKey: `highlight_note:${sameId.id}`,
      bookSha256,
      localText: sameId.note,
      localHlc: existingHlc,
      remoteText: candidate.note,
      remoteHlc: incomingHlc,
      remoteBaseHlc: incomingBaseHlc,
      remoteDeviceId,
      remoteDeviceName,
      now,
    });
    if (noteRes.conflict) {
      return {
        action: 'update',
        highlight: { ...sameId, note: noteRes.text },
        conflict: noteRes.conflict,
        hlc: existingHlc,
      };
    }
    return { action: 'skip_stale' };
  }

  const noteRes = mergeConcurrentText({
    entityType: 'highlight_note',
    entityKey: `highlight_note:${sameId.id}`,
    bookSha256,
    localText: sameId.note,
    localHlc: existingHlc,
    remoteText: candidate.note,
    remoteHlc: incomingHlc,
    remoteBaseHlc: incomingBaseHlc,
    remoteDeviceId,
    remoteDeviceName,
    now,
  });

  const merged: Highlight = {
    ...sameId,
    color: candidate.color,
    customColor: candidate.customColor,
    styleId: candidate.styleId,
    purposeLabel: candidate.purposeLabel,
    note: noteRes.text,
    updatedAt: Math.max(sameId.updatedAt, candidate.updatedAt),
    locationLabel: candidate.locationLabel || sameId.locationLabel,
    percentage: candidate.percentage,
  };

  return {
    action: 'update',
    highlight: merged,
    conflict: noteRes.conflict,
    hlc: incomingHlc,
  };
}

export function mergeReadingSession(params: {
  existing: ReadingSession[];
  localBookId: string;
  incoming: ReadingSession;
  incomingHlc: string;
  tombstone?: SyncTombstoneRecord;
}): { action: 'upsert' | 'skip'; session?: ReadingSession; addedSeconds: number } {
  const { existing, localBookId, incoming, incomingHlc, tombstone } = params;
  if (tombstone && compareHlc(incomingHlc, tombstone.deletedHlc) <= 0) {
    return { action: 'skip', addedSeconds: 0 };
  }
  if (!Number.isFinite(incoming.seconds) || incoming.seconds <= 0) {
    return { action: 'skip', addedSeconds: 0 };
  }

  const match = existing.find((s) => s.id === incoming.id);
  if (!match) {
    const next: ReadingSession = {
      ...incoming,
      bookId: localBookId,
      seconds: Math.round(incoming.seconds),
    };
    return { action: 'upsert', session: next, addedSeconds: next.seconds };
  }

  if (incoming.isManual) {
    // Manual sessions are immutable once recorded (dedup by UUID)
    return { action: 'skip', addedSeconds: 0 };
  }

  // Auto sessions merge monotonically by max(seconds) to prevent replay double-counting
  const incomingSec = Math.round(incoming.seconds);
  if (incomingSec <= match.seconds) {
    return { action: 'skip', addedSeconds: 0 };
  }
  const next: ReadingSession = {
    ...match,
    seconds: incomingSec,
    startedAt: Math.min(match.startedAt, incoming.startedAt),
    endedAt: Math.max(match.endedAt, incoming.endedAt),
  };
  return {
    action: 'upsert',
    session: next,
    addedSeconds: incomingSec - match.seconds,
  };
}

export function mergeHighlightStyle(params: {
  styles: HighlightStyle[];
  styleHlcMap: Record<string, string>;
  incoming?: HighlightStyle;
  styleId: string;
  action: 'upsert' | 'delete';
  incomingHlc: string;
  tombstone?: SyncTombstoneRecord;
}): { styles: HighlightStyle[]; styleHlcMap: Record<string, string>; applied: boolean } {
  const { styles, styleHlcMap, incoming, styleId, action, incomingHlc, tombstone } =
    params;

  const existingHlc = styleHlcMap[styleId];
  if (existingHlc && compareHlc(incomingHlc, existingHlc) <= 0) {
    return { styles, styleHlcMap, applied: false };
  }

  if (action === 'delete') {
    const nextStyles = styles.filter((s) => s.id !== styleId);
    return {
      styles: nextStyles,
      styleHlcMap: { ...styleHlcMap, [styleId]: incomingHlc },
      applied: true,
    };
  }

  if (tombstone && compareHlc(incomingHlc, tombstone.deletedHlc) <= 0) {
    return { styles, styleHlcMap, applied: false };
  }

  if (!incoming) {
    return { styles, styleHlcMap, applied: false };
  }

  const sanitized = sanitizeHighlightStyles([incoming], []);
  if (sanitized.length === 0) {
    return { styles, styleHlcMap, applied: false };
  }
  const clean = sanitized[0];
  const exists = styles.some((s) => s.id === clean.id);
  const nextStyles = exists
    ? styles.map((s) => (s.id === clean.id ? clean : s))
    : [...styles, clean];

  return {
    styles: nextStyles,
    styleHlcMap: { ...styleHlcMap, [clean.id]: incomingHlc },
    applied: true,
  };
}

export function mergePreferenceField(params: {
  fieldKey: string;
  localHlc?: string;
  remoteHlc: string;
}): 'apply' | 'skip_local_only' | 'skip_stale' {
  const rootKey = params.fieldKey.split('.')[0];
  if (DEVICE_LOCAL_PREF_KEYS.has(rootKey)) {
    return 'skip_local_only';
  }
  if (params.localHlc && compareHlc(params.remoteHlc, params.localHlc) <= 0) {
    return 'skip_stale';
  }
  return 'apply';
}

export function shouldUseNonDestructiveSeparatorMerge(
  localText: string,
  remoteText: string
): string {
  return mergePersonalNotesNonDestructively(localText, remoteText);
}
