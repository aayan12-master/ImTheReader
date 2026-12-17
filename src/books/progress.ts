import type { EpubFlowMode } from '../types';

export function clampPercentage(value: number, min = 0, max = 100): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Computes PDF reading completion percentage.
 * Multi-page PDFs use page progress (1..numPages).
 * Single-page PDFs never mark 100% immediately on open; scrollable zoomed pages
 * progress along scroll depth and reach 100% near the bottom, while unscrollable
 * single-page opens report 50% (staying in 'currently_reading').
 */
export function computePdfProgressPercentage(params: {
  page: number;
  numPages: number;
  maxScroll?: number;
  scrollRatio?: number;
}): number {
  const safePages = Math.max(1, params.numPages);
  if (safePages === 1) {
    const maxScroll = Math.max(0, params.maxScroll ?? 0);
    if (maxScroll > 16) {
      const ratio = Math.max(0, Math.min(1, params.scrollRatio ?? 0));
      if (ratio >= 0.88) return 100;
      return Math.max(10, Math.min(95, Math.round(10 + ratio * 85)));
    }
    return 50;
  }

  const clampedPage = Math.max(1, Math.min(safePages, params.page));
  return clampPercentage((clampedPage / safePages) * 100, 1, 100);
}

/**
 * Computes TXT reading progress across single-chapter and multi-chapter books
 * in both paginated and scrolled reading flows.
 */
export function computeTxtProgressPercentage(params: {
  chapterIndex: number;
  totalChapters: number;
  pageIndex: number;
  totalPagesInChapter: number;
  flow: EpubFlowMode;
  scrollRatio?: number;
}): number {
  const totalChapters = Math.max(1, params.totalChapters);
  const clampedChapter = Math.max(
    0,
    Math.min(totalChapters - 1, params.chapterIndex)
  );
  const base = clampedChapter / totalChapters;
  const span = 1 / totalChapters;

  const within =
    params.flow === 'scrolled'
      ? Math.max(0, Math.min(1, params.scrollRatio ?? 0))
      : (Math.max(0, params.pageIndex) + 1) /
        Math.max(1, params.totalPagesInChapter);

  return clampPercentage((base + span * within) * 100, 1, 100);
}

export interface HighlightSegment<T> {
  start: number;
  end: number;
  covering: T[];
}

/**
 * Partitions a local text interval `[sliceStart, sliceEnd)` (relative to `paraStart`)
 * into non-overlapping contiguous sub-segments with all covering highlights sorted
 * outermost-first (so tighter inner highlights sit on top while all remain accessible).
 */
export function partitionParagraphHighlights<
  T extends { id: string; startOffset?: number; endOffset?: number; createdAt?: number }
>(
  highlights: T[],
  paraStart: number,
  sliceStart: number,
  sliceEnd: number
): Array<HighlightSegment<T>> {
  const len = Math.max(0, sliceEnd - sliceStart);
  if (len === 0) return [];

  const relevant = highlights
    .filter((h) => {
      if (h.startOffset === undefined || h.endOffset === undefined) return false;
      const relStart = h.startOffset - paraStart;
      const relEnd = h.endOffset - paraStart;
      return relEnd > sliceStart && relStart < sliceEnd;
    })
    .sort((a, b) => {
      const spanA = (a.endOffset ?? 0) - (a.startOffset ?? 0);
      const spanB = (b.endOffset ?? 0) - (b.startOffset ?? 0);
      if (spanB !== spanA) return spanB - spanA;
      return (a.createdAt ?? 0) - (b.createdAt ?? 0);
    });

  if (relevant.length === 0) {
    return [{ start: sliceStart, end: sliceEnd, covering: [] }];
  }

  const boundaries = new Set<number>([sliceStart, sliceEnd]);
  for (const hl of relevant) {
    const relStart = Math.max(sliceStart, (hl.startOffset ?? 0) - paraStart);
    const relEnd = Math.min(sliceEnd, (hl.endOffset ?? 0) - paraStart);
    if (relEnd > relStart) {
      boundaries.add(relStart);
      boundaries.add(relEnd);
    }
  }

  const sorted = Array.from(boundaries).sort((a, b) => a - b);
  const segments: Array<HighlightSegment<T>> = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const segStart = sorted[i];
    const segEnd = sorted[i + 1];
    if (segEnd <= segStart) continue;

    const covering = relevant.filter((hl) => {
      const relStart = Math.max(sliceStart, (hl.startOffset ?? 0) - paraStart);
      const relEnd = Math.min(sliceEnd, (hl.endOffset ?? 0) - paraStart);
      return relStart <= segStart && relEnd >= segEnd;
    });

    segments.push({ start: segStart, end: segEnd, covering });
  }

  return segments;
}
