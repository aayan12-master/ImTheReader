import type { BookLocation, BookRecord, ReadingSession } from '../types';

/**
 * Enqueues an async task onto a promise chain so IndexedDB writes strictly
 * preserve the synchronous invocation order of in-memory ref transitions.
 */
export function enqueueSerialized<T>(
  queueRef: { current: Promise<unknown> },
  task: () => Promise<T>
): Promise<T> {
  const next = queueRef.current.catch(() => undefined).then(task);
  queueRef.current = next;
  return next;
}

/**
 * Pure progress transition for a book record that preserves existing metadata,
 * reading time, and completion timestamps without resetting completed books.
 */
export function applyBookProgressUpdate(
  book: BookRecord,
  location: BookLocation,
  now = Date.now()
): BookRecord {
  const pct = Math.max(0, Math.min(100, Math.round(location.percentage)));
  let nextStatus = book.status;
  let completedAt = book.completedAt;

  if (pct >= 99 && book.status !== 'completed') {
    nextStatus = 'completed';
    completedAt = now;
  } else if (pct > 0 && book.status === 'want_to_read') {
    nextStatus = 'currently_reading';
  }

  return {
    ...book,
    status: nextStatus,
    completedAt,
    lastOpenedAt: now,
    progress: {
      ...location,
      percentage: pct,
    },
  };
}

/**
 * Pure accumulation of active reading seconds for today's canonical session.
 */
export function applyReadingSessionIncrement(params: {
  sessions: ReadingSession[];
  bookId: string;
  deltaSeconds: number;
  dateKey: string;
  now?: number;
}): {
  targetSession: ReadingSession;
  nextSessions: ReadingSession[];
} {
  const { sessions, bookId, deltaSeconds, dateKey, now = Date.now() } = params;
  const sessionId = `ses-${bookId}-${dateKey}`;
  const existing = sessions.find((s) => s.id === sessionId);

  if (existing) {
    const targetSession: ReadingSession = {
      ...existing,
      seconds: existing.seconds + deltaSeconds,
      endedAt: Math.max(existing.endedAt, now),
    };
    const nextSessions = sessions.map((s) =>
      s.id === sessionId ? targetSession : s
    );
    return { targetSession, nextSessions };
  }

  const targetSession: ReadingSession = {
    id: sessionId,
    bookId,
    dateKey,
    seconds: deltaSeconds,
    startedAt: now - deltaSeconds * 1000,
    endedAt: now,
  };
  return {
    targetSession,
    nextSessions: [targetSession, ...sessions],
  };
}

/**
 * Tracks active visible reading time only while the document/tab is visible,
 * strictly excluding time spent while the tab is hidden or backgrounded.
 */
export interface VisibleReadingStopwatch {
  setVisible: (visible: boolean, now?: number) => void;
  consumeChunkSeconds: (minSeconds: number, now?: number) => number;
  consumeRemainingSeconds: (minSeconds: number, now?: number) => number;
  getAccumulatedMs: (now?: number) => number;
}

export function createVisibleReadingStopwatch(
  initiallyVisible: boolean,
  startNow = Date.now()
): VisibleReadingStopwatch {
  let activeSinceMs: number | null = initiallyVisible ? startNow : null;
  let unrecordedMs = 0;

  const settle = (now: number) => {
    if (activeSinceMs !== null) {
      unrecordedMs += Math.max(0, now - activeSinceMs);
      activeSinceMs = now;
    }
  };

  return {
    setVisible: (visible: boolean, now = Date.now()) => {
      if (visible) {
        if (activeSinceMs === null) {
          activeSinceMs = now;
        }
      } else {
        if (activeSinceMs !== null) {
          unrecordedMs += Math.max(0, now - activeSinceMs);
          activeSinceMs = null;
        }
      }
    },
    consumeChunkSeconds: (minSeconds: number, now = Date.now()) => {
      settle(now);
      const wholeSec = Math.floor(unrecordedMs / 1000);
      if (wholeSec < minSeconds) return 0;
      unrecordedMs -= wholeSec * 1000;
      return wholeSec;
    },
    consumeRemainingSeconds: (minSeconds: number, now = Date.now()) => {
      settle(now);
      const wholeSec = Math.floor(unrecordedMs / 1000);
      unrecordedMs = 0;
      return wholeSec >= minSeconds ? wholeSec : 0;
    },
    getAccumulatedMs: (now = Date.now()) => {
      if (activeSinceMs !== null) {
        return unrecordedMs + Math.max(0, now - activeSinceMs);
      }
      return unrecordedMs;
    },
  };
}

