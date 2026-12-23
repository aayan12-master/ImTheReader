import { useCallback, useEffect, useRef } from 'react';
import {
  isReducedMotionActive,
  type PageTurnDirection,
} from '../utils/readerGestures';

const TURN_DURATION_MS = 240;
const TURN_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * Coordinates a calm, GPU-composited page-turn animation on a reading viewport
 * using the Web Animations API with zero forced layout reflows, zero React
 * re-renders per turn, and zero DOM node remounts.
 */
export function usePageTurnTransition(enabled: boolean) {
  const stageRef = useRef<HTMLDivElement>(null);
  const creaseRef = useRef<HTMLDivElement>(null);
  const stageAnimRef = useRef<Animation | null>(null);
  const creaseAnimRef = useRef<Animation | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const seqRef = useRef(0);

  const clearTurn = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    stageAnimRef.current?.cancel();
    stageAnimRef.current = null;
    creaseAnimRef.current?.cancel();
    creaseAnimRef.current = null;

    const el = stageRef.current;
    if (el) {
      el.classList.remove(
        'imthereader-page-turn-next',
        'imthereader-page-turn-prev'
      );
      el.style.willChange = '';
      delete el.dataset.pageTurn;
    }

    const crease = creaseRef.current;
    if (crease) {
      crease.classList.remove(
        'imthereader-page-crease-next',
        'imthereader-page-crease-prev'
      );
      crease.style.willChange = '';
      crease.style.display = 'none';
      crease.style.opacity = '0';
    }
  }, []);

  const triggerTurn = useCallback(
    (dir: PageTurnDirection) => {
      if (!enabled || isReducedMotionActive()) {
        clearTurn();
        return;
      }

      const el = stageRef.current;
      if (!el) return;

      window.clearTimeout(timerRef.current);
      stageAnimRef.current?.cancel();
      stageAnimRef.current = null;
      creaseAnimRef.current?.cancel();
      creaseAnimRef.current = null;

      const nextSeq = ++seqRef.current;
      el.dataset.pageTurn = dir;
      el.dataset.pageTurnSeq = String(nextSeq);
      el.style.willChange = 'transform, opacity';

      const crease = creaseRef.current;
      if (crease) {
        crease.classList.remove(
          'imthereader-page-crease-next',
          'imthereader-page-crease-prev'
        );
        crease.classList.add(
          dir === 'next'
            ? 'imthereader-page-crease-next'
            : 'imthereader-page-crease-prev'
        );
        crease.style.display = 'block';
        crease.style.opacity = '';
        crease.style.willChange = 'transform, opacity';
      }

      const xOffset = dir === 'next' ? 18 : -18;
      if (typeof el.animate === 'function') {
        const stageAnim = el.animate(
          [
            { opacity: 0.88, transform: `translate3d(${xOffset}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: TURN_DURATION_MS,
            easing: TURN_EASING,
            fill: 'both',
          }
        );
        stageAnimRef.current = stageAnim;
        stageAnim.onfinish = () => {
          if (seqRef.current === nextSeq) {
            clearTurn();
          }
        };
      }

      if (crease && typeof crease.animate === 'function') {
        const fromPct = dir === 'next' ? '18%' : '-18%';
        const toPct = dir === 'next' ? '-12%' : '12%';
        creaseAnimRef.current = crease.animate(
          [
            { opacity: 0.24, transform: `translate3d(${fromPct}, 0, 0)` },
            { opacity: 0, transform: `translate3d(${toPct}, 0, 0)` },
          ],
          {
            duration: TURN_DURATION_MS,
            easing: TURN_EASING,
            fill: 'both',
          }
        );
      }

      timerRef.current = window.setTimeout(() => {
        if (seqRef.current === nextSeq) {
          clearTurn();
        }
      }, TURN_DURATION_MS + 60);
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
      stageAnimRef.current?.cancel();
      creaseAnimRef.current?.cancel();
    };
  }, []);

  return { stageRef, creaseRef, triggerTurn };
}
