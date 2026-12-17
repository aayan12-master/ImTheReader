/**
 * Shared gesture, tap, and directional-scroll helpers for reader views.
 */

export const EDGE_REVEAL_THRESHOLD_PX = 32;
export const IDLE_HIDE_DELAY_MS = 2500;
export const TAP_MOVE_TOLERANCE_PX = 6;
export const SCROLL_HIDE_DOWN_THRESHOLD_PX = 20;
export const SCROLL_REVEAL_UP_THRESHOLD_PX = 48;

export function isTouchOrCompactDevice(pointerType?: string): boolean {
  if (pointerType === 'touch' || pointerType === 'pen') return true;
  if (typeof window === 'undefined') return false;
  if (window.innerWidth < 1024) return true;
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

export function shouldIgnoreTapTarget(
  target: EventTarget | null,
  selection: Selection | null
): boolean {
  if (selection && !selection.isCollapsed) return true;
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'a, button, mark, input, textarea, select, [role="button"], [role="dialog"], .imthereader-hl'
    )
  );
}

export interface TapTracker {
  recordPointerDown: (
    x: number,
    y: number,
    pointerType: string,
    selection: Selection | null
  ) => void;
  consumeTap: (
    x: number,
    y: number,
    target: EventTarget | null,
    selection: Selection | null
  ) => { shouldToggle: boolean; isCleanClick: boolean; pointerType: string };
}

export function createTapTracker(): TapTracker {
  let downX = 0;
  let downY = 0;
  let downPointerType = 'mouse';
  let hadSelectionOnDown = false;
  let downRecorded = false;

  return {
    recordPointerDown(x, y, pointerType, selection) {
      downX = x;
      downY = y;
      downPointerType = pointerType || 'mouse';
      hadSelectionOnDown = Boolean(selection && !selection.isCollapsed);
      downRecorded = true;
    },
    consumeTap(x, y, target, selection) {
      const pointerType = downPointerType;
      const movedTooFar =
        downRecorded &&
        (Math.abs(x - downX) > TAP_MOVE_TOLERANCE_PX ||
          Math.abs(y - downY) > TAP_MOVE_TOLERANCE_PX);
      const wasClearingSelection = hadSelectionOnDown;
      downRecorded = false;
      hadSelectionOnDown = false;

      if (movedTooFar || wasClearingSelection) {
        return { shouldToggle: false, isCleanClick: false, pointerType };
      }
      if (shouldIgnoreTapTarget(target, selection)) {
        return { shouldToggle: false, isCleanClick: false, pointerType };
      }
      if (!isTouchOrCompactDevice(pointerType)) {
        return { shouldToggle: false, isCleanClick: true, pointerType };
      }
      return { shouldToggle: true, isCleanClick: true, pointerType };
    },
  };
}

export interface DirectionalScrollTracker {
  reset: (scrollTop?: number) => void;
  processScroll: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => 'hide' | 'reveal' | null;
}

export function createDirectionalScrollTracker(): DirectionalScrollTracker {
  let lastScrollTop: number | null = null;
  let accumDelta = 0;

  return {
    reset(scrollTop) {
      lastScrollTop = scrollTop ?? null;
      accumDelta = 0;
    },
    processScroll(scrollTop, clientHeight, scrollHeight) {
      // Ignore overscroll bounce near top or bottom edges
      if (scrollTop <= 0 || scrollTop + clientHeight >= scrollHeight - 4) {
        lastScrollTop = scrollTop;
        accumDelta = 0;
        return null;
      }

      if (lastScrollTop === null) {
        lastScrollTop = scrollTop;
        accumDelta = 0;
        return null;
      }

      const step = scrollTop - lastScrollTop;
      lastScrollTop = scrollTop;
      if (step === 0) return null;

      if ((step > 0 && accumDelta < 0) || (step < 0 && accumDelta > 0)) {
        accumDelta = step;
      } else {
        accumDelta += step;
      }

      if (accumDelta >= SCROLL_HIDE_DOWN_THRESHOLD_PX) {
        accumDelta = 0;
        return 'hide';
      }

      if (accumDelta <= -SCROLL_REVEAL_UP_THRESHOLD_PX) {
        accumDelta = 0;
        return 'reveal';
      }

      return null;
    },
  };
}

/**
 * Checks whether a pointer coordinate lies inside any client rect of an active,
 * non-collapsed DOM text selection. Checking client rects avoids false positives
 * when a selection spans a multi-paragraph container element.
 */
