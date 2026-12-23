import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  BookLocation,
  BookRecord,
  Highlight,
  ReaderNavigationRequest,
  ReaderSettings,
  ReadingThemeTokens,
  SearchMatch,
  TocItem,
} from '../../types';
import {
  parseTxtBook,
  searchTxtChapters,
  type ParsedTxtChapter,
} from '../../books/txtParser';
import {
  computeTxtProgressPercentage,
  partitionParagraphHighlights,
} from '../../books/progress';
import {
  COLUMN_WIDTH_MAP,
  getFontCss,
  getNavPulseColors,
} from '../../themes/readingThemes';
import {
  areReaderPropsEqual,
  createTapTracker,
  createUnifiedSwipeController,
  extractTextNodeClientRects,
  subscribeFullscreenAndOrientationChange,
  trimRangeEdges,
} from '../../utils/readerGestures';
import { usePageTurnTransition } from '../../hooks/usePageTurnTransition';
import { resolveHighlightVisuals } from '../../books/highlightStyles';
import type { HighlightTooltipInfo } from './HighlightLabelTooltip';
import type { SelectionDraft } from './HighlightPopover';

export interface TxtReaderHandle {
  prev: () => void;
  next: () => void;
  goToChapter: (chapterIndex: number, charOffset?: number) => boolean;
  navigateToTarget: (req: ReaderNavigationRequest) => void;
  clearSelection: () => void;
  getSelectionCoords?: () => { x: number; y: number; bottom?: number } | null;
  search: (query: string) => Promise<SearchMatch[]>;
}

interface TxtReaderViewProps {
  bookRecord: BookRecord;
  buffer: ArrayBuffer;
  readerSettings: ReaderSettings;
  tokens: ReadingThemeTokens;
  highlights: Highlight[];
  initialJump?: ReaderNavigationRequest;
  onTocLoaded: (toc: TocItem[]) => void;
  onLocationChange: (loc: BookLocation) => void;
  onSelectText: (params: {
    draft: SelectionDraft;
    chapterIndex: number;
    startOffset: number;
    endOffset: number;
    locationLabel: string;
    percentage: number;
  }) => void;
  onClickHighlight: (
    highlight: Highlight,
    coords: { x: number; y: number }
  ) => void;
  onHoverHighlight?: (info: HighlightTooltipInfo | null) => void;
  onTapToggleChrome: (pointerType?: string) => void;
  onSelectionCleared?: () => void;
  onScrollActivity?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => void;
}

interface ParagraphMeta {
  index: number;
  text: string;
  charStart: number;
  charEnd: number;
}

interface TxtPageSlice {
  paraIndex: number;
  textStart: number;
  textEnd: number;
}

function findWordSplitPoints(text: string): number[] {
  const points: number[] = [];
  const regex = /\s+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > 0) {
      points.push(match.index + match[0].length);
    }
  }
  points.push(text.length);
  return points;
}

function findSliceForTarget(
  safePages: TxtPageSlice[][],
  targetMeta: ParagraphMeta,
  charOffset?: number
): number {
  const localOff =
    charOffset !== undefined && Number.isFinite(charOffset)
      ? Math.max(0, Math.min(targetMeta.text.length, charOffset - targetMeta.charStart))
      : undefined;

  if (localOff !== undefined) {
    const exact = safePages.findIndex((slices) =>
      slices.some(
        (s) =>
          s.paraIndex === targetMeta.index &&
          localOff >= s.textStart &&
          localOff <= s.textEnd
      )
    );
    if (exact >= 0) return exact;
  }

  return safePages.findIndex((slices) =>
    slices.some((s) => s.paraIndex === targetMeta.index)
  );
}

function buildParagraphMetas(chapter: ParsedTxtChapter): ParagraphMeta[] {
  const metas: ParagraphMeta[] = [];
  let cursor = 0;
  chapter.paragraphs.forEach((p, idx) => {
    const charStart = cursor;
    const charEnd = charStart + p.length;
    metas.push({ index: idx, text: p, charStart, charEnd });
    cursor = charEnd + 2;
  });
  return metas;
}

function computeOffsetInParagraph(
  paraEl: HTMLElement,
  node: Node,
  nodeOffset: number
): number {
  const walker = document.createTreeWalker(paraEl, NodeFilter.SHOW_TEXT);
  if (node.nodeType !== Node.TEXT_NODE) {
    let limit = 0;
    const childNodes = Array.from(node.childNodes);
    const bounded = Math.max(0, Math.min(childNodes.length, nodeOffset));
    const stopNode = bounded < childNodes.length ? childNodes[bounded] : null;
    let current = walker.nextNode();
    while (current) {
      if (stopNode && (current === stopNode || stopNode.contains(current))) {
        return limit;
      }
      if (
        !node.contains(current) &&
        (current.compareDocumentPosition(node) &
          Node.DOCUMENT_POSITION_PRECEDING)
      ) {
        return limit;
      }
      limit += current.textContent?.length ?? 0;
      current = walker.nextNode();
    }
    return limit;
  }

  let total = 0;
  let current = walker.nextNode();
  while (current) {
    if (current === node) {
      return total + nodeOffset;
    }
    total += current.textContent?.length ?? 0;
    current = walker.nextNode();
  }
  return total;
}

function resolveTargetParagraphMeta(
  metas: ParagraphMeta[],
  charOffset?: number,
  paragraphIndex?: number
): ParagraphMeta | undefined {
  if (metas.length === 0) return undefined;
  if (charOffset !== undefined && Number.isFinite(charOffset)) {
    const exact = metas.find(
      (m) => charOffset >= m.charStart && charOffset <= m.charEnd
    );
    if (exact) return exact;
    const nextPara = metas.find((m) => m.charEnd >= charOffset);
    return nextPara ?? metas[metas.length - 1];
  }
  if (paragraphIndex !== undefined && Number.isFinite(paragraphIndex)) {
    const clamped = Math.max(0, Math.min(metas.length - 1, paragraphIndex));
    return metas[clamped];
  }
  return metas[0];
}

