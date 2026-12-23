import { describe, expect, it } from 'vitest';
import {
  readingUIReducer,
  type ReadingUIState,
} from '../useImmersiveReaderUI';
import {
  createDirectionalScrollTracker,
  createUnifiedSwipeController,
  isPointInsideActiveSelection,
  type PageTurnDirection,
} from '../../utils/readerGestures';

const baseImmersive: ReadingUIState = {
  immersive: true,
  topVisible: false,
  bottomVisible: false,
  settingsOpen: false,
  popupOpen: false,
};

describe('Immersive Reader UI Reducer', () => {
  it('enters and exits immersive mode cleanly', () => {
    const normal: ReadingUIState = {
      immersive: false,
      topVisible: true,
      bottomVisible: true,
      settingsOpen: false,
      popupOpen: false,
    };

    const entered = readingUIReducer(normal, { type: 'ENTER_IMMERSIVE' });
    expect(entered.immersive).toBe(true);
    expect(entered.topVisible).toBe(false);
    expect(entered.bottomVisible).toBe(false);

    const exited = readingUIReducer(entered, { type: 'EXIT_IMMERSIVE' });
    expect(exited.immersive).toBe(false);
    expect(exited.topVisible).toBe(true);
    expect(exited.bottomVisible).toBe(true);

    const enteredWithSidebar = readingUIReducer(normal, {
      type: 'ENTER_IMMERSIVE',
      keepTop: true,
    });
    expect(enteredWithSidebar.immersive).toBe(true);
    expect(enteredWithSidebar.topVisible).toBe(true);
    expect(enteredWithSidebar.bottomVisible).toBe(false);
  });

  it('controls top and bottom toolbars independently', () => {
    const topOnly = readingUIReducer(baseImmersive, { type: 'SHOW_TOP' });
    expect(topOnly.topVisible).toBe(true);
    expect(topOnly.bottomVisible).toBe(false);

    const bothFromEdge = readingUIReducer(topOnly, { type: 'SHOW_BOTTOM' });
    expect(bothFromEdge.topVisible).toBe(true);
    expect(bothFromEdge.bottomVisible).toBe(true);

    const hideTop = readingUIReducer(bothFromEdge, { type: 'HIDE_TOP' });
    expect(hideTop.topVisible).toBe(false);
    expect(hideTop.bottomVisible).toBe(true);
  });

  it('blocks idle auto-hide while settings or popups are open or hovered', () => {
    const withSettings: ReadingUIState = {
      ...baseImmersive,
      topVisible: true,
      bottomVisible: true,
      settingsOpen: true,
    };
    expect(
      readingUIReducer(withSettings, {
        type: 'IDLE_TIMEOUT',
        keepTop: false,
        keepBottom: false,
      })
    ).toEqual(withSettings);

    const withHover: ReadingUIState = {
      ...baseImmersive,
      topVisible: true,
      bottomVisible: true,
    };
    const timedOut = readingUIReducer(withHover, {
      type: 'IDLE_TIMEOUT',
      keepTop: true,
      keepBottom: false,
    });
    expect(timedOut.topVisible).toBe(true);
    expect(timedOut.bottomVisible).toBe(false);
  });

  it('toggles both toolbars via keyboard shortcut or mobile tap', () => {
    const shown = readingUIReducer(baseImmersive, {
      type: 'TAP_TOGGLE_MOBILE',
    });
    expect(shown.topVisible).toBe(true);
    expect(shown.bottomVisible).toBe(true);

    const hidden = readingUIReducer(shown, { type: 'TAP_TOGGLE_MOBILE' });
    expect(hidden.topVisible).toBe(false);
    expect(hidden.bottomVisible).toBe(false);

    const toggledFromNormal = readingUIReducer(
      {
        immersive: false,
        topVisible: true,
        bottomVisible: true,
        settingsOpen: false,
        popupOpen: false,
      },
      { type: 'TOGGLE_BOTH' }
    );
    expect(toggledFromNormal.immersive).toBe(true);
    expect(toggledFromNormal.topVisible).toBe(false);
    expect(toggledFromNormal.bottomVisible).toBe(false);
  });

  it('auto-hides and reveals toolbars in normal reading mode without forcing immersive mode', () => {
    const autoHideNormal: ReadingUIState = {
      immersive: false,
      autoHide: true,
      topVisible: true,
      bottomVisible: true,
      settingsOpen: false,
      popupOpen: false,
      selecting: false,
    };

    const timedOut = readingUIReducer(autoHideNormal, {
      type: 'IDLE_TIMEOUT',
      keepTop: false,
      keepBottom: false,
    });
    expect(timedOut.immersive).toBe(false);
    expect(timedOut.topVisible).toBe(false);
    expect(timedOut.bottomVisible).toBe(false);

    const revealed = readingUIReducer(timedOut, { type: 'SHOW_BOTH' });
    expect(revealed.immersive).toBe(false);
    expect(revealed.topVisible).toBe(true);
    expect(revealed.bottomVisible).toBe(true);

    const toggledOff = readingUIReducer(revealed, { type: 'TOGGLE_BOTH' });
    expect(toggledOff.immersive).toBe(false);
    expect(toggledOff.topVisible).toBe(false);
    expect(toggledOff.bottomVisible).toBe(false);

    const disabledAutoHide = readingUIReducer(toggledOff, {
      type: 'SET_AUTO_HIDE',
      enabled: false,
    });
    expect(disabledAutoHide.autoHide).toBe(false);
    expect(disabledAutoHide.topVisible).toBe(true);
    expect(disabledAutoHide.bottomVisible).toBe(true);
  });

  it('blocks idle auto-hide while text selection or popup/sidebar is active', () => {
    const baseAutoHide: ReadingUIState = {
      immersive: false,
      autoHide: true,
      topVisible: true,
      bottomVisible: true,
      settingsOpen: false,
      popupOpen: false,
      selecting: false,
    };

    const whileSelecting = readingUIReducer(baseAutoHide, {
      type: 'SET_SELECTING',
      selecting: true,
    });
    expect(
      readingUIReducer(whileSelecting, {
        type: 'IDLE_TIMEOUT',
        keepTop: false,
        keepBottom: false,
      })
    ).toEqual(whileSelecting);

    const whilePopup = readingUIReducer(baseAutoHide, {
      type: 'SET_POPUP_OPEN',
      open: true,
    });
    expect(
      readingUIReducer(whilePopup, {
        type: 'IDLE_TIMEOUT',
        keepTop: false,
        keepBottom: false,
      })
    ).toEqual(whilePopup);

    const hiddenImmersive: ReadingUIState = {
      ...baseImmersive,
      topVisible: false,
      bottomVisible: false,
    };
    const openedSidebar = readingUIReducer(hiddenImmersive, {
      type: 'SET_POPUP_OPEN',
      open: true,
      keepTop: true,
    });
    expect(openedSidebar.popupOpen).toBe(true);
    expect(openedSidebar.topVisible).toBe(true);
  });
});

