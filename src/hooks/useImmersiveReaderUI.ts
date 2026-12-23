import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  EDGE_REVEAL_THRESHOLD_PX,
  IDLE_HIDE_DELAY_MS,
  createDirectionalScrollTracker,
  isTouchOrCompactDevice,
} from '../utils/readerGestures';

export interface ReadingUIState {
  immersive: boolean;
  autoHide?: boolean;
  topVisible: boolean;
  bottomVisible: boolean;
  settingsOpen: boolean;
  popupOpen: boolean;
  selecting?: boolean;
}

export type ReadingUIAction =
  | { type: 'ENTER_IMMERSIVE'; keepTop?: boolean }
  | { type: 'EXIT_IMMERSIVE' }
  | { type: 'SET_AUTO_HIDE'; enabled: boolean }
  | { type: 'SHOW_TOP' }
  | { type: 'HIDE_TOP' }
  | { type: 'SHOW_BOTTOM' }
  | { type: 'HIDE_BOTTOM' }
  | { type: 'SHOW_BOTH' }
  | { type: 'HIDE_BOTH' }
  | { type: 'TOGGLE_BOTH' }
  | { type: 'TAP_TOGGLE_MOBILE' }
  | { type: 'SET_SETTINGS_OPEN'; open: boolean }
  | { type: 'SET_POPUP_OPEN'; open: boolean; keepTop?: boolean }
  | { type: 'SET_SELECTING'; selecting: boolean }
  | { type: 'IDLE_TIMEOUT'; keepTop: boolean; keepBottom: boolean };

function canAutoHideChrome(state: ReadingUIState): boolean {
  return state.immersive || Boolean(state.autoHide);
}

export function readingUIReducer(
  state: ReadingUIState,
  action: ReadingUIAction
): ReadingUIState {
  const canHide = canAutoHideChrome(state);

  switch (action.type) {
    case 'ENTER_IMMERSIVE':
      return {
        ...state,
        immersive: true,
        topVisible: Boolean(action.keepTop) || state.settingsOpen || state.popupOpen,
        bottomVisible: false,
      };
    case 'EXIT_IMMERSIVE':
      return {
        ...state,
        immersive: false,
        topVisible: true,
        bottomVisible: true,
      };
    case 'SET_AUTO_HIDE':
      if (Boolean(state.autoHide) === action.enabled) return state;
      return {
        ...state,
        autoHide: action.enabled,
        topVisible:
          !action.enabled && !state.immersive ? true : state.topVisible,
        bottomVisible:
          !action.enabled && !state.immersive ? true : state.bottomVisible,
      };
    case 'SHOW_TOP':
      if (!canHide || state.topVisible) return state;
      return { ...state, topVisible: true };
    case 'HIDE_TOP':
      if (!canHide || !state.topVisible) return state;
      return { ...state, topVisible: false };
    case 'SHOW_BOTTOM':
      if (!canHide || state.bottomVisible) return state;
      return { ...state, bottomVisible: true };
    case 'HIDE_BOTTOM':
      if (!canHide || !state.bottomVisible) return state;
      return { ...state, bottomVisible: false };
    case 'SHOW_BOTH':
      if (!canHide || (state.topVisible && state.bottomVisible)) {
        return state;
      }
      return { ...state, topVisible: true, bottomVisible: true };
    case 'HIDE_BOTH':
      if (!canHide || (!state.topVisible && !state.bottomVisible)) {
        return state;
      }
      return { ...state, topVisible: false, bottomVisible: false };
    case 'TOGGLE_BOTH':
      if (!canHide) {
        return {
          ...state,
          immersive: true,
          topVisible: false,
          bottomVisible: false,
        };
      }
      if (state.topVisible || state.bottomVisible) {
        return { ...state, topVisible: false, bottomVisible: false };
      }
      return { ...state, topVisible: true, bottomVisible: true };
    case 'TAP_TOGGLE_MOBILE':
      if (!canHide) return state;
      if (state.topVisible || state.bottomVisible) {
        return { ...state, topVisible: false, bottomVisible: false };
      }
      return { ...state, topVisible: true, bottomVisible: true };
    case 'SET_SETTINGS_OPEN':
      if (state.settingsOpen === action.open) return state;
      return {
        ...state,
        settingsOpen: action.open,
        topVisible: action.open && canHide ? true : state.topVisible,
      };
    case 'SET_POPUP_OPEN':
      if (
        state.popupOpen === action.open &&
        (!action.keepTop || !canHide || state.topVisible)
      ) {
        return state;
      }
      return {
        ...state,
        popupOpen: action.open,
        topVisible:
          action.open && action.keepTop && canHide ? true : state.topVisible,
      };
    case 'SET_SELECTING':
      if (Boolean(state.selecting) === action.selecting) return state;
      return { ...state, selecting: action.selecting };
    case 'IDLE_TIMEOUT': {
      if (
        !canHide ||
        state.settingsOpen ||
        state.popupOpen ||
        state.selecting
      ) {
        return state;
      }
      const nextTop = action.keepTop ? state.topVisible : false;
      const nextBottom = action.keepBottom ? state.bottomVisible : false;
      if (nextTop === state.topVisible && nextBottom === state.bottomVisible) {
        return state;
      }
      return {
        ...state,
        topVisible: nextTop,
        bottomVisible: nextBottom,
      };
    }
  }
}