function createRangeInParagraph(
  paraEl: HTMLElement,
  localStart: number,
  localEnd: number
): Range | null {
  const doc = paraEl.ownerDocument;
  const walker = doc.createTreeWalker(paraEl, NodeFilter.SHOW_TEXT);
  let startNode: Text | null = null;
  let startOff = 0;
  let endNode: Text | null = null;
  let endOff = 0;
  let cursor = 0;

  let current = walker.nextNode() as Text | null;
  while (current) {
    const len = current.textContent?.length ?? 0;
    const nextCursor = cursor + len;

    if (!startNode && localStart <= nextCursor) {
      startNode = current;
      startOff = Math.max(0, Math.min(len, localStart - cursor));
    }
    if (startNode && localEnd <= nextCursor) {
      endNode = current;
      endOff = Math.max(0, Math.min(len, localEnd - cursor));
      break;
    }
    cursor = nextCursor;
    current = walker.nextNode() as Text | null;
  }

  if (!startNode) return null;
  if (!endNode) {
    endNode = startNode;
    endOff = startNode.length;
  }

  const range = doc.createRange();
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

interface TxtPulseRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const TxtReaderView = React.memo(
  forwardRef<TxtReaderHandle, TxtReaderViewProps>(
  (
    {
      bookRecord,
      buffer,
      readerSettings,
      tokens,
      highlights,
      initialJump,
      onTocLoaded,
      onLocationChange,
      onSelectText,
      onClickHighlight,
      onHoverHighlight,
      onTapToggleChrome,
      onSelectionCleared,
      onScrollActivity,
    },
    ref
  ) => {
    const viewportRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const tapTrackerRef = useRef(createTapTracker());
    const isPaginated = readerSettings.epubFlow === 'paginated';
    const isPaginatedRef = useRef(isPaginated);
    isPaginatedRef.current = isPaginated;
    const goNextRef = useRef<() => void>(() => undefined);
    const goPrevRef = useRef<() => void>(() => undefined);
    const swipeCtrlRef = useRef(
      createUnifiedSwipeController({
        isEnabled: () => isPaginatedRef.current,
        getSelection: () => window.getSelection(),
        onSwipe: (dir) => {
          if (dir === 'next') goNextRef.current();
          else goPrevRef.current();
        },
      })
    );
    const { stageRef, creaseRef, triggerTurn } = usePageTurnTransition(isPaginated);

    const parsed = useMemo(() => {
      const text = new TextDecoder('utf-8').decode(buffer);
      return parseTxtBook(text, bookRecord.title);
    }, [buffer, bookRecord.title]);

    const [chapterIndex, setChapterIndex] = useState(() => {
      const start =
        initialJump?.chapterIndex ?? bookRecord.progress.chapterIndex ?? 0;
      return Math.max(0, Math.min(parsed.chapters.length - 1, start));
    });
    const [pageIndex, setPageIndex] = useState(0);
    const pageIndexRef = useRef(pageIndex);
    pageIndexRef.current = pageIndex;
    const chapterIndexRef = useRef(chapterIndex);
    chapterIndexRef.current = chapterIndex;
    const [pages, setPages] = useState<TxtPageSlice[][]>(() => [
      [{ paraIndex: 0, textStart: 0, textEnd: 0 }],
    ]);
    const [isPaginatingState, setIsPaginatingState] = useState(
      readerSettings.epubFlow === 'paginated'
    );
    const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
    const [scrolledAnchor, setScrolledAnchor] = useState<{
      paraIndex: number;
      scrollRatio: number;
    }>({
      paraIndex:
        initialJump === undefined
          ? bookRecord.progress.paragraphIndex ?? 0
          : 0,
      scrollRatio:
        initialJump === undefined
          ? bookRecord.progress.scrollRatio ?? 0
          : 0,
    });
    const [pulseRects, setPulseRects] = useState<TxtPulseRect[]>([]);
    const [arrivalTick, setArrivalTick] = useState(0);

    const navRevisionRef = useRef(0);
    const lastHandledJumpKeyRef = useRef<string | undefined>(undefined);
    const pendingNavRef = useRef<{
      req: ReaderNavigationRequest;
      navRev: number;
      targetParaIndex: number;
    } | null>(null);
    const pendingOffsetRef = useRef<number | undefined>(
      initialJump?.charOffset ?? bookRecord.progress.charOffset
    );
    const anchorParaRef = useRef<number>(
      initialJump === undefined
        ? bookRecord.progress.paragraphIndex ?? 0
        : 0
    );
    const anchorCharOffsetRef = useRef<number | undefined>(
      initialJump?.charOffset ?? bookRecord.progress.charOffset
    );
    const anchorSubParaRatioRef = useRef<number>(0);
    const paginationRevisionRef = useRef(0);
    const isPaginatingRef = useRef(readerSettings.epubFlow === 'paginated');
    const pulseTimerRef = useRef<number | undefined>(undefined);
    const scrollRafRef = useRef(0);
    const isMouseDraggingRef = useRef(false);
    const lastEmittedSelKeyRef = useRef('');
    const handleSelectionEndRef = useRef<() => void>(() => undefined);
    const onSelectionClearedRef = useRef(onSelectionCleared);
    onSelectionClearedRef.current = onSelectionCleared;

    const chapter = parsed.chapters[chapterIndex] ?? parsed.chapters[0];
    const paragraphMetas = useMemo(
      () => buildParagraphMetas(chapter),
      [chapter]
    );

    const colMaxWidth = COLUMN_WIDTH_MAP[readerSettings.columnWidth].maxWidthPx;
    const fontCss = getFontCss(readerSettings.fontFamily);

    const clearPulse = useCallback(() => {
      window.clearTimeout(pulseTimerRef.current);
      setPulseRects([]);
    }, []);

    useEffect(() => {
      return () => {
        window.clearTimeout(pulseTimerRef.current);
        window.cancelAnimationFrame(scrollRafRef.current);
      };
    }, []);

    // Emit TOC once parsed
    useEffect(() => {
      const toc: TocItem[] = parsed.chapters.map((c) => ({
        id: `txt-ch-${c.index}`,
        label: c.title,
        chapterIndex: c.index,
        level: 0,
      }));
      onTocLoaded(toc);
    }, [parsed, onTocLoaded]);

    const startNavigation = useCallback(
      (req: ReaderNavigationRequest) => {
        const navRev = ++navRevisionRef.current;
        clearPulse();
        const clampedChap = Math.max(
          0,
          Math.min(parsed.chapters.length - 1, req.chapterIndex ?? 0)
        );
        const targetChap = parsed.chapters[clampedChap] ?? parsed.chapters[0];
        const targetMetas = buildParagraphMetas(targetChap);
        const targetMeta = resolveTargetParagraphMeta(
          targetMetas,
          req.charOffset,
          req.paragraphIndex
        );
        const targetParaIndex = targetMeta?.index ?? 0;

        pendingNavRef.current = { req, navRev, targetParaIndex };
        pendingOffsetRef.current = req.charOffset;
        anchorParaRef.current = targetParaIndex;

        const foundPage = findSliceForTarget(
          pages,
          targetMeta ?? { index: targetParaIndex, text: '', charStart: 0, charEnd: 0 },
          req.charOffset
        );
        if (clampedChap !== chapterIndex) {
          if (readerSettings.epubFlow === 'paginated') {
            isPaginatingRef.current = true;
          }
          chapterIndexRef.current = clampedChap;
          pageIndexRef.current = 0;
          anchorCharOffsetRef.current = req.charOffset;
          setChapterIndex(clampedChap);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: targetParaIndex, scrollRatio: 0 });
        } else if (readerSettings.epubFlow === 'paginated') {
          if (!isPaginatingRef.current) {
            if (foundPage >= 0) {
              pendingOffsetRef.current = undefined;
              anchorCharOffsetRef.current = req.charOffset;
              pageIndexRef.current = foundPage;
              setPageIndex(foundPage);
            }
            setArrivalTick((t) => t + 1);
          }
        } else {
          anchorCharOffsetRef.current = req.charOffset;
          setScrolledAnchor({ paraIndex: targetParaIndex, scrollRatio: 0 });
          setArrivalTick((t) => t + 1);
        }
      },
      [
        parsed.chapters,
        chapterIndex,
        readerSettings.epubFlow,
        pages,
        clearPulse,
      ]
    );

    // Trigger route jump whenever initialJump changes
    useEffect(() => {
      if (!initialJump) return;
      if (lastHandledJumpKeyRef.current === initialJump.requestKey) return;
      lastHandledJumpKeyRef.current = initialJump.requestKey;
      startNavigation(initialJump);
    }, [initialJump, startNavigation]);

    // Measure container dimensions synchronously before first paint so pagination
    // never runs on a stale fallback viewport size or writes transient progress.
    useLayoutEffect(() => {
      const el = viewportRef.current;
      if (!el) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setViewportSize((prev) =>
          Math.abs(prev.width - w) <= 2 && Math.abs(prev.height - h) <= 2
            ? prev
            : { width: w, height: h }
        );
      }
    }, [readerSettings.epubFlow]);

    // Observe viewport container size
    useEffect(() => {
      const el = viewportRef.current;
      if (!el) return;
      let prevW = el.clientWidth;
      let prevH = el.clientHeight;
      let rafId = 0;
      let delayedTimer: number | undefined;

      const commitSize = () => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w <= 0 || h <= 0) return;

        const widthChanged = Math.abs(w - prevW) > 2;
        const heightChanged = Math.abs(h - prevH) > 2;
        if (!widthChanged && !heightChanged) return;

        prevW = w;
        prevH = h;

        // In scrolled TXT mode, pure viewport-height changes (e.g. F11 chrome toggling)
        // never alter text wrapping; avoid re-running pagination or scrollIntoView resets.
        if (readerSettings.epubFlow === 'scrolled') {
          if (!widthChanged) return;
          const viewportRect = el.getBoundingClientRect();
          const paraEls = contentRef.current?.querySelectorAll<HTMLElement>('[data-para-index]');
          if (paraEls) {
            for (const pEl of paraEls) {
              const pRect = pEl.getBoundingClientRect();
              if (pRect.bottom > viewportRect.top + 4) {
                const idx = Number(pEl.dataset.paraIndex ?? '0');
                if (idx >= 0) {
                  anchorParaRef.current = idx;
                  const clippedTop = Math.max(0, viewportRect.top - pRect.top);
                  anchorSubParaRatioRef.current =
                    pRect.height > 0
                      ? Math.min(0.95, Math.max(0, clippedTop / pRect.height))
                      : 0;
                }
                break;
              }
            }
          }
        }

        setViewportSize({ width: w, height: h });
      };

      const unsubFs = subscribeFullscreenAndOrientationChange(() => {
        window.clearTimeout(delayedTimer);
        delayedTimer = window.setTimeout(() => {
          window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(commitSize);
        }, 120);
      });
      const onWindowResize = () => {
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(commitSize);
      };
      window.addEventListener('resize', onWindowResize);
      const ro = new ResizeObserver(() => {
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(commitSize);
      });
      ro.observe(el);
      return () => {
        window.clearTimeout(delayedTimer);
        window.cancelAnimationFrame(rafId);
        unsubFs();
        window.removeEventListener('resize', onWindowResize);
        ro.disconnect();
      };
    }, [readerSettings.epubFlow]);

    const effectiveViewportHeight =
      readerSettings.epubFlow === 'scrolled' ? 0 : viewportSize.height;

    // Paginate paragraphs into virtual pages after fonts load cleanly
    useEffect(() => {
      const rev = ++paginationRevisionRef.current;

      if (readerSettings.epubFlow === 'scrolled') {
        isPaginatingRef.current = false;
        setIsPaginatingState(false);
        clearPulse();
        const allSlices: TxtPageSlice[] = paragraphMetas.map((p) => ({
          paraIndex: p.index,
          textStart: 0,
          textEnd: p.text.length,
        }));
        setPages([allSlices]);
        setPageIndex(0);

        const initialRatio =
          initialJump === undefined &&
          bookRecord.progress.chapterIndex === chapterIndex
            ? bookRecord.progress.scrollRatio
            : undefined;
        const targetOffset = pendingOffsetRef.current;
        pendingOffsetRef.current = undefined;

        if (!pendingNavRef.current) {
          if (anchorParaRef.current > 0 || (targetOffset !== undefined && targetOffset > 0)) {
            const resolved = resolveTargetParagraphMeta(
              paragraphMetas,
              targetOffset,
              anchorParaRef.current
            );
            const targetIdx = resolved?.index ?? anchorParaRef.current;
            anchorParaRef.current = targetIdx;
            requestAnimationFrame(() => {
              if (rev !== paginationRevisionRef.current) return;
              const el = contentRef.current?.querySelector<HTMLElement>(
                `[data-para-index="${targetIdx}"]`
              );
              const vp = viewportRef.current;
              if (el && vp) {
                const subRatio = anchorSubParaRatioRef.current;
                anchorSubParaRatioRef.current = 0;
                el.scrollIntoView({ block: 'start' });
                if (subRatio > 0.01) {
                  const subPx = Math.round(
                    el.getBoundingClientRect().height * subRatio
                  );
                  if (subPx > 0) {
                    vp.scrollTop += subPx;
                  }
                }
              }
            });
          } else if (initialRatio !== undefined && initialRatio > 0.01) {
            requestAnimationFrame(() => {
              if (rev !== paginationRevisionRef.current) return;
              const vp = viewportRef.current;
              if (!vp) return;
              const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
              if (maxScroll > 0) {
                vp.scrollTop = Math.round(maxScroll * Math.min(1, initialRatio));
              }
            });
          }
        }
        return;
      }

      if (viewportSize.width <= 0 || viewportSize.height <= 0) {
        return;
      }

      let cancelled = false;
      isPaginatingRef.current = true;
      setIsPaginatingState(true);
      const runPagination = async () => {
        try {
          await document.fonts?.ready;
        } catch {
          // Proceed even if FontLoading API rejects
        }
        if (cancelled || rev !== paginationRevisionRef.current) return;

        const vpEl = viewportRef.current;
        const vpStyle = vpEl ? window.getComputedStyle(vpEl) : null;
        const computedPadY = vpStyle
          ? (parseFloat(vpStyle.paddingTop) || 0) +
            (parseFloat(vpStyle.paddingBottom) || 0)
          : 0;
        const verticalReserve =
          viewportSize.height < 500
            ? 48
            : Math.max(200, computedPadY + 80);
        const availHeight = Math.max(180, viewportSize.height - verticalReserve);
        const basePadX = viewportSize.width < 640 ? 16 : 32;
        const computedPadX = vpStyle
          ? (parseFloat(vpStyle.paddingLeft) || 0) +
            (parseFloat(vpStyle.paddingRight) || 0)
          : 0;
        const padX = Math.max(basePadX, computedPadX);
        const availInner = Math.max(220, viewportSize.width - padX);
        const effectiveWidth = Math.min(
          colMaxWidth,
          Math.round(availInner * 0.92)
        );

        // Offscreen measurement element matching exact rendered header & paragraph styles
        const measurer = document.createElement('div');
        measurer.style.position = 'fixed';
        measurer.style.visibility = 'hidden';
        measurer.style.pointerEvents = 'none';
        measurer.style.left = '-99999px';
        measurer.style.width = `${effectiveWidth}px`;
        measurer.style.fontFamily = fontCss;
        measurer.style.fontSize = `${readerSettings.fontSize}px`;
        measurer.style.lineHeight = String(readerSettings.lineHeight);
        measurer.style.letterSpacing = `${readerSettings.letterSpacing}em`;
        measurer.style.textAlign = readerSettings.textAlign;
        measurer.style.overflowWrap = 'anywhere';
        measurer.style.setProperty('-webkit-text-size-adjust', '100%');
        measurer.style.setProperty('text-size-adjust', '100%');
        document.body.appendChild(measurer);

        const headerEl = document.createElement('div');
        headerEl.style.marginBottom = '1.75rem';
        const eyebrowEl = document.createElement('p');
        eyebrowEl.textContent = bookRecord.title;
        eyebrowEl.style.fontSize = '11px';
        eyebrowEl.style.letterSpacing = '0.16em';
        eyebrowEl.style.textTransform = 'uppercase';
        eyebrowEl.style.margin = '0 0 0.5rem 0';
        const headingEl = document.createElement('h2');
        headingEl.textContent = chapter.title;
        headingEl.style.fontFamily = fontCss;
        headingEl.style.fontSize = `${Math.round(readerSettings.fontSize * 1.45)}px`;
        headingEl.style.lineHeight = '1.375';
        headingEl.style.fontWeight = '600';
        headingEl.style.margin = '0';
        headerEl.appendChild(eyebrowEl);
        headerEl.appendChild(headingEl);
        measurer.appendChild(headerEl);
        const headingHeight = headerEl.getBoundingClientRect().height + 28;
        measurer.innerHTML = '';

        const nextPages: TxtPageSlice[][] = [];
        let currentPageSlices: TxtPageSlice[] = [];
        let currentHeight = headingHeight;
        const paraSpacingPx =
          readerSettings.paragraphSpacing * readerSettings.fontSize;

        const measureSliceHeight = (sliceText: string, includeSpacing: boolean) => {
          const pEl = document.createElement('p');
          pEl.textContent = sliceText;
          pEl.style.margin = '0';
          measurer.appendChild(pEl);
          const height =
            pEl.getBoundingClientRect().height +
            (includeSpacing ? paraSpacingPx : 0);
          measurer.removeChild(pEl);
          return height;
        };

        // Batch-mount all chapter paragraphs once so the browser computes heights
        // in a single layout pass instead of N interleaved synchronous reflows.
        const batchFrag = document.createDocumentFragment();
        const measuredNodes: HTMLParagraphElement[] = [];
        for (const meta of paragraphMetas) {
          const pEl = document.createElement('p');
          pEl.textContent = meta.text;
          pEl.style.margin = '0';
          batchFrag.appendChild(pEl);
          measuredNodes.push(pEl);
        }
        measurer.appendChild(batchFrag);
        const rawHeights = measuredNodes.map(
          (node) => node.getBoundingClientRect().height + paraSpacingPx
        );
        measurer.innerHTML = '';

        for (let idx = 0; idx < paragraphMetas.length; idx++) {
          const meta = paragraphMetas[idx];
          const h = rawHeights[idx] ?? paraSpacingPx;

          // If single paragraph fits within one page budget, pack whole paragraph normally
          if (h <= availHeight) {
            if (
              currentPageSlices.length > 0 &&
              currentHeight + h > availHeight
            ) {
              nextPages.push(currentPageSlices);
              currentPageSlices = [
                {
                  paraIndex: meta.index,
                  textStart: 0,
                  textEnd: meta.text.length,
                },
              ];
              currentHeight = h;
            } else {
              currentPageSlices.push({
                paraIndex: meta.index,
                textStart: 0,
                textEnd: meta.text.length,
              });
              currentHeight += h;
            }
            continue;
          }

          // Paragraph is taller than an entire page: flush prior page content if any,
          // then binary-search word boundaries so each slice fits cleanly without overflowing.
          const firstAvail =
            currentPageSlices.length === 0 && nextPages.length === 0
              ? Math.max(120, availHeight - headingHeight)
              : availHeight;
          if (currentPageSlices.length > 0) {
            nextPages.push(currentPageSlices);
            currentPageSlices = [];
            currentHeight = 0;
          }

          const splitPoints = findWordSplitPoints(meta.text);
          let cursor = 0;
          let isFirstSliceOfPage0 = nextPages.length === 0;

          while (cursor < meta.text.length) {
            const pageBudget = isFirstSliceOfPage0 ? firstAvail : availHeight;
            const remainingSplits = splitPoints.filter((pt) => pt > cursor);
            let chosenEnd = meta.text.length;

            if (remainingSplits.length > 1) {
              let low = 0;
              let high = remainingSplits.length - 1;
              let best = remainingSplits[0];
              while (low <= high) {
                const mid = (low + high) >> 1;
                const candEnd = remainingSplits[mid];
                const candidateHeight = measureSliceHeight(
                  meta.text.slice(cursor, candEnd),
                  candEnd === meta.text.length
                );
                if (candidateHeight <= pageBudget) {
                  best = candEnd;
                  low = mid + 1;
                } else {
                  high = mid - 1;
                }
              }
              chosenEnd = best;
            }

            if (chosenEnd <= cursor) {
              // Single huge word fallback to guarantee forward progress
              chosenEnd = Math.min(meta.text.length, cursor + Math.max(40, Math.floor(meta.text.length / 4)));
            }

            const sliceItem: TxtPageSlice = {
              paraIndex: meta.index,
              textStart: cursor,
              textEnd: chosenEnd,
            };

            if (chosenEnd < meta.text.length) {
              nextPages.push([sliceItem]);
              isFirstSliceOfPage0 = false;
            } else {
              const tailH = measureSliceHeight(meta.text.slice(cursor, chosenEnd), true);
              currentPageSlices = [sliceItem];
              currentHeight = tailH;
            }
            cursor = chosenEnd;
          }
        }

        if (currentPageSlices.length > 0) {
          nextPages.push(currentPageSlices);
        }

        document.body.removeChild(measurer);

        if (cancelled || rev !== paginationRevisionRef.current) return;

        const safePages: TxtPageSlice[][] =
          nextPages.length > 0
            ? nextPages
            : [[{ paraIndex: 0, textStart: 0, textEnd: 0 }]];
        isPaginatingRef.current = false;
        setPages(safePages);
        setIsPaginatingState(false);

        // 1) Explicit character-offset or paragraph target (bookmark / highlight / search)
        const pendingNav = pendingNavRef.current;
        if (pendingOffsetRef.current !== undefined || pendingNav) {
          const off = pendingNav?.req.charOffset ?? pendingOffsetRef.current;
          const paraIdx = pendingNav?.req.paragraphIndex;
          pendingOffsetRef.current = undefined;
          const targetMeta = resolveTargetParagraphMeta(
            paragraphMetas,
            off,
            paraIdx
          );
          if (targetMeta) {
            const foundPage = findSliceForTarget(safePages, targetMeta, off);
            if (foundPage >= 0) {
              anchorParaRef.current = targetMeta.index;
              pageIndexRef.current = foundPage;
              setPageIndex(foundPage);
              if (pendingNav) {
                pendingNav.targetParaIndex = targetMeta.index;
                setArrivalTick((t) => t + 1);
              }
              return;
            }
          }
        }

        // 2) Keep anchored to the reader's exact character offset / paragraph across typography & fullscreen reflows
        const anchorPara = anchorParaRef.current;
        const anchorMeta = paragraphMetas[anchorPara];
        const anchoredPage = anchorMeta
          ? findSliceForTarget(safePages, anchorMeta, anchorCharOffsetRef.current)
          : safePages.findIndex((slices) =>
              slices.some((s) => s.paraIndex === anchorPara)
            );
        if (anchoredPage >= 0) {
          pageIndexRef.current = anchoredPage;
          setPageIndex(anchoredPage);
        } else {
          setPageIndex((prev) => {
            const clamped = Math.min(prev, safePages.length - 1);
            pageIndexRef.current = clamped;
            const fallbackSlice = safePages[clamped]?.[0];
            anchorParaRef.current = fallbackSlice?.paraIndex ?? 0;
            anchorCharOffsetRef.current =
              (paragraphMetas[anchorParaRef.current]?.charStart ?? 0) +
              (fallbackSlice?.textStart ?? 0);
            return clamped;
          });
        }
      };

      void runPagination();
      return () => {
        cancelled = true;
      };
    }, [
      bookRecord.title,
      chapter,
      paragraphMetas,
      readerSettings.epubFlow,
      readerSettings.fontFamily,
      readerSettings.fontSize,
      readerSettings.lineHeight,
      readerSettings.letterSpacing,
      readerSettings.paragraphSpacing,
      readerSettings.columnWidth,
      readerSettings.textAlign,
      viewportSize.width,
      effectiveViewportHeight,
      colMaxWidth,
      fontCss,
    ]);

    // Complete exact TXT navigation once target chapter/page paragraphs are committed to DOM
    useEffect(() => {
      if (readerSettings.epubFlow === 'paginated' && isPaginatingRef.current) {
        return;
      }
      const pending = pendingNavRef.current;
      if (!pending) return;
      if (pending.navRev !== navRevisionRef.current) {
        pendingNavRef.current = null;
        return;
      }

      const targetChapter = Math.max(
        0,
        Math.min(parsed.chapters.length - 1, pending.req.chapterIndex ?? 0)
      );
      if (chapterIndex !== targetChapter) return;

      const paraEl = contentRef.current?.querySelector<HTMLElement>(
        `[data-para-index="${pending.targetParaIndex}"]`
      );
      if (!paraEl) return;

      pendingNavRef.current = null;
      pendingOffsetRef.current = undefined;

      const { req, navRev, targetParaIndex } = pending;
      const targetMeta =
        paragraphMetas[targetParaIndex] ??
        resolveTargetParagraphMeta(
          paragraphMetas,
          req.charOffset,
          req.paragraphIndex
        );

      const frame = window.requestAnimationFrame(() => {
        if (navRev !== navRevisionRef.current) return;
        const viewport = viewportRef.current;
        const content = contentRef.current;
        if (!viewport || !content) return;

        let targetRange: Range | null = null;
        if (req.kind === 'highlight' && req.highlightId) {
          const markEl = content.querySelector<HTMLElement>(
            `[data-highlight-id="${req.highlightId}"], [data-highlight-ids~="${req.highlightId}"]`
          );
          if (markEl) {
            const r = document.createRange();
            r.selectNodeContents(markEl);
            targetRange = r;
          }
        }

        if (!targetRange && targetMeta) {
          const sliceStart = Number(paraEl.dataset.sliceStart ?? '0');
          const sliceEnd = Number(paraEl.dataset.sliceEnd ?? String(targetMeta.text.length));
          const sliceLen = Math.max(0, sliceEnd - sliceStart);
          const sliceBaseChar = targetMeta.charStart + sliceStart;
          if (req.kind === 'highlight' && req.charOffset !== undefined) {
            const localStart = Math.max(
              0,
              Math.min(sliceLen, req.charOffset - sliceBaseChar)
            );
            const localEnd =
              req.endOffset !== undefined
                ? Math.max(
                    localStart + 1,
                    Math.min(sliceLen, req.endOffset - sliceBaseChar)
                  )
                : Math.min(sliceLen, localStart + 90);
            targetRange = createRangeInParagraph(paraEl, localStart, localEnd);
          } else if (req.charOffset !== undefined) {
            const localStart = Math.max(
              0,
              Math.min(sliceLen, req.charOffset - sliceBaseChar)
            );
            const localEnd = Math.min(sliceLen, localStart + 90);
            targetRange = createRangeInParagraph(
              paraEl,
              localStart === sliceLen ? Math.max(0, sliceLen - 70) : localStart,
              localEnd === localStart ? sliceLen : localEnd
            );
          } else {
            targetRange = createRangeInParagraph(
              paraEl,
              0,
              Math.min(sliceLen, 90)
            );
          }
        }

        const reducedMotion =
          typeof document !== 'undefined' &&
          (document.documentElement.dataset.reducedMotion === 'true' ||
            window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

        const rawRects = targetRange
          ? Array.from(targetRange.getClientRects()).filter(
              (r) => r.width > 1 && r.height > 1
            )
          : [];
        const targetRect =
          rawRects[0] ??
          targetRange?.getBoundingClientRect() ??
          paraEl.getBoundingClientRect();

        // Scroll target comfortably into view with surrounding paragraphs visible
        const vpRect = viewport.getBoundingClientRect();
        const maxScroll = Math.max(
          0,
          viewport.scrollHeight - viewport.clientHeight
        );
        if (
          readerSettings.epubFlow === 'scrolled' &&
          req.kind === 'toc' &&
          req.charOffset === undefined &&
          req.paragraphIndex === undefined
        ) {
          if (viewport.scrollTop > 2) {
            viewport.scrollTo({
              top: 0,
              behavior: reducedMotion ? 'auto' : 'smooth',
            });
          }
        } else if (maxScroll > 2 && targetRect.height > 0) {
          const desiredY =
            vpRect.top +
            Math.min(vpRect.height * 0.36, Math.max(48, vpRect.height * 0.32));
          const delta = targetRect.top - desiredY;
          const inComfortBand =
            targetRect.top >= vpRect.top + vpRect.height * 0.18 &&
            targetRect.bottom <= vpRect.bottom - vpRect.height * 0.18;
          if (!inComfortBand || Math.abs(delta) > 24) {
            const nextTop = Math.max(
              0,
              Math.min(maxScroll, viewport.scrollTop + delta)
            );
            viewport.scrollTo({
              top: nextTop,
              behavior: reducedMotion ? 'auto' : 'smooth',
            });
          }
        }

        // Only actual saved highlights trigger the temporary pulse animation;
        // bookmark & search navigation scroll cleanly to the location without highlighting text.
        if (req.kind === 'highlight') {
          window.requestAnimationFrame(() => {
            if (navRev !== navRevisionRef.current) return;
            const curContent = contentRef.current;
            if (!curContent) return;
            const cRect = curContent.getBoundingClientRect();
            const rectsForPulse = targetRange
              ? extractTextNodeClientRects(curContent, targetRange, document)
              : [];
            const fallbackRects =
              rectsForPulse.length > 0
                ? rectsForPulse
                : [paraEl.getBoundingClientRect()];

            const mapped: TxtPulseRect[] = fallbackRects
              .filter((r) => r.width > 1 && r.height > 1)
              .map((r) => ({
                left: r.left - cRect.left - 2,
                top: r.top - cRect.top - 1,
                width: r.width + 4,
                height: r.height + 2,
              }));

            window.clearTimeout(pulseTimerRef.current);
            setPulseRects(mapped);
            pulseTimerRef.current = window.setTimeout(() => {
              if (navRevisionRef.current === navRev) {
                setPulseRects([]);
              }
            }, 1400);
          });
        }
      });

      return () => window.cancelAnimationFrame(frame);
    }, [
      chapterIndex,
      pageIndex,
      pages,
      arrivalTick,
      paragraphMetas,
      parsed.chapters.length,
    ]);

    // Report progress
    const totalChapters = Math.max(1, parsed.chapters.length);
    const totalPagesInChap = Math.max(1, pages.length);

    const computePercentage = useCallback(
      (
        chapIdx: number,
        pgIdx: number,
        totalPgs: number,
        scrollRatioOverride?: number
      ) =>
        computeTxtProgressPercentage({
          chapterIndex: chapIdx,
          totalChapters,
          pageIndex: pgIdx,
          totalPagesInChapter: totalPgs,
          flow: readerSettings.epubFlow,
          scrollRatio: scrollRatioOverride,
        }),
      [totalChapters, readerSettings.epubFlow]
    );

    useEffect(() => {
      if (readerSettings.epubFlow === 'paginated' && isPaginatingState) {
        return;
      }
      const isScrolled = readerSettings.epubFlow === 'scrolled';
      const firstSlice = pages[pageIndex]?.[0];
      const activeParaIndex = isScrolled
        ? scrolledAnchor.paraIndex
        : firstSlice?.paraIndex ?? 0;
      const activeMeta = paragraphMetas[activeParaIndex] ?? paragraphMetas[0];
      const sliceOffset = isScrolled ? 0 : firstSlice?.textStart ?? 0;
      const charOffset = (activeMeta?.charStart ?? 0) + sliceOffset;
      const pct = computePercentage(
        chapterIndex,
        pageIndex,
        totalPagesInChap,
        isScrolled ? scrolledAnchor.scrollRatio : undefined
      );

      onLocationChange({
        percentage: pct,
        chapterIndex,
        paragraphIndex: activeParaIndex,
        charOffset,
        scrollRatio: isScrolled ? scrolledAnchor.scrollRatio : undefined,
        page: pageIndex + 1,
        totalPages: totalPagesInChap,
        label:
          readerSettings.epubFlow === 'paginated'
            ? `${chapter.title} · ${pageIndex + 1}/${totalPagesInChap}`
            : chapter.title,
      });
    }, [
      chapterIndex,
      pageIndex,
      totalPagesInChap,
      chapter.title,
      pages,
      paragraphMetas,
      scrolledAnchor,
      readerSettings.epubFlow,
      isPaginatingState,
      computePercentage,
      onLocationChange,
    ]);

    const clearSelection = useCallback(() => {
      lastEmittedSelKeyRef.current = '';
      window.getSelection()?.removeAllRanges();
    }, []);

    const goNext = useCallback(() => {
      navRevisionRef.current += 1;
      pendingNavRef.current = null;
      clearPulse();
      clearSelection();
      onHoverHighlight?.(null);
      if (readerSettings.epubFlow === 'scrolled') {
        if (chapterIndexRef.current < parsed.chapters.length - 1) {
          const nextChap = chapterIndexRef.current + 1;
          chapterIndexRef.current = nextChap;
          pageIndexRef.current = 0;
          anchorParaRef.current = 0;
          anchorCharOffsetRef.current = 0;
          setChapterIndex(nextChap);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: 0, scrollRatio: 0 });
          viewportRef.current?.scrollTo({ top: 0 });
        }
        return;
      }
      const curPg = pageIndexRef.current;
      if (curPg < pages.length - 1) {
        const nextPg = curPg + 1;
        const nextSlice = pages[nextPg]?.[0];
        const nextParaIdx = nextSlice?.paraIndex ?? 0;
        pageIndexRef.current = nextPg;
        anchorParaRef.current = nextParaIdx;
        anchorCharOffsetRef.current =
          (paragraphMetas[nextParaIdx]?.charStart ?? 0) +
          (nextSlice?.textStart ?? 0);
        triggerTurn('next');
        setPageIndex(nextPg);
      } else if (chapterIndexRef.current < parsed.chapters.length - 1) {
        const nextChap = chapterIndexRef.current + 1;
        chapterIndexRef.current = nextChap;
        pageIndexRef.current = 0;
        anchorParaRef.current = 0;
        anchorCharOffsetRef.current = 0;
        triggerTurn('next');
        setChapterIndex(nextChap);
        setPageIndex(0);
      }
    }, [
      clearPulse,
      clearSelection,
      triggerTurn,
      readerSettings.epubFlow,
      pages,
      paragraphMetas,
      parsed.chapters.length,
    ]);
    goNextRef.current = goNext;

    const goPrev = useCallback(() => {
      navRevisionRef.current += 1;
      pendingNavRef.current = null;
      clearPulse();
      clearSelection();
      onHoverHighlight?.(null);
      if (readerSettings.epubFlow === 'scrolled') {
        if (chapterIndexRef.current > 0) {
          const prevChap = chapterIndexRef.current - 1;
          chapterIndexRef.current = prevChap;
          pageIndexRef.current = 0;
          anchorParaRef.current = 0;
          anchorCharOffsetRef.current = 0;
          setChapterIndex(prevChap);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: 0, scrollRatio: 0 });
          viewportRef.current?.scrollTo({ top: 0 });
        }
        return;
      }
      const curPg = pageIndexRef.current;
      if (curPg > 0) {
        const prevPg = curPg - 1;
        const prevSlice = pages[prevPg]?.[0];
        const prevParaIdx = prevSlice?.paraIndex ?? 0;
        pageIndexRef.current = prevPg;
        anchorParaRef.current = prevParaIdx;
        anchorCharOffsetRef.current =
          (paragraphMetas[prevParaIdx]?.charStart ?? 0) +
          (prevSlice?.textStart ?? 0);
        triggerTurn('prev');
        setPageIndex(prevPg);
      } else if (chapterIndexRef.current > 0) {
        const prevChap = chapterIndexRef.current - 1;
        chapterIndexRef.current = prevChap;
        pageIndexRef.current = 0;
        anchorParaRef.current = 0;
        anchorCharOffsetRef.current = 0;
        triggerTurn('prev');
        setChapterIndex(prevChap);
        setPageIndex(0);
      }
    }, [
      clearPulse,
      clearSelection,
      triggerTurn,
      readerSettings.epubFlow,
      pages,
      paragraphMetas,
    ]);
    goPrevRef.current = goPrev;

    useImperativeHandle(
      ref,
      () => ({
        prev: goPrev,
        next: goNext,
        goToChapter: (idx: number, charOffset?: number) => {
          if (!Number.isFinite(idx) || parsed.chapters.length === 0) {
            return false;
          }
          clearSelection();
          startNavigation({
            requestKey: `toc-${idx}-${charOffset ?? ''}-${Date.now()}`,
            kind: charOffset !== undefined ? 'search' : 'toc',
            chapterIndex: idx,
            charOffset,
          });
          return true;
        },
        navigateToTarget: (req: ReaderNavigationRequest) => {
          clearSelection();
          startNavigation(req);
        },
        clearSelection,
        getSelectionCoords: () => {
          const content = contentRef.current;
          const sel = window.getSelection();
          if (!content || !sel || sel.isCollapsed || sel.rangeCount === 0) {
            return null;
          }
          const rawRange = sel.getRangeAt(0);
          if (!content.contains(rawRange.commonAncestorContainer)) return null;
          const range = trimRangeEdges(rawRange, document);
          const rects = extractTextNodeClientRects(content, range, document);
          const firstRect = rects[0] ?? range.getBoundingClientRect();
          if (!firstRect || (firstRect.width <= 0 && firstRect.height <= 0)) {
            return null;
          }
          const minTop =
            rects.length > 0
              ? Math.min(...rects.map((r) => r.top))
              : firstRect.top;
          const maxBottom =
            rects.length > 0
              ? Math.max(...rects.map((r) => r.bottom))
              : firstRect.bottom;
          return {
            x: firstRect.left + firstRect.width / 2,
            y: minTop,
            bottom: maxBottom,
          };
        },
        search: async (query: string) =>
          searchTxtChapters(parsed.chapters, query),
      }),
      [goPrev, goNext, clearSelection, startNavigation, parsed.chapters]
    );

    const handleSelectionEnd = () => {
      isMouseDraggingRef.current = false;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        lastEmittedSelKeyRef.current = '';
        return;
      }
      const quote = sel.toString().replace(/\s+/g, ' ').trim();
      if (!quote) return;

      const rawRange = sel.getRangeAt(0);
      if (!contentRef.current?.contains(rawRange.commonAncestorContainer)) return;

      const range = trimRangeEdges(rawRange, document);

      const startParaEl = (
        range.startContainer instanceof Element
          ? range.startContainer
          : range.startContainer.parentElement
      )?.closest('[data-para-index]') as HTMLElement | null;

      const endParaEl = (
        range.endContainer instanceof Element
          ? range.endContainer
          : range.endContainer.parentElement
      )?.closest('[data-para-index]') as HTMLElement | null;

      if (!startParaEl || !endParaEl) return;

      const startParaBase =
        Number(startParaEl.dataset.paraStart ?? '0') +
        Number(startParaEl.dataset.sliceStart ?? '0');
      const endParaBase =
        Number(endParaEl.dataset.paraStart ?? '0') +
        Number(endParaEl.dataset.sliceStart ?? '0');

      const startOffset =
        startParaBase +
        computeOffsetInParagraph(
          startParaEl,
          range.startContainer,
          range.startOffset
        );
      const endOffset =
        endParaBase +
        computeOffsetInParagraph(endParaEl, range.endContainer, range.endOffset);

      if (endOffset <= startOffset) return;

      const selKey = `${chapterIndex}|${startOffset}|${endOffset}|${quote}`;
      if (lastEmittedSelKeyRef.current === selKey) return;
      lastEmittedSelKeyRef.current = selKey;

      const rects = extractTextNodeClientRects(
        contentRef.current,
        range,
        document
      );
      const firstRect = rects[0] ?? range.getBoundingClientRect();
      const minTop =
        rects.length > 0
          ? Math.min(...rects.map((r) => r.top))
          : firstRect.top;
      const maxBottom =
        rects.length > 0
          ? Math.max(...rects.map((r) => r.bottom))
          : firstRect.bottom;
      onSelectText({
        draft: {
          quote,
          x: firstRect.left + firstRect.width / 2,
          y: minTop,
          bottom: maxBottom,
        },
        chapterIndex,
        startOffset,
        endOffset,
        locationLabel: chapter.title,
        percentage: computePercentage(
          chapterIndex,
          pageIndex,
          totalPagesInChap,
          readerSettings.epubFlow === 'scrolled'
            ? scrolledAnchor.scrollRatio
            : undefined
        ),
      });
    };
    handleSelectionEndRef.current = handleSelectionEnd;

    // Detect touch long-press, keyboard, and handle-drag selection changes promptly
    useEffect(() => {
      let timer = 0;
      let rafId = 0;
      const onSelectionChange = () => {
        window.clearTimeout(timer);
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) {
          const hadEmitted = lastEmittedSelKeyRef.current !== '';
          lastEmittedSelKeyRef.current = '';
          const active = document.activeElement as HTMLElement | null;
          const toolbarFocused = Boolean(
            active?.closest?.('[data-highlight-popover="true"]')
          );
          if (hadEmitted && !isMouseDraggingRef.current && !toolbarFocused) {
            onSelectionClearedRef.current?.();
          }
          return;
        }
        if (isMouseDraggingRef.current) return;
        const content = contentRef.current;
        if (!content || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        if (!content.contains(range.commonAncestorContainer)) return;
        const active = document.activeElement as HTMLElement | null;
        if (
          active &&
          (active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.tagName === 'SELECT' ||
            active.isContentEditable ||
            Boolean(active.closest('[data-reader-panel], [data-highlight-popover]')))
        ) {
          return;
        }
        timer = window.setTimeout(() => {
          if (!isMouseDraggingRef.current) {
            handleSelectionEndRef.current();
          }
        }, 24);
      };
      const onGlobalPointerUp = () => {
        const wasDragging = isMouseDraggingRef.current;
        isMouseDraggingRef.current = false;
        if (wasDragging) {
          window.clearTimeout(timer);
          window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(() => {
            handleSelectionEndRef.current();
          });
        }
      };
      const resetDragFlag = () => {
        isMouseDraggingRef.current = false;
      };
      document.addEventListener('selectionchange', onSelectionChange);
      window.addEventListener('pointerup', onGlobalPointerUp);
      window.addEventListener('mouseup', onGlobalPointerUp);
      window.addEventListener('pointercancel', onGlobalPointerUp);
      window.addEventListener('contextmenu', resetDragFlag, true);
      window.addEventListener('blur', resetDragFlag);
      return () => {
        window.clearTimeout(timer);
        window.cancelAnimationFrame(rafId);
        document.removeEventListener('selectionchange', onSelectionChange);
        window.removeEventListener('pointerup', onGlobalPointerUp);
        window.removeEventListener('mouseup', onGlobalPointerUp);
        window.removeEventListener('pointercancel', onGlobalPointerUp);
        window.removeEventListener('contextmenu', resetDragFlag, true);
        window.removeEventListener('blur', resetDragFlag);
      };
    }, []);

    const chapterHighlights = useMemo(
      () => highlights.filter((h) => h.chapterIndex === chapterIndex),
      [highlights, chapterIndex]
    );

    const renderParagraphText = (
      meta: ParagraphMeta,
      sliceStart = 0,
      sliceEnd = meta.text.length
    ) => {
      const segments = partitionParagraphHighlights(
        chapterHighlights,
        meta.charStart,
        sliceStart,
        sliceEnd
      );
      if (segments.length === 0) return null;
      if (segments.length === 1 && segments[0].covering.length === 0) {
        return meta.text.slice(sliceStart, sliceEnd);
      }

      return segments.map(({ start: segStart, end: segEnd, covering }) => {
        if (covering.length === 0) {
          return meta.text.slice(segStart, segEnd);
        }

        const primaryHl = covering[covering.length - 1];
        const primaryVis = resolveHighlightVisuals(primaryHl, tokens);
        const outerVis = resolveHighlightVisuals(covering[0], tokens);
        const combinedLabel =
          covering.length > 1
            ? Array.from(
                new Set(
                  covering.map((h) => resolveHighlightVisuals(h, tokens).label)
                )
              ).join(' · ')
            : primaryVis.label;

        const bgStyle: React.CSSProperties =
          covering.length > 1
            ? {
                backgroundImage: `linear-gradient(135deg, ${covering
                  .map((hl, idx) => {
                    const c = resolveHighlightVisuals(hl, tokens).bg;
                    const startPct = Math.round((idx / covering.length) * 100);
                    const endPct = Math.round(((idx + 1) / covering.length) * 100);
                    return `${c} ${startPct}%, ${c} ${endPct}%`;
                  })
                  .join(', ')})`,
                color: tokens.primaryText,
                borderTop: `1.5px dashed ${outerVis.border}`,
                borderBottom: `2px solid ${primaryVis.border}`,
                boxDecorationBreak: 'clone',
                WebkitBoxDecorationBreak: 'clone',
                borderRadius: '2px',
              }
            : {
                backgroundColor: primaryVis.bg,
                color: tokens.primaryText,
                borderBottom: `2px solid ${primaryVis.border}`,
                boxDecorationBreak: 'clone',
                WebkitBoxDecorationBreak: 'clone',
                borderRadius: '2px',
              };

        const emitHoverInfo = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          onHoverHighlight?.({
            highlightId: primaryHl.id,
            label: combinedLabel,
            swatch: primaryVis.swatch,
            border: primaryVis.border,
            x: r.left + r.width / 2,
            y: r.top,
            bottom: r.bottom,
          });
        };

        return (
          <mark
            key={`${primaryHl.id}-${segStart}-${segEnd}`}
            tabIndex={0}
            data-highlight-id={primaryHl.id}
            data-highlight-ids={covering.map((h) => h.id).join(' ')}
            aria-label={`${combinedLabel} highlight`}
            onPointerEnter={(e) => {
              if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
                emitHoverInfo(e.currentTarget);
              }
            }}
            onPointerLeave={() => onHoverHighlight?.(null)}
            onFocus={(e) => emitHoverInfo(e.currentTarget)}
            onBlur={() => onHoverHighlight?.(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                onClickHighlight(primaryHl, {
                  x: r.left + r.width / 2,
                  y: r.top,
                });
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              emitHoverInfo(e.currentTarget);
              onClickHighlight(primaryHl, {
                x: r.left + r.width / 2,
                y: r.top,
              });
            }}
            style={bgStyle}
            className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
          >
            {meta.text.slice(segStart, segEnd)}
          </mark>
        );
      });
    };

    const visibleSlices: TxtPageSlice[] =
      readerSettings.epubFlow === 'scrolled'
        ? paragraphMetas.map((m) => ({
            paraIndex: m.index,
            textStart: 0,
            textEnd: m.text.length,
          }))
        : pages[pageIndex] ?? [];

    const showChapterHeading =
      readerSettings.epubFlow === 'scrolled' || pageIndex === 0;
    const pulseColors = pulseRects.length > 0 ? getNavPulseColors(tokens) : null;

    return (
      <div className="relative h-full w-full overflow-hidden">
        <div ref={stageRef} className="h-full w-full">
          <div
            ref={viewportRef}
            style={{ touchAction: isPaginated ? 'pan-y' : 'auto' }}
            onPointerDown={(e) => {
              const sel = window.getSelection();
              tapTrackerRef.current.recordPointerDown(
                e.clientX,
                e.clientY,
                e.pointerType,
                sel
              );
              if (e.pointerType !== 'touch' && e.button === 0) {
                isMouseDraggingRef.current = true;
              }
              swipeCtrlRef.current.onPointerDown(e);
            }}
            onPointerMove={(e) => swipeCtrlRef.current.onPointerMove(e)}
            onPointerUp={(e) => swipeCtrlRef.current.onPointerUp(e)}
            onPointerCancel={(e) => {
              isMouseDraggingRef.current = false;
              swipeCtrlRef.current.onPointerCancel(e);
            }}
            onTouchStart={(e) => swipeCtrlRef.current.onTouchStart(e)}
            onTouchMove={(e) => swipeCtrlRef.current.onTouchMove(e)}
            onTouchEnd={(e) => {
              swipeCtrlRef.current.onTouchEnd(e);
              handleSelectionEnd();
              window.requestAnimationFrame(() => {
                handleSelectionEndRef.current();
              });
            }}
            onTouchCancel={() => swipeCtrlRef.current.onTouchCancel()}
            onClick={(e) => {
              if (swipeCtrlRef.current.wasRecentSwipe()) return;
              const { isCleanClick, pointerType } = tapTrackerRef.current.consumeTap(
                e.clientX,
                e.clientY,
                e.target,
                window.getSelection()
              );
              if (isCleanClick) onTapToggleChrome(pointerType);
            }}
        onScroll={(e) => {
          const el = e.currentTarget;
          onHoverHighlight?.(null);
          onScrollActivity?.(el.scrollTop, el.clientHeight, el.scrollHeight);
          if (
            readerSettings.epubFlow === 'scrolled' &&
            !pendingNavRef.current
          ) {
            window.cancelAnimationFrame(scrollRafRef.current);
            scrollRafRef.current = window.requestAnimationFrame(() => {
              const vp = viewportRef.current;
              const content = contentRef.current;
              if (!vp || !content) return;
              const vpRect = vp.getBoundingClientRect();
              const paraEls = content.querySelectorAll<HTMLElement>('[data-para-index]');
              let topParaIdx = 0;
              if (paraEls.length > 0) {
                let low = 0;
                let high = paraEls.length - 1;
                let best = paraEls.length - 1;
                while (low <= high) {
                  const mid = (low + high) >> 1;
                  if (paraEls[mid].getBoundingClientRect().bottom > vpRect.top + 8) {
                    best = mid;
                    high = mid - 1;
                  } else {
                    low = mid + 1;
                  }
                }
                topParaIdx = Number(paraEls[best].dataset.paraIndex ?? '0');
              }
              const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
              const ratio =
                maxScroll > 0
                  ? maxScroll - vp.scrollTop <= 2
                    ? 1
                    : Math.min(1, Math.max(0, vp.scrollTop / maxScroll))
                  : 0;
              anchorParaRef.current = topParaIdx;
              setScrolledAnchor((prev) =>
                prev.paraIndex === topParaIdx &&
                Math.abs(prev.scrollRatio - ratio) < 0.005
                  ? prev
                  : { paraIndex: topParaIdx, scrollRatio: ratio }
              );
            });
          }
        }}
        onMouseUp={handleSelectionEnd}
        className="h-full w-full overflow-y-auto calm-scroll px-2 sm:px-4 pt-16 pb-14 [@media(max-height:500px)]:pt-12 [@media(max-height:500px)]:pb-12"
      >
        <div
          ref={contentRef}
          style={
            {
              '--reader-max-width': `${colMaxWidth}px`,
              fontFamily: fontCss,
              fontSize: `${readerSettings.fontSize}px`,
              lineHeight: readerSettings.lineHeight,
              letterSpacing: `${readerSettings.letterSpacing}em`,
              textAlign: readerSettings.textAlign,
              color: tokens.primaryText,
            } as React.CSSProperties
          }
          className="relative reader-content select-text [overflow-wrap:anywhere]"
        >
          {pulseRects.length > 0 && pulseColors && (
            <div
              data-imthereader-nav-pulse="true"
              aria-hidden="true"
              className="imthereader-nav-pulse-layer"
              style={
                {
                  '--nav-pulse-bg': pulseColors.bg,
                  '--nav-pulse-ring': pulseColors.ring,
                } as React.CSSProperties
              }
            >
              {pulseRects.map((rect, idx) => (
                <span
                  key={`txt-pulse-${idx}`}
                  className="imthereader-pulse-rect"
                  style={{
                    left: `${rect.left}px`,
                    top: `${rect.top}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`,
                  }}
                />
              ))}
            </div>
          )}
          {showChapterHeading && (
            <header className="mb-7 text-center">
              <p
                style={{ color: tokens.secondaryText }}
                className="font-sans-ui text-[11px] font-medium uppercase tracking-[0.16em]"
              >
                {bookRecord.title}
              </p>
              <h2
                style={{ fontSize: `${Math.round(readerSettings.fontSize * 1.45)}px` }}
                className="mt-2 font-semibold leading-snug"
              >
                {chapter.title}
              </h2>
            </header>
          )}

          <div>
            {visibleSlices.map((slice) => {
              const meta = paragraphMetas[slice.paraIndex];
              if (!meta) return null;
              return (
                <p
                  key={`${meta.index}-${slice.textStart}`}
                  data-para-index={meta.index}
                  data-para-start={meta.charStart}
                  data-slice-start={slice.textStart}
                  data-slice-end={slice.textEnd}
                  style={{
                    marginBottom: `${readerSettings.paragraphSpacing}em`,
                  }}
                >
                  {renderParagraphText(meta, slice.textStart, slice.textEnd)}
                </p>
              );
            })}
          </div>

          {/* Chapter Navigation Footer in Scrolled mode */}
          {readerSettings.epubFlow === 'scrolled' && (
            <footer
              style={{ borderColor: tokens.borderColor }}
              className="mt-10 sm:mt-12 border-t pt-5 flex flex-wrap items-center justify-between gap-2.5 font-sans-ui text-xs"
            >
              <button
                type="button"
                disabled={chapterIndex === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  goPrev();
                }}
                style={{
                  borderColor: tokens.borderColor,
                  backgroundColor: tokens.surfaceElevated,
                  color: tokens.primaryText,
                }}
                className="rounded-xl border px-3.5 sm:px-4 py-2 min-h-[44px] font-medium hover:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Previous Chapter
              </button>
              <span style={{ color: tokens.secondaryText }} className="font-medium">
                Section {chapterIndex + 1} of {parsed.chapters.length}
              </span>
              <button
                type="button"
                disabled={chapterIndex >= parsed.chapters.length - 1}
                onClick={(e) => {
                  e.stopPropagation();
                  goNext();
                }}
                style={{
                  borderColor: tokens.borderColor,
                  backgroundColor: tokens.surfaceElevated,
                  color: tokens.primaryText,
                }}
                className="rounded-xl border px-3.5 sm:px-4 py-2 min-h-[44px] font-medium hover:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Next Chapter
              </button>
            </footer>
          )}
        </div>
      </div>
        </div>
        {isPaginated && (
          <div
            ref={creaseRef}
            aria-hidden="true"
            className="imthereader-page-crease"
            style={{ opacity: 0, display: 'none' }}
          />
        )}
      </div>
    );
  }
),
  areReaderPropsEqual
);
TxtReaderView.displayName = 'TxtReaderView';
