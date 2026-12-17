import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  EDGE_REVEAL_THRESHOLD_PX,
  IDLE_HIDE_DELAY_MS,
  createDirectionalScrollTracker,
  isTouchOrCompactDevice,
} from '../utils/readerGestures';

export interface ReadingUIState {
  immersive: boolean;
  topVisible: boolean;
  bottomVisible: boolean;
  settingsOpen: boolean;
  popupOpen: boolean;
}

export type ReadingUIAction =
  | { type: 'ENTER_IMMERSIVE'; keepTop?: boolean }
  | { type: 'EXIT_IMMERSIVE' }
  | { type: 'SHOW_TOP' }
  | { type: 'HIDE_TOP' }
  | { type: 'SHOW_BOTTOM' }
  | { type: 'HIDE_BOTTOM' }
  | { type: 'SHOW_BOTH' }
  | { type: 'HIDE_BOTH' }
  | { type: 'TOGGLE_BOTH' }
  | { type: 'TAP_TOGGLE_MOBILE' }
  | { type: 'SET_SETTINGS_OPEN'; open: boolean }
  | { type: 'SET_POPUP_OPEN'; open: boolean }
  | { type: 'IDLE_TIMEOUT'; keepTop: boolean; keepBottom: boolean };

export function readingUIReducer(
  state: ReadingUIState,
  action: ReadingUIAction
): ReadingUIState {
  switch (action.type) {
    case 'ENTER_IMMERSIVE':
      return {
        ...state,
        immersive: true,
        topVisible: Boolean(action.keepTop),
        bottomVisible: false,
      };
    case 'EXIT_IMMERSIVE':
      return {
        ...state,
        immersive: false,
        topVisible: true,
        bottomVisible: true,
      };
    case 'SHOW_TOP':
      if (!state.immersive || state.topVisible) return state;
      return { ...state, topVisible: true };
    case 'HIDE_TOP':
      if (!state.immersive || !state.topVisible) return state;
      return { ...state, topVisible: false };
    case 'SHOW_BOTTOM':
      if (!state.immersive || state.bottomVisible) return state;
      return { ...state, bottomVisible: true };
    case 'HIDE_BOTTOM':
      if (!state.immersive || !state.bottomVisible) return state;
      return { ...state, bottomVisible: false };
    case 'SHOW_BOTH':
      if (!state.immersive || (state.topVisible && state.bottomVisible)) {
        return state;
      }
      return { ...state, topVisible: true, bottomVisible: true };
    case 'HIDE_BOTH':
      if (!state.immersive || (!state.topVisible && !state.bottomVisible)) {
        return state;
      }
      return { ...state, topVisible: false, bottomVisible: false };
    case 'TOGGLE_BOTH':
      if (!state.immersive) {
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
      if (!state.immersive) return state;
      if (state.topVisible || state.bottomVisible) {
        return { ...state, topVisible: false, bottomVisible: false };
      }
      return { ...state, topVisible: true, bottomVisible: true };
    case 'SET_SETTINGS_OPEN':
      if (state.settingsOpen === action.open) return state;
      return {
        ...state,
        settingsOpen: action.open,
        topVisible: action.open && state.immersive ? true : state.topVisible,
      };
    case 'SET_POPUP_OPEN':
      if (state.popupOpen === action.open) return state;
      return { ...state, popupOpen: action.open };
    case 'IDLE_TIMEOUT': {
      if (!state.immersive || state.settingsOpen || state.popupOpen) {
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
  settingsOpen?: boolean;
  popupOpen?: boolean;
  sidebarOpen?: boolean;
  idleDelayMs?: number;
}

export function useImmersiveReaderUI({
  initialImmersive = false,
  settingsOpen = false,
  popupOpen = false,
  sidebarOpen = false,
  idleDelayMs = IDLE_HIDE_DELAY_MS,
}: UseImmersiveReaderUIOptions = {}) {
  const [state, dispatch] = useReducer(readingUIReducer, {
    immersive: initialImmersive,
    topVisible: !initialImmersive,
    bottomVisible: !initialImmersive,
    settingsOpen,
    popupOpen: popupOpen || sidebarOpen,
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;

  const topHoveredRef = useRef(false);
  const bottomHoveredRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const scrollTrackerRef = useRef(createDirectionalScrollTracker());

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
      !cur.immersive ||
      (!cur.topVisible && !cur.bottomVisible) ||
      cur.settingsOpen ||
      cur.popupOpen
    ) {
      return;
    }

    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      dispatch({
        type: 'IDLE_TIMEOUT',
        keepTop: topHoveredRef.current,
        keepBottom: bottomHoveredRef.current,
      });
    }, idleDelayMs);
  }, [clearIdleTimer, idleDelayMs]);

  useEffect(() => {
    dispatch({ type: 'SET_SETTINGS_OPEN', open: settingsOpen });
  }, [settingsOpen]);

  useEffect(() => {
    dispatch({ type: 'SET_POPUP_OPEN', open: popupOpen || sidebarOpen });
  }, [popupOpen, sidebarOpen]);

  useEffect(() => {
    if (sidebarOpen && state.immersive) {
      dispatch({ type: 'SHOW_TOP' });
    }
  }, [sidebarOpen, state.immersive]);

  useEffect(() => {
    scheduleIdleTimer();
    return clearIdleTimer;
  }, [
    state.immersive,
    state.topVisible,
    state.bottomVisible,
    state.settingsOpen,
    state.popupOpen,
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
    dispatch({ type: 'TOGGLE_BOTH' });
  }, []);

  const handleTapReadingSurface = useCallback(() => {
    const cur = stateRef.current;
    if (!cur.immersive || cur.settingsOpen || cur.popupOpen) return;
    topHoveredRef.current = false;
    bottomHoveredRef.current = false;
    dispatch({ type: 'TAP_TOGGLE_MOBILE' });
  }, []);

  const handlePointerEdgeMove = useCallback(
    (
      clientY: number,
      containerBounds: { top: number; bottom: number },
      pointerType?: string
    ) => {
      if (isTouchOrCompactDevice(pointerType)) return;
      const cur = stateRef.current;
      if (!cur.immersive || cur.settingsOpen || cur.popupOpen) return;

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
      if (!cur.immersive || cur.settingsOpen || cur.popupOpen) {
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
    clearIdleTimer,
  };
}
