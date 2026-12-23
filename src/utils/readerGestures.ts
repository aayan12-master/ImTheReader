/**
 * Shared gesture, tap, and directional-scroll helpers for reader views.
 */

export const EDGE_REVEAL_THRESHOLD_PX = 32;
export const IDLE_HIDE_DELAY_MS = 2800;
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
  tolerancePx = 2,
  belowTolerancePx = tolerancePx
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
        clientY <= r.bottom + belowTolerancePx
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
  let axisLock: 'none' | 'x' | 'y' = 'none';

  const reset = () => {
    active = false;
    hadSelectionOnStart = false;
    blockedMultiTouch = false;
    axisLock = 'none';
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
      if (axisLock === 'none') {
        const absX = Math.abs(x - startX);
        const absY = Math.abs(y - startY);
        if (Math.max(absX, absY) >= 12) {
          if (absY > absX) {
            axisLock = 'y';
          } else if (absX >= absY * SWIPE_HORIZONTAL_RATIO) {
            axisLock = 'x';
          }
        }
      }
    },
    markMultiTouch() {
      active = false;
      blockedMultiTouch = true;
    },
    consumeSwipe(x, y, selection, enabled, nowMs = Date.now()) {
      if (!active || blockedMultiTouch || axisLock === 'y') {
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
  let lastActivityAt = 0;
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
      const now = Date.now();
      // Recover cleanly if a browser ever dropped a previous pointercancel/touchend
      if (streamKind === 'none' && now - lastActivityAt > 1200) {
        downPointerIds.clear();
      }
      lastActivityAt = now;
      const pid = e.pointerId ?? 0;
      downPointerIds.add(pid);
      if (downPointerIds.size > 1) {
        tracker.markMultiTouch();
        return;
      }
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
      lastActivityAt = lastTouchSeenAt;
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

const BLOCK_TAG_RE =
  /^(P|DIV|LI|BLOCKQUOTE|PRE|SECTION|ARTICLE|HEADER|FOOTER|H[1-6]|DT|DD|TD|TH|CAPTION)$/i;

function getEnclosingBlock(node: Node | null): Element | null {
  let el = node instanceof Element ? node : node?.parentElement ?? null;
  while (el && el.tagName !== 'BODY') {
    if (BLOCK_TAG_RE.test(el.tagName)) return el;
    el = el.parentElement;
  }
  return el;
}

interface TextSliceEntry {
  node: Text;
  start: number;
  end: number;
  block: Element | null;
}

function collectNonWhitespaceTextSlices(
  rootEl: Element,
  range: Range,
  doc: Document
): TextSliceEntry[] {
  const slices: TextSliceEntry[] = [];
  const walker = doc.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;

  while (node) {
    const len = node.textContent?.length ?? 0;
    if (len > 0) {
      let cmpEnd = 1;
      let cmpStart = -1;
      try {
        cmpEnd = range.comparePoint(node, len);
        cmpStart = range.comparePoint(node, 0);
      } catch {
        node = walker.nextNode() as Text | null;
        continue;
      }

      // Strictly before start
      if (cmpEnd < 0 && node !== range.startContainer) {
        node = walker.nextNode() as Text | null;
        continue;
      }
      // Strictly after end
      if (cmpStart > 0 && node !== range.endContainer) {
        break;
      }

      const rawStart =
        node === range.startContainer
          ? Math.max(0, Math.min(len, range.startOffset))
          : cmpStart >= 0
          ? 0
          : len;
      const rawEnd =
        node === range.endContainer
          ? Math.max(0, Math.min(len, range.endOffset))
          : cmpEnd <= 0
          ? len
          : 0;

      if (rawEnd > rawStart) {
        const subText = node.textContent!.slice(rawStart, rawEnd);
        if (/\S/.test(subText)) {
          slices.push({
            node,
            start: rawStart,
            end: rawEnd,
            block: getEnclosingBlock(node),
          });
        }
      }
    }
    node = walker.nextNode() as Text | null;
  }

  // Trim leading whitespace at selection start and after block breaks/newlines,
  // and trailing whitespace at selection end and before block breaks/newlines.
  const out: TextSliceEntry[] = [];
  for (let i = 0; i < slices.length; i++) {
    const entry = slices[i];
    const prevBlock = i > 0 ? slices[i - 1].block : null;
    const nextBlock = i < slices.length - 1 ? slices[i + 1].block : null;
    const full = entry.node.textContent ?? '';
    let s = entry.start;
    let e = entry.end;

    const rawSlice = full.slice(s, e);
    if (i === 0 || entry.block !== prevBlock || /^[\r\n]/.test(rawSlice)) {
      const leadMatch = rawSlice.match(/^\s+/);
      if (leadMatch) {
        s += leadMatch[0].length;
      }
    }

    if (e > s) {
      const midSlice = full.slice(s, e);
      if (
        i === slices.length - 1 ||
        entry.block !== nextBlock ||
        /[\r\n]\s*$/.test(midSlice)
      ) {
        const trailMatch = midSlice.match(/\s+$/);
        if (trailMatch) {
          e -= trailMatch[0].length;
        }
      }
    }

    if (e > s && /\S/.test(full.slice(s, e))) {
      out.push({ node: entry.node, start: s, end: e, block: entry.block });
    }
  }

  return out;
}

/**
 * Returns a cloned Range whose start and end boundaries are trimmed of pure
 * leading/trailing whitespace without mutating the user's live DOM Selection.
 */
export function trimRangeEdges(
  range: Range,
  doc: Document = document
): Range {
  const rootEl =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement ?? doc.body;
  if (!rootEl) return range.cloneRange();

  const slices = collectNonWhitespaceTextSlices(rootEl, range, doc);
  if (slices.length === 0) return range.cloneRange();

  const first = slices[0];
  const last = slices[slices.length - 1];
  const cloned = doc.createRange();
  cloned.setStart(first.node, first.start);
  cloned.setEnd(last.node, last.end);
  return cloned;
}

/**
 * Extracts tight glyph-line client rects strictly from non-whitespace #text
 * slices inside `range`, eliminating inter-paragraph, margin, and line-break voids
 * across any script (Latin, Malayalam, complex combining sequences, multiline).
 */
export function extractTextNodeClientRects(
  rootEl: Element,
  range: Range,
  doc: Document = document
): DOMRect[] {
  const slices = collectNonWhitespaceTextSlices(rootEl, range, doc);
  const rawRects: DOMRect[] = [];

  for (const slice of slices) {
    const sub = doc.createRange();
    sub.setStart(slice.node, slice.start);
    sub.setEnd(slice.node, slice.end);
    for (const r of Array.from(sub.getClientRects())) {
      if (r.width > 0.75 && r.height > 0.75) {
        rawRects.push(r);
      }
    }
  }

  if (rawRects.length <= 1) return rawRects;

  // Merge contiguous horizontal runs on the same visual line (e.g. inline spans)
  // while never bridging across separate wrapped lines or empty whitespace gaps.
  const merged: DOMRect[] = [];
  for (const r of rawRects) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.top - r.top) <= 3 &&
      Math.abs(prev.bottom - r.bottom) <= 3 &&
      r.left <= prev.right + 2 &&
      r.right >= prev.left - 2
    ) {
      const nextLeft = Math.min(prev.left, r.left);
      const nextTop = Math.min(prev.top, r.top);
      const nextRight = Math.max(prev.right, r.right);
      const nextBottom = Math.max(prev.bottom, r.bottom);
      merged[merged.length - 1] = new DOMRect(
        nextLeft,
        nextTop,
        nextRight - nextLeft,
        nextBottom - nextTop
      );
    } else {
      merged.push(r);
    }
  }

  return merged;
}

