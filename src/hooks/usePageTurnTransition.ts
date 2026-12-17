import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  isReducedMotionActive,
  type PageTurnDirection,
} from '../utils/readerGestures';

export interface PageTurnState {
  dir: PageTurnDirection;
  seq: number;
}

const TURN_DURATION_MS = 295;

/**
 * Coordinates a calm, GPU-composited page-turn animation on a reading viewport
 * element without remounting iframes, PDF canvases, or text nodes.
 */
export function usePageTurnTransition(enabled: boolean) {
  const stageRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const seqRef = useRef(0);
  const [turnState, setTurnState] = useState<PageTurnState | null>(null);

  const clearTurn = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setTurnState(null);
    const el = stageRef.current;
    if (el) {
      el.classList.remove(
        'imthereader-page-turn-next',
        'imthereader-page-turn-prev'
      );
      delete el.dataset.pageTurn;
    }
  }, []);

  const triggerTurn = useCallback(
    (dir: PageTurnDirection) => {
      if (!enabled || isReducedMotionActive()) {
        clearTurn();
        return;
      }
      window.clearTimeout(timerRef.current);
      const nextSeq = ++seqRef.current;
      setTurnState({ dir, seq: nextSeq });
      timerRef.current = window.setTimeout(() => {
        if (seqRef.current === nextSeq) {
          clearTurn();
        }
      }, TURN_DURATION_MS);
    },
    [enabled, clearTurn]
  );

  useEffect(() => {
    if (!enabled) {
      clearTurn();
    }
  }, [enabled, clearTurn]);

  useEffect(() => {
    return () => {
      window.clearTimeout(timerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    el.classList.remove(
      'imthereader-page-turn-next',
      'imthereader-page-turn-prev'
    );
    if (!turnState || !enabled || isReducedMotionActive()) {
      delete el.dataset.pageTurn;
      return;
    }
    // Restart keyframe cleanly when rapid turns fire back-to-back
    void el.offsetWidth;
    el.dataset.pageTurn = turnState.dir;
    el.dataset.pageTurnSeq = String(turnState.seq);
    el.classList.add(
      turnState.dir === 'next'
        ? 'imthereader-page-turn-next'
        : 'imthereader-page-turn-prev'
    );
  }, [turnState, enabled]);

  return { stageRef, turnState, triggerTurn, clearTurn };
}