interface UseImmersiveReaderUIOptions {
  initialImmersive?: boolean;
  autoHideEnabled?: boolean;
  settingsOpen?: boolean;
  popupOpen?: boolean;
  sidebarOpen?: boolean;
  selecting?: boolean;
  idleDelayMs?: number;
}

const POINTER_MOVE_REVEAL_DELTA_PX = 6;

export function useImmersiveReaderUI({
  initialImmersive = false,
  autoHideEnabled = false,
  settingsOpen = false,
  popupOpen = false,
  sidebarOpen = false,
  selecting = false,
  idleDelayMs = IDLE_HIDE_DELAY_MS,
}: UseImmersiveReaderUIOptions = {}) {
  const [state, dispatch] = useReducer(readingUIReducer, {
    immersive: initialImmersive,
    autoHide: autoHideEnabled,
    topVisible: !initialImmersive,
    bottomVisible: !initialImmersive,
    settingsOpen,
    popupOpen: popupOpen || sidebarOpen,
    selecting,
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;

  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  const popupOpenRef = useRef(popupOpen);
  popupOpenRef.current = popupOpen;

  const selectingRef = useRef(selecting);
  selectingRef.current = selecting;

  const topHoveredRef = useRef(false);
  const bottomHoveredRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const scrollTrackerRef = useRef(createDirectionalScrollTracker());
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const scheduleIdleTimer = useCallback(() => {
    clearIdleTimer();
    const cur = stateRef.current;
    if (
      !canAutoHideChrome(cur) ||
      (!cur.topVisible && !cur.bottomVisible) ||
      cur.settingsOpen ||
      cur.popupOpen ||
      cur.selecting ||
      settingsOpenRef.current ||
      popupOpenRef.current ||
      sidebarOpenRef.current ||
      selectingRef.current
    ) {
      return;
    }

    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      if (
        settingsOpenRef.current ||
        popupOpenRef.current ||
        sidebarOpenRef.current ||
        selectingRef.current
      ) {
        return;
      }
      dispatch({
        type: 'IDLE_TIMEOUT',
        keepTop: topHoveredRef.current,
        keepBottom: bottomHoveredRef.current,
      });
    }, idleDelayMs);
  }, [clearIdleTimer, idleDelayMs]);

  useEffect(() => {
    dispatch({ type: 'SET_AUTO_HIDE', enabled: autoHideEnabled });
  }, [autoHideEnabled]);

  useEffect(() => {
    dispatch({ type: 'SET_SETTINGS_OPEN', open: settingsOpen });
  }, [settingsOpen]);

  useEffect(() => {
    dispatch({
      type: 'SET_POPUP_OPEN',
      open: popupOpen || sidebarOpen,
      keepTop: sidebarOpen,
    });
  }, [popupOpen, sidebarOpen]);

  useEffect(() => {
    dispatch({ type: 'SET_SELECTING', selecting });
  }, [selecting]);

  useEffect(() => {
    scheduleIdleTimer();
    return clearIdleTimer;
  }, [
    state.immersive,
    state.autoHide,
    state.topVisible,
    state.bottomVisible,
    state.settingsOpen,
    state.popupOpen,
    state.selecting,
    scheduleIdleTimer,
    clearIdleTimer,
  ]);

  const enterImmersive = useCallback(() => {
    topHoveredRef.current = false;
    bottomHoveredRef.current = false;
    scrollTrackerRef.current.reset();
    dispatch({ type: 'ENTER_IMMERSIVE', keepTop: sidebarOpenRef.current });
  }, []);

  const exitImmersive = useCallback(() => {
    topHoveredRef.current = false;
    bottomHoveredRef.current = false;
    scrollTrackerRef.current.reset();
    clearIdleTimer();
    dispatch({ type: 'EXIT_IMMERSIVE' });
  }, [clearIdleTimer]);

  const showBoth = useCallback(() => {
    dispatch({ type: 'SHOW_BOTH' });
    scheduleIdleTimer();
  }, [scheduleIdleTimer]);

  const toggleToolbars = useCallback(() => {
    topHoveredRef.current = false;
    bottomHoveredRef.current = false;
    dispatch({ type: 'TOGGLE_BOTH' });
  }, []);

  const handleTapReadingSurface = useCallback(
    (pointerType?: string) => {
      const cur = stateRef.current;
      if (
        !canAutoHideChrome(cur) ||
        cur.settingsOpen ||
        cur.popupOpen ||
        cur.selecting
      ) {
        return;
      }
      topHoveredRef.current = false;
      bottomHoveredRef.current = false;
      if (cur.immersive || isTouchOrCompactDevice(pointerType)) {
        dispatch({ type: 'TAP_TOGGLE_MOBILE' });
        return;
      }
      if (!cur.topVisible || !cur.bottomVisible) {
        dispatch({ type: 'SHOW_BOTH' });
      }
      scheduleIdleTimer();
    },
    [scheduleIdleTimer]
  );

  const handlePointerEdgeMove = useCallback(
    (
      clientY: number,
      containerBounds: { top: number; bottom: number },
      pointerType?: string,
      clientX?: number
    ) => {
      if (isTouchOrCompactDevice(pointerType)) return;
      const cur = stateRef.current;
      if (
        !canAutoHideChrome(cur) ||
        cur.settingsOpen ||
        cur.popupOpen ||
        cur.selecting
      ) {
        return;
      }

      const prevPos = lastMousePosRef.current;
      const nextX = clientX ?? prevPos?.x ?? 0;
      const movedEnough =
        !prevPos ||
        Math.abs(nextX - prevPos.x) >= POINTER_MOVE_REVEAL_DELTA_PX ||
        Math.abs(clientY - prevPos.y) >= POINTER_MOVE_REVEAL_DELTA_PX;
      lastMousePosRef.current = { x: nextX, y: clientY };

      if (!cur.immersive && cur.autoHide) {
        if (movedEnough) {
          if (!cur.topVisible || !cur.bottomVisible) {
            dispatch({ type: 'SHOW_BOTH' });
          } else {
            scheduleIdleTimer();
          }
        }
        return;
      }

      if (clientY <= containerBounds.top + EDGE_REVEAL_THRESHOLD_PX) {
        if (!cur.topVisible) {
          dispatch({ type: 'SHOW_TOP' });
        } else {
          scheduleIdleTimer();
        }
      } else if (clientY >= containerBounds.bottom - EDGE_REVEAL_THRESHOLD_PX) {
        if (!cur.bottomVisible) {
          dispatch({ type: 'SHOW_BOTTOM' });
        } else {
          scheduleIdleTimer();
        }
      }
    },
    [scheduleIdleTimer]
  );

  const setToolbarHovered = useCallback(
    (bar: 'top' | 'bottom', hovered: boolean) => {
      const effectiveHover = hovered && !isTouchOrCompactDevice();
      if (bar === 'top') topHoveredRef.current = effectiveHover;
      else bottomHoveredRef.current = effectiveHover;

      scheduleIdleTimer();
    },
    [scheduleIdleTimer]
  );

  const handleScrollActivity = useCallback(
    (scrollTop: number, clientHeight: number, scrollHeight: number) => {
      const cur = stateRef.current;
      if (
        !canAutoHideChrome(cur) ||
        cur.settingsOpen ||
        cur.popupOpen ||
        cur.selecting
      ) {
        scrollTrackerRef.current.reset(scrollTop);
        return;
      }

      const intent = scrollTrackerRef.current.processScroll(
        scrollTop,
        clientHeight,
        scrollHeight
      );
      if (!intent) return;

      if (intent === 'hide') {
        if (
          (cur.topVisible || cur.bottomVisible) &&
          !topHoveredRef.current &&
          !bottomHoveredRef.current
        ) {
          dispatch({ type: 'HIDE_BOTH' });
        }
      } else if (intent === 'reveal') {
        if (isTouchOrCompactDevice() && (!cur.topVisible || !cur.bottomVisible)) {
          dispatch({ type: 'SHOW_BOTH' });
        }
      }
    },
    []
  );

  return {
    ui: state,
    enterImmersive,
    exitImmersive,
    showBoth,
    toggleToolbars,
    handleTapReadingSurface,
    handlePointerEdgeMove,
    setToolbarHovered,
    resetIdleTimer: scheduleIdleTimer,
    handleScrollActivity,
  };
}