export function isPointInsideActiveSelection(
  selection: Selection | null | undefined,
  clientX: number,
  clientY: number,
  tolerancePx = 2
): boolean {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  if (selection.toString().trim().length === 0) {
    return false;
  }

  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    const rects = range.getClientRects();
    for (let j = 0; j < rects.length; j += 1) {
      const r = rects[j];
      if (r.width <= 0 || r.height <= 0) continue;
      if (
        clientX >= r.left - tolerancePx &&
        clientX <= r.right + tolerancePx &&
        clientY >= r.top - tolerancePx &&
        clientY <= r.bottom + tolerancePx
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a DOM event originated inside the active HighlightPopover toolbar.
 */
export function isEventInsideHighlightToolbar(
  event: Event,
  popoverEl: HTMLElement | null
): boolean {
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath();
    for (const node of path) {
      if (popoverEl && node === popoverEl) return true;
      if (
        node instanceof Element &&
        node.getAttribute('data-highlight-popover') === 'true'
      ) {
        return true;
      }
    }
  }

  const target = event.target;
  if (!(target instanceof Node)) return false;
  if (popoverEl && popoverEl.contains(target)) return true;
  if (target instanceof Element && target.closest('[data-highlight-popover="true"]')) {
    return true;
  }
  return false;
}

export type PageTurnDirection = 'next' | 'prev';

export function isReducedMotionActive(): boolean {
  if (typeof document !== 'undefined') {
    if (document.documentElement.dataset.reducedMotion === 'true') {
      return true;
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

export interface SwipeTracker {
  recordStart: (
    x: number,
    y: number,
    pointerType: string,
    target: EventTarget | null,
    selection: Selection | null,
    nowMs?: number
  ) => void;
  recordMove: (
    x: number,
    y: number,
    pointerType?: string,
    nowMs?: number
  ) => void;
  markMultiTouch: () => void;
  consumeSwipe: (
    x: number,
    y: number,
    selection: Selection | null,
    enabled: boolean,
    nowMs?: number
  ) => PageTurnDirection | null;
  reset: () => void;
  isActive: () => boolean;
}

const SWIPE_MIN_DISTANCE_PX = 40;
const SWIPE_FAST_DISTANCE_PX = 34;
const SWIPE_FAST_WINDOW_MS = 260;
const SWIPE_STRONG_DISTANCE_PX = 80;
const SWIPE_MAX_DURATION_MS = 700;
const SWIPE_HORIZONTAL_RATIO = 1.25;

/**
 * Tracks horizontal touch swipes for mobile/tablet page turns without interfering
 * with vertical scrolling, multi-touch pinch zoom, or text selection handles.
 */
export function createSwipeTracker(): SwipeTracker {
  let active = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let startTime = 0;
  let hadSelectionOnStart = false;
  let blockedMultiTouch = false;

  const reset = () => {
    active = false;
    hadSelectionOnStart = false;
    blockedMultiTouch = false;
  };

  return {
    recordStart(x, y, pointerType, target, selection, nowMs = Date.now()) {
      reset();
      if (pointerType !== 'touch' && pointerType !== 'pen') return;
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        hadSelectionOnStart = true;
        return;
      }
      if (typeof Element !== 'undefined' && target instanceof Element) {
        if (
          target.closest(
            'input, textarea, select, button, a, [role="dialog"], [data-reader-panel], [data-highlight-popover], [data-reader-control]'
          )
        ) {
          return;
        }
      }
      active = true;
      startX = x;
      startY = y;
      lastX = x;
      lastY = y;
      startTime = nowMs;
    },
    recordMove(x, y, pointerType = 'touch', _nowMs = Date.now()) {
      if (!active || blockedMultiTouch) return;
      if (pointerType !== 'touch' && pointerType !== 'pen') return;
      lastX = x;
      lastY = y;
    },
    markMultiTouch() {
      active = false;
      blockedMultiTouch = true;
    },
    consumeSwipe(x, y, selection, enabled, nowMs = Date.now()) {
      if (!active || blockedMultiTouch) {
        reset();
        return null;
      }
      const elapsed = Math.max(0, nowMs - startTime);
      const wasSelecting = hadSelectionOnStart;
      const finalX = Number.isFinite(x) ? x : lastX;
      const finalY = Number.isFinite(y) ? y : lastY;
      reset();

      if (!enabled || wasSelecting) return null;
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        return null;
      }

      const dx = finalX - startX;
      const dy = finalY - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      const minDist =
        elapsed <= SWIPE_FAST_WINDOW_MS
          ? SWIPE_FAST_DISTANCE_PX
          : SWIPE_MIN_DISTANCE_PX;
      if (absX < minDist) return null;
      if (absX < absY * SWIPE_HORIZONTAL_RATIO) return null;
      if (elapsed > SWIPE_MAX_DURATION_MS && absX < SWIPE_STRONG_DISTANCE_PX) {
        return null;
      }

      return dx < 0 ? 'next' : 'prev';
    },
    reset,
    isActive: () => active && !blockedMultiTouch,
  };
}

export interface UnifiedSwipeController {
  onPointerDown: (e: {
    clientX: number;
    clientY: number;
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    target: EventTarget | null;
  }) => void;
  onPointerMove: (e: {
    clientX: number;
    clientY: number;
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
  }) => void;
  onPointerUp: (e: {
    clientX: number;
    clientY: number;
    pointerType?: string;
    pointerId?: number;
  }) => void;
  onPointerCancel: (e?: { pointerId?: number }) => void;
  onTouchStart: (e: {
    touches: { length: number; [idx: number]: { clientX: number; clientY: number } };
    target: EventTarget | null;
  }) => void;
  onTouchMove: (e: {
    touches: { length: number; [idx: number]: { clientX: number; clientY: number } };
  }) => void;
  onTouchEnd: (e: {
    touches: { length: number };
    changedTouches: { length: number; [idx: number]: { clientX: number; clientY: number } };
  }) => void;
  onTouchCancel: () => void;
  wasRecentSwipe: (windowMs?: number) => boolean;
  reset: () => void;
}

/**
 * Coordinates both PointerEvents and TouchEvents into a single deduplicated horizontal
 * swipe recognizer. Keeps TouchEvent tracking alive if a browser cancels a pointer
 * stream mid-drag on `touch-action: pan-y` viewports (Android Chrome / iOS Safari),
 * while staying 100% compatible with synthetic PointerEvent streams.
 */
export function createUnifiedSwipeController(params: {
  isEnabled: () => boolean;
  getSelection: () => Selection | null;
  onSwipe: (direction: PageTurnDirection) => void;
}): UnifiedSwipeController {
  const tracker = createSwipeTracker();
  let streamKind: 'none' | 'pointer' | 'touch' = 'none';
  let lastTouchSeenAt = 0;
  let lastSwipeAt = 0;
  let currentGestureId = 0;
  let lastConsumedGestureId = -1;
  const downPointerIds = new Set<number>();

  const complete = (x: number, y: number) => {
    const now = Date.now();
    downPointerIds.clear();
    if (lastConsumedGestureId === currentGestureId) {
      tracker.reset();
      streamKind = 'none';
      return;
    }
    const gestureId = currentGestureId;
    const dir = tracker.consumeSwipe(
      x,
      y,
      params.getSelection(),
      params.isEnabled(),
      now
    );
    streamKind = 'none';
    if (dir) {
      lastConsumedGestureId = gestureId;
      lastSwipeAt = now;
      params.onSwipe(dir);
    }
  };

  return {
    onPointerDown(e) {
      const pType = e.pointerType || 'mouse';
      if (pType !== 'touch' && pType !== 'pen') return;
      // Track distinct pointerIds rather than rejecting isPrimary === false so
      // synthetic PointerEvent('pointerdown', { pointerType: 'touch' }) works
      // while genuine multi-finger pinch gestures are still rejected.
      const pid = e.pointerId ?? 0;
      downPointerIds.add(pid);
      if (downPointerIds.size > 1) {
        tracker.markMultiTouch();
        return;
      }
      const now = Date.now();
      // If TouchEvent stream already initialized this touch, keep it authoritative
      if (streamKind === 'touch' && now - lastTouchSeenAt < 80) return;
      currentGestureId += 1;
      streamKind = 'pointer';
      tracker.recordStart(
        e.clientX,
        e.clientY,
        pType,
        e.target,
        params.getSelection(),
        now
      );
    },
    onPointerMove(e) {
      const pType = e.pointerType || 'mouse';
      if (pType !== 'touch' && pType !== 'pen') return;
      if (downPointerIds.size > 1) {
        tracker.markMultiTouch();
        return;
      }
      if (streamKind === 'pointer') {
        tracker.recordMove(e.clientX, e.clientY, pType);
      }
    },
    onPointerUp(e) {
      const pType = e.pointerType || 'mouse';
      if (pType !== 'touch' && pType !== 'pen') return;
      downPointerIds.delete(e.pointerId ?? 0);
      // On real touch devices, wait for matching touchend cleanly if TouchEvent is driving
      if (streamKind === 'touch') return;
      complete(e.clientX, e.clientY);
    },
    onPointerCancel(e) {
      if (e && e.pointerId !== undefined) {
        downPointerIds.delete(e.pointerId);
      } else {
        downPointerIds.clear();
      }
      // Preserve active TouchEvent tracking when browser cancels PointerEvent early
      if (streamKind === 'touch') return;
      tracker.reset();
      streamKind = 'none';
    },
    onTouchStart(e) {
      lastTouchSeenAt = Date.now();
      if (e.touches.length > 1) {
        tracker.markMultiTouch();
        streamKind = 'touch';
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      // If pointerdown just started cleanly for this touch, adopt same gestureId
      if (streamKind === 'pointer' && tracker.isActive()) {
        streamKind = 'touch';
        tracker.recordMove(t.clientX, t.clientY, 'touch', lastTouchSeenAt);
        return;
      }
      currentGestureId += 1;
      streamKind = 'touch';
      tracker.recordStart(
        t.clientX,
        t.clientY,
        'touch',
        e.target,
        params.getSelection(),
        lastTouchSeenAt
      );
    },
    onTouchMove(e) {
      lastTouchSeenAt = Date.now();
      if (e.touches.length > 1) {
        tracker.markMultiTouch();
        return;
      }
      const t = e.touches[0];
      if (t) {
        tracker.recordMove(t.clientX, t.clientY, 'touch', lastTouchSeenAt);
      }
    },
    onTouchEnd(e) {
      if (e.touches.length > 0) return;
      const t = e.changedTouches[0];
      if (!t) {
        tracker.reset();
        streamKind = 'none';
        return;
      }
      complete(t.clientX, t.clientY);
    },
    onTouchCancel() {
      downPointerIds.clear();
      tracker.reset();
      streamKind = 'none';
    },
    wasRecentSwipe(windowMs = 240) {
      return Date.now() - lastSwipeAt < windowMs;
    },
    reset() {
      downPointerIds.clear();
      tracker.reset();
      streamKind = 'none';
    },
  };
}

export function getFullscreenElement(): Element | null {
  if (typeof document === 'undefined') return null;
  const doc = document as Document & { webkitFullscreenElement?: Element | null };
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

/**
 * Detects browser-level fullscreen (such as F11) independently of the DOM Fullscreen API.
 */
export function isBrowserDisplayFullscreen(): boolean {
  if (typeof window === 'undefined') return false;
  if (getFullscreenElement()) return false;
  try {
    const mq = window.matchMedia?.('(display-mode: fullscreen)');
    if (mq && mq.media === '(display-mode: fullscreen)') {
      return mq.matches;
    }
  } catch {
    // Ignore matchMedia errors
  }
  return false;
}

export function subscribeBrowserFullscreenChange(
  listener: () => void
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  let mq: MediaQueryList | null = null;
  try {
    mq = window.matchMedia?.('(display-mode: fullscreen)') ?? null;
  } catch {
    mq = null;
  }
  mq?.addEventListener?.('change', listener);
  window.addEventListener('resize', listener);
  return () => {
    mq?.removeEventListener?.('change', listener);
    window.removeEventListener('resize', listener);
  };
}

export async function requestElementFullscreen(el: HTMLElement): Promise<boolean> {
  const target = el as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  if (typeof target.requestFullscreen === 'function') {
    await target.requestFullscreen();
    return true;
  }
  if (typeof target.webkitRequestFullscreen === 'function') {
    await Promise.resolve(target.webkitRequestFullscreen());
    return true;
  }
  return false;
}

export async function exitDocumentFullscreen(): Promise<void> {
  if (typeof document === 'undefined') return;
  const doc = document as Document & {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
    await doc.exitFullscreen();
    return;
  }
  if (
    doc.webkitFullscreenElement &&
    typeof doc.webkitExitFullscreen === 'function'
  ) {
    await Promise.resolve(doc.webkitExitFullscreen());
  }
}

export function subscribeFullscreenAndOrientationChange(
  listener: () => void
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => undefined;
  }
  document.addEventListener('fullscreenchange', listener);
  document.addEventListener('webkitfullscreenchange', listener);
  window.addEventListener('orientationchange', listener);
  return () => {
    document.removeEventListener('fullscreenchange', listener);
    document.removeEventListener('webkitfullscreenchange', listener);
    window.removeEventListener('orientationchange', listener);
  };
}

/**
 * Shallow prop comparator for reader engine views that ignores transient updates
 * to unrelated BookRecord fields (progress, readingSeconds, lastOpenedAt) while
 * checking book identity/title and all remaining props by reference.
 */
export function areReaderPropsEqual<
  P extends { bookRecord: { id: string; title: string } }
>(prev: P, next: P): boolean {
  if (
    prev.bookRecord.id !== next.bookRecord.id ||
    prev.bookRecord.title !== next.bookRecord.title
  ) {
    return false;
  }
  const prevKeys = Object.keys(prev) as Array<keyof P>;
  const nextKeys = Object.keys(next) as Array<keyof P>;
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (key === 'bookRecord') continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

