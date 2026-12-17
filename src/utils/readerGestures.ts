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
  consumeSwipe: (
    x: number,
    y: number,
    selection: Selection | null,
    enabled: boolean,
    nowMs?: number
  ) => PageTurnDirection | null;
  reset: () => void;
}

const SWIPE_MIN_DISTANCE_PX = 52;
const SWIPE_STRONG_DISTANCE_PX = 84;
const SWIPE_MAX_DURATION_MS = 650;
const SWIPE_HORIZONTAL_RATIO = 1.45;

/**
 * Tracks horizontal touch swipes for mobile/tablet page turns without interfering
 * with vertical scrolling or text selection handles.
 */
export function createSwipeTracker(): SwipeTracker {
  let active = false;
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let hadSelectionOnStart = false;

  const reset = () => {
    active = false;
    hadSelectionOnStart = false;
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
            'input, textarea, select, button, a, [role="dialog"], [data-reader-panel], [data-highlight-popover], .textLayer.selecting'
          )
        ) {
          return;
        }
      }
      active = true;
      startX = x;
      startY = y;
      startTime = nowMs;
    },
    consumeSwipe(x, y, selection, enabled, nowMs = Date.now()) {
      if (!active) return null;
      const elapsed = nowMs - startTime;
      const wasSelecting = hadSelectionOnStart;
      reset();

      if (!enabled || wasSelecting) return null;
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        return null;
      }

      const dx = x - startX;
      const dy = y - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (absX < SWIPE_MIN_DISTANCE_PX) return null;
      if (absX < absY * SWIPE_HORIZONTAL_RATIO) return null;
      if (elapsed > SWIPE_MAX_DURATION_MS && absX < SWIPE_STRONG_DISTANCE_PX) {
        return null;
      }

      return dx < 0 ? 'next' : 'prev';
    },
    reset,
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