describe('Directional Scroll Tracker', () => {
  it('hides on intentional scroll down, reveals on large scroll up, and ignores micro-jitter', () => {
    const tracker = createDirectionalScrollTracker();
    // Initialize inside scrollable body
    expect(tracker.processScroll(100, 600, 2000)).toBeNull();
    // Tiny jitter < threshold
    expect(tracker.processScroll(108, 600, 2000)).toBeNull();
    // Crosses >= 20px downward threshold
    expect(tracker.processScroll(125, 600, 2000)).toBe('hide');
    // Tiny upward jitter < 48px
    expect(tracker.processScroll(110, 600, 2000)).toBeNull();
    // Crosses >= 48px upward threshold
    expect(tracker.processScroll(60, 600, 2000)).toBe('reveal');
  });
});

describe('Active selection hit-testing', () => {
  const makeSelection = (
    text: string,
    rects: Array<{ left: number; right: number; top: number; bottom: number; width: number; height: number }>,
    isCollapsed = false
  ): Selection =>
    ({
      isCollapsed,
      rangeCount: rects.length > 0 ? 1 : 0,
      toString: () => text,
      getRangeAt: () =>
        ({
          getClientRects: () => rects,
        }) as unknown as Range,
    }) as unknown as Selection;

  it('matches coordinates inside selection rects and rejects outside coordinates', () => {
    const sel = makeSelection('quiet morning', [
      { left: 120, right: 260, top: 200, bottom: 224, width: 140, height: 24 },
    ]);

    expect(isPointInsideActiveSelection(sel, 180, 212, 2)).toBe(true);
    expect(isPointInsideActiveSelection(sel, 118, 200, 2)).toBe(true);
    expect(isPointInsideActiveSelection(sel, 80, 212, 2)).toBe(false);
    expect(isPointInsideActiveSelection(sel, 180, 240, 2)).toBe(false);
    expect(isPointInsideActiveSelection(sel, 180, 230, 8)).toBe(true);
  });

  it('returns false for collapsed, whitespace-only, or null selections', () => {
    expect(isPointInsideActiveSelection(null, 100, 100)).toBe(false);
    expect(
      isPointInsideActiveSelection(
        makeSelection('', [{ left: 0, right: 500, top: 0, bottom: 500, width: 500, height: 500 }], true),
        100,
        100
      )
    ).toBe(false);
    expect(
      isPointInsideActiveSelection(
        makeSelection('   ', [{ left: 0, right: 500, top: 0, bottom: 500, width: 500, height: 500 }]),
        100,
        100
      )
    ).toBe(false);
  });
});

