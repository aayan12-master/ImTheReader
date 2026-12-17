import { describe, expect, it } from 'vitest';
import {
  readingUIReducer,
  type ReadingUIState,
} from '../useImmersiveReaderUI';
import {
  createDirectionalScrollTracker,
  isPointInsideActiveSelection,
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