describe('Unified Mobile Swipe Controller', () => {
  it('keeps TouchEvent swipe working if pointercancel fires mid-drag and ignores multi-touch pinch', () => {
    const turns: PageTurnDirection[] = [];
    const ctrl = createUnifiedSwipeController({
      isEnabled: () => true,
      getSelection: () => null,
      onSwipe: (d) => turns.push(d),
    });

    // Simulate mobile browser firing pointerdown + touchstart -> pointercancel -> touchmove -> touchend
    ctrl.onPointerDown({ clientX: 280, clientY: 320, pointerType: 'touch', isPrimary: true, target: null });
    ctrl.onTouchStart({ touches: [{ clientX: 280, clientY: 320 },] as unknown as TouchList, target: null });
    ctrl.onPointerCancel();
    ctrl.onTouchMove({ touches: [{ clientX: 160, clientY: 324 }] as unknown as TouchList });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 160, clientY: 324 }] as unknown as TouchList,
    });
    expect(turns).toEqual(['next']);

    // Two-finger pinch must NOT turn pages even if ended sequentially
    ctrl.onTouchStart({
      touches: [
        { clientX: 150, clientY: 300 },
        { clientX: 240, clientY: 300 },
      ] as unknown as TouchList,
      target: null,
    });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 280, clientY: 300 }] as unknown as TouchList,
    });
    expect(turns).toEqual(['next']);
  });

  it('rejects vertical scrolls and deduplicates back-to-back pointerup and touchend', () => {
    const turns: PageTurnDirection[] = [];
    const ctrl = createUnifiedSwipeController({
      isEnabled: () => true,
      getSelection: () => null,
      onSwipe: (d) => turns.push(d),
    });

    // Vertical scroll must be ignored
    ctrl.onTouchStart({ touches: [{ clientX: 200, clientY: 400 }] as unknown as TouchList, target: null });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 225, clientY: 220 }] as unknown as TouchList,
    });
    expect(turns).toEqual([]);

    // Pointer-only horizontal swipe triggers prev once cleanly
    ctrl.onPointerDown({ clientX: 100, clientY: 300, pointerType: 'touch', isPrimary: true, target: null });
    ctrl.onPointerUp({ clientX: 220, clientY: 305, pointerType: 'touch' });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 220, clientY: 305 }] as unknown as TouchList,
    });
    expect(turns).toEqual(['prev']);
  });

  it('supports synthetic PointerEvents (isPrimary: false) while rejecting 2-pointerId pinch', () => {
    const turns: PageTurnDirection[] = [];
    const ctrl = createUnifiedSwipeController({
      isEnabled: () => true,
      getSelection: () => null,
      onSwipe: (d) => turns.push(d),
    });

    // Synthetic PointerEvent defaults isPrimary to false when omitted
    ctrl.onPointerDown({ clientX: 280, clientY: 300, pointerType: 'touch', isPrimary: false, pointerId: 0, target: null });
    ctrl.onPointerMove({ clientX: 180, clientY: 302, pointerType: 'touch', isPrimary: false, pointerId: 0 });
    ctrl.onPointerUp({ clientX: 140, clientY: 304, pointerType: 'touch', pointerId: 0 });
    expect(turns).toEqual(['next']);

    // Multi-pointer pinch using distinct pointerIds must be rejected
    ctrl.onPointerDown({ clientX: 100, clientY: 300, pointerType: 'touch', isPrimary: true, pointerId: 1, target: null });
    ctrl.onPointerDown({ clientX: 220, clientY: 300, pointerType: 'touch', isPrimary: false, pointerId: 2, target: null });
    ctrl.onPointerUp({ clientX: 260, clientY: 300, pointerType: 'touch', pointerId: 2 });
    ctrl.onPointerUp({ clientX: 250, clientY: 300, pointerType: 'touch', pointerId: 1 });
    expect(turns).toEqual(['next']);
  });

  it('locks vertical scroll intent even if the drag curves horizontally at the end', () => {
    const turns: PageTurnDirection[] = [];
    const ctrl = createUnifiedSwipeController({
      isEnabled: () => true,
      getSelection: () => null,
      onSwipe: (d) => turns.push(d),
    });

    // Starts moving vertically (dy = -40, dx = 2) -> locks y axis, then curves far left (dx = -120, dy = -80)
    ctrl.onTouchStart({ touches: [{ clientX: 200, clientY: 500 }] as unknown as TouchList, target: null });
    ctrl.onTouchMove({ touches: [{ clientX: 202, clientY: 460 }] as unknown as TouchList });
    ctrl.onTouchMove({ touches: [{ clientX: 80, clientY: 420 }] as unknown as TouchList });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 80, clientY: 420 }] as unknown as TouchList,
    });
    expect(turns).toEqual([]);

    // Genuine horizontal swipe still works immediately afterward
    ctrl.onTouchStart({ touches: [{ clientX: 300, clientY: 400 }] as unknown as TouchList, target: null });
    ctrl.onTouchMove({ touches: [{ clientX: 240, clientY: 402 }] as unknown as TouchList });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 180, clientY: 404 }] as unknown as TouchList,
    });
    expect(turns).toEqual(['next']);
  });

  it('deduplicates combined pointerdown+touchstart+touchend+pointerup and tracks pointercancel per pointerId', () => {
    const turns: PageTurnDirection[] = [];
    const ctrl = createUnifiedSwipeController({
      isEnabled: () => true,
      getSelection: () => null,
      onSwipe: (d) => turns.push(d),
    });

    ctrl.onPointerDown({ clientX: 280, clientY: 320, pointerType: 'touch', pointerId: 7, isPrimary: true, target: null });
    ctrl.onTouchStart({ touches: [{ clientX: 280, clientY: 320 }] as unknown as TouchList, target: null });
    ctrl.onTouchMove({ touches: [{ clientX: 150, clientY: 322 }] as unknown as TouchList });
    ctrl.onTouchEnd({
      touches: [] as unknown as TouchList,
      changedTouches: [{ clientX: 150, clientY: 322 }] as unknown as TouchList,
    });
    ctrl.onPointerUp({ clientX: 150, clientY: 322, pointerType: 'touch', pointerId: 7 });
    expect(turns).toEqual(['next']);

    // Two pointers down, cancel pointer 2, release pointer 1 -> multi-touch still blocks accidental turn
    ctrl.onPointerDown({ clientX: 280, clientY: 300, pointerType: 'touch', pointerId: 10, target: null });
    ctrl.onPointerDown({ clientX: 180, clientY: 300, pointerType: 'touch', pointerId: 11, target: null });
    ctrl.onPointerCancel({ pointerId: 11 });
    ctrl.onPointerUp({ clientX: 140, clientY: 300, pointerType: 'touch', pointerId: 10 });
    expect(turns).toEqual(['next']);
  });
});
