import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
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
  COLUMN_WIDTH_MAP,
  getFontCss,
  getNavPulseColors,
} from '../../themes/readingThemes';
import { createTapTracker } from '../../utils/readerGestures';
import type { SelectionDraft } from './HighlightPopover';

export interface TxtReaderHandle {
  prev: () => void;
  next: () => void;
  goToChapter: (chapterIndex: number, charOffset?: number) => void;
  navigateToTarget: (req: ReaderNavigationRequest) => void;
  clearSelection: () => void;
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
  onTapToggleChrome: () => void;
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

export const TxtReaderView = forwardRef<TxtReaderHandle, TxtReaderViewProps>(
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
      onTapToggleChrome,
      onScrollActivity,
    },
    ref
  ) => {
    const viewportRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const tapTrackerRef = useRef(createTapTracker());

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
    const [pages, setPages] = useState<number[][]>(() => [[0]]);
    const [viewportSize, setViewportSize] = useState({ width: 720, height: 640 });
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
    const paginationRevisionRef = useRef(0);
    const isPaginatingRef = useRef(readerSettings.epubFlow === 'paginated');
    const pulseTimerRef = useRef<number | undefined>(undefined);
    const scrollRafRef = useRef(0);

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

        if (clampedChap !== chapterIndex) {
          if (readerSettings.epubFlow === 'paginated') {
            isPaginatingRef.current = true;
          }
          setChapterIndex(clampedChap);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: targetParaIndex, scrollRatio: 0 });
        } else if (readerSettings.epubFlow === 'paginated') {
          if (!isPaginatingRef.current) {
            const foundPage = pages.findIndex((pList) =>
              pList.includes(targetParaIndex)
            );
            if (foundPage >= 0) {
              pendingOffsetRef.current = undefined;
              setPageIndex(foundPage);
            }
            setArrivalTick((t) => t + 1);
          }
        } else {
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

    // Observe viewport container size
    useEffect(() => {
      const el = viewportRef.current;
      if (!el) return;
      let prevW = el.clientWidth;
      let prevH = el.clientHeight;
      let rafId = 0;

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
              if (pEl.getBoundingClientRect().bottom > viewportRect.top + 4) {
                const idx = Number(pEl.dataset.paraIndex ?? '0');
                if (idx >= 0) anchorParaRef.current = idx;
                break;
              }
            }
          }
        }

        setViewportSize({ width: w, height: h });
      };

      setViewportSize({ width: el.clientWidth, height: el.clientHeight });
      const ro = new ResizeObserver(() => {
        window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(commitSize);
      });
      ro.observe(el);
      return () => {
        window.cancelAnimationFrame(rafId);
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
        clearPulse();
        const allIdx = paragraphMetas.map((p) => p.index);
        setPages([allIdx]);
        setPageIndex(0);
        if (
          !pendingNavRef.current &&
          pendingOffsetRef.current === undefined &&
          anchorParaRef.current > 0
        ) {
          const targetIdx = anchorParaRef.current;
          requestAnimationFrame(() => {
            if (rev !== paginationRevisionRef.current) return;
            const el = contentRef.current?.querySelector(
              `[data-para-index="${targetIdx}"]`
            );
            el?.scrollIntoView({ block: 'start' });
          });
        }
        return;
      }

      let cancelled = false;
      isPaginatingRef.current = true;
      const runPagination = async () => {
        try {
          await document.fonts?.ready;
        } catch {
          // Proceed even if FontLoading API rejects
        }
        if (cancelled || rev !== paginationRevisionRef.current) return;

        const verticalReserve = viewportSize.height < 500 ? 48 : 96;
        const availHeight = Math.max(180, viewportSize.height - verticalReserve);
        const padX = viewportSize.width < 640 ? 16 : 32;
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

        const nextPages: number[][] = [];
        let currentPageParas: number[] = [];
        let currentHeight = headingHeight;
        const paraSpacingPx =
          readerSettings.paragraphSpacing * readerSettings.fontSize;

        for (const meta of paragraphMetas) {
          const pEl = document.createElement('p');
          pEl.textContent = meta.text;
          pEl.style.margin = '0';
          measurer.appendChild(pEl);
          const h = pEl.getBoundingClientRect().height + paraSpacingPx;
          measurer.removeChild(pEl);

          if (
            currentPageParas.length > 0 &&
            currentHeight + h > availHeight
          ) {
            nextPages.push(currentPageParas);
            currentPageParas = [meta.index];
            currentHeight = h;
          } else {
            currentPageParas.push(meta.index);
            currentHeight += h;
          }
        }

        if (currentPageParas.length > 0) {
          nextPages.push(currentPageParas);
        }

        document.body.removeChild(measurer);

        if (cancelled || rev !== paginationRevisionRef.current) return;

        const safePages = nextPages.length > 0 ? nextPages : [[0]];
        isPaginatingRef.current = false;
        setPages(safePages);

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
            const foundPage = safePages.findIndex((pList) =>
              pList.includes(targetMeta.index)
            );
            if (foundPage >= 0) {
              anchorParaRef.current = targetMeta.index;
              setPageIndex(foundPage);
              if (pendingNav) {
                pendingNav.targetParaIndex = targetMeta.index;
                setArrivalTick((t) => t + 1);
              }
              return;
            }
          }
        }

        // 2) Keep anchored to the reader's current paragraph across typography reflows
        const anchorPara = anchorParaRef.current;
        const anchoredPage = safePages.findIndex((pList) =>
          pList.includes(anchorPara)
        );
        if (anchoredPage >= 0) {
          setPageIndex(anchoredPage);
        } else {
          setPageIndex((prev) => {
            const clamped = Math.min(prev, safePages.length - 1);
            anchorParaRef.current = safePages[clamped]?.[0] ?? 0;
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
      readerSettings,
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
          const paraLen = targetMeta.text.length;
          if (req.kind === 'highlight' && req.charOffset !== undefined) {
            const localStart = Math.max(
              0,
              Math.min(paraLen, req.charOffset - targetMeta.charStart)
            );
            const localEnd =
              req.endOffset !== undefined
                ? Math.max(
                    localStart + 1,
                    Math.min(paraLen, req.endOffset - targetMeta.charStart)
                  )
                : Math.min(paraLen, localStart + 90);
            targetRange = createRangeInParagraph(paraEl, localStart, localEnd);
          } else if (req.charOffset !== undefined) {
            const localStart = Math.max(
              0,
              Math.min(paraLen, req.charOffset - targetMeta.charStart)
            );
            const localEnd = Math.min(paraLen, localStart + 90);
            targetRange = createRangeInParagraph(
              paraEl,
              localStart === paraLen ? Math.max(0, paraLen - 70) : localStart,
              localEnd === localStart ? paraLen : localEnd
            );
          } else {
            targetRange = createRangeInParagraph(
              paraEl,
              0,
              Math.min(paraLen, 90)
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
        if (maxScroll > 2 && targetRect.height > 0) {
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

        if (req.kind === 'bookmark' || req.kind === 'highlight' || req.kind === 'search') {
          window.requestAnimationFrame(() => {
            if (navRev !== navRevisionRef.current) return;
            const curContent = contentRef.current;
            if (!curContent) return;
            const cRect = curContent.getBoundingClientRect();
            const rectsForPulse = targetRange
              ? Array.from(targetRange.getClientRects()).filter(
                  (r) => r.width > 1 && r.height > 1
                )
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
      ) => {
        const base = chapIdx / totalChapters;
        const span = 1 / totalChapters;
        const within =
          readerSettings.epubFlow === 'scrolled'
            ? scrollRatioOverride ?? 0
            : (pgIdx + 1) / Math.max(1, totalPgs);
        return Math.max(1, Math.min(100, Math.round((base + span * within) * 100)));
      },
      [totalChapters, readerSettings.epubFlow]
    );

    useEffect(() => {
      const isScrolled = readerSettings.epubFlow === 'scrolled';
      const activeParaIndex = isScrolled
        ? scrolledAnchor.paraIndex
        : pages[pageIndex]?.[0] ?? 0;
      const activeMeta = paragraphMetas[activeParaIndex] ?? paragraphMetas[0];
      const charOffset = activeMeta?.charStart ?? 0;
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
      computePercentage,
      onLocationChange,
    ]);

    const clearSelection = useCallback(() => {
      window.getSelection()?.removeAllRanges();
    }, []);

    const goNext = useCallback(() => {
      navRevisionRef.current += 1;
      pendingNavRef.current = null;
      clearPulse();
      clearSelection();
      if (readerSettings.epubFlow === 'scrolled') {
        if (chapterIndex < parsed.chapters.length - 1) {
          anchorParaRef.current = 0;
          setChapterIndex((c) => c + 1);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: 0, scrollRatio: 0 });
          viewportRef.current?.scrollTo({ top: 0 });
        }
        return;
      }
      if (pageIndex < pages.length - 1) {
        const nextPg = pageIndex + 1;
        anchorParaRef.current = pages[nextPg]?.[0] ?? 0;
        setPageIndex(nextPg);
      } else if (chapterIndex < parsed.chapters.length - 1) {
        anchorParaRef.current = 0;
        setChapterIndex((c) => c + 1);
        setPageIndex(0);
      }
    }, [
      clearPulse,
      clearSelection,
      readerSettings.epubFlow,
      pageIndex,
      pages,
      chapterIndex,
      parsed.chapters.length,
    ]);

    const goPrev = useCallback(() => {
      navRevisionRef.current += 1;
      pendingNavRef.current = null;
      clearPulse();
      clearSelection();
      if (readerSettings.epubFlow === 'scrolled') {
        if (chapterIndex > 0) {
          anchorParaRef.current = 0;
          setChapterIndex((c) => c - 1);
          setPageIndex(0);
          setScrolledAnchor({ paraIndex: 0, scrollRatio: 0 });
          viewportRef.current?.scrollTo({ top: 0 });
        }
        return;
      }
      if (pageIndex > 0) {
        const prevPg = pageIndex - 1;
        anchorParaRef.current = pages[prevPg]?.[0] ?? 0;
        setPageIndex(prevPg);
      } else if (chapterIndex > 0) {
        anchorParaRef.current = 0;
        setChapterIndex((c) => c - 1);
        setPageIndex(0);
      }
    }, [
      clearPulse,
      clearSelection,
      readerSettings.epubFlow,
      pageIndex,
      pages,
      chapterIndex,
    ]);

    useImperativeHandle(
      ref,
      () => ({
        prev: goPrev,
        next: goNext,
        goToChapter: (idx: number, charOffset?: number) => {
          clearSelection();
          startNavigation({
            requestKey: `toc-${idx}-${charOffset ?? ''}-${Date.now()}`,
            kind: charOffset !== undefined ? 'search' : 'toc',
            chapterIndex: idx,
            charOffset,
          });
        },
        navigateToTarget: (req: ReaderNavigationRequest) => {
          clearSelection();
          startNavigation(req);
        },
        clearSelection,
        search: async (query: string) =>
          searchTxtChapters(parsed.chapters, query),
      }),
      [goPrev, goNext, clearSelection, startNavigation, parsed.chapters]
    );

    const handleSelectionEnd = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      const quote = sel.toString().replace(/\s+/g, ' ').trim();
      if (quote.length < 2) return;

      const range = sel.getRangeAt(0);
      if (!contentRef.current?.contains(range.commonAncestorContainer)) return;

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

      const startParaBase = Number(startParaEl.dataset.paraStart ?? '0');
      const endParaBase = Number(endParaEl.dataset.paraStart ?? '0');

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

      const rect = range.getBoundingClientRect();
      onSelectText({
        draft: {
          quote,
          x: rect.left + rect.width / 2,
          y: rect.top,
        },
        chapterIndex,
        startOffset,
        endOffset,
        locationLabel: chapter.title,
        percentage: computePercentage(chapterIndex, pageIndex, totalPagesInChap),
      });
    };

    const chapterHighlights = useMemo(
      () => highlights.filter((h) => h.chapterIndex === chapterIndex),
      [highlights, chapterIndex]
    );

    const renderParagraphText = (meta: ParagraphMeta) => {
      const overlapping = chapterHighlights
        .filter(
          (h) =>
            h.startOffset !== undefined &&
            h.endOffset !== undefined &&
            h.endOffset > meta.charStart &&
            h.startOffset < meta.charEnd
        )
        .sort((a, b) => (a.startOffset ?? 0) - (b.startOffset ?? 0));

      if (overlapping.length === 0) return meta.text;

      const boundaries = new Set<number>([0, meta.text.length]);
      for (const hl of overlapping) {
        const relStart = Math.max(0, (hl.startOffset ?? 0) - meta.charStart);
        const relEnd = Math.min(
          meta.text.length,
          (hl.endOffset ?? 0) - meta.charStart
        );
        if (relEnd > relStart) {
          boundaries.add(relStart);
          boundaries.add(relEnd);
        }
      }

      const sortedBounds = Array.from(boundaries).sort((a, b) => a - b);
      const nodes: React.ReactNode[] = [];

      for (let i = 0; i < sortedBounds.length - 1; i++) {
        const segStart = sortedBounds[i];
        const segEnd = sortedBounds[i + 1];
        if (segEnd <= segStart) continue;

        const covering = overlapping.filter((hl) => {
          const relStart = Math.max(0, (hl.startOffset ?? 0) - meta.charStart);
          const relEnd = Math.min(
            meta.text.length,
            (hl.endOffset ?? 0) - meta.charStart
          );
          return relStart <= segStart && relEnd >= segEnd;
        });

        if (covering.length === 0) {
          nodes.push(meta.text.slice(segStart, segEnd));
          continue;
        }

        const primaryHl = covering[covering.length - 1];
        const swatch = tokens.highlightColors[primaryHl.color];
        nodes.push(
          <mark
            key={`${primaryHl.id}-${segStart}-${segEnd}`}
            data-highlight-id={primaryHl.id}
            data-highlight-ids={covering.map((h) => h.id).join(' ')}
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              onClickHighlight(primaryHl, {
                x: r.left + r.width / 2,
                y: r.top,
              });
            }}
            title={primaryHl.note || 'Click to edit highlight'}
            style={{
              backgroundColor: swatch.bg,
              color: tokens.primaryText,
              borderBottom: `2px solid ${swatch.border}`,
            }}
            className="cursor-pointer rounded-[2px] px-0.5 py-[1px]"
          >
            {meta.text.slice(segStart, segEnd)}
          </mark>
        );
      }

      return nodes;
    };

    const visibleIndices =
      readerSettings.epubFlow === 'scrolled'
        ? paragraphMetas.map((m) => m.index)
        : pages[pageIndex] ?? [];

    const showChapterHeading =
      readerSettings.epubFlow === 'scrolled' || pageIndex === 0;
    const pulseColors = pulseRects.length > 0 ? getNavPulseColors(tokens) : null;

    return (
      <div
        ref={viewportRef}
        onPointerDown={(e) =>
          tapTrackerRef.current.recordPointerDown(
            e.clientX,
            e.clientY,
            e.pointerType,
            window.getSelection()
          )
        }
        onClick={(e) => {
          const { shouldToggle } = tapTrackerRef.current.consumeTap(
            e.clientX,
            e.clientY,
            e.target,
            window.getSelection()
          );
          if (shouldToggle) onTapToggleChrome();
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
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
              for (const pEl of paraEls) {
                if (pEl.getBoundingClientRect().bottom > vpRect.top + 8) {
                  topParaIdx = Number(pEl.dataset.paraIndex ?? '0');
                  break;
                }
              }
              const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
              const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, vp.scrollTop / maxScroll)) : 0;
              anchorParaRef.current = topParaIdx;
              setScrolledAnchor((prev) =>
                prev.paraIndex === topParaIdx &&
                Math.abs(prev.scrollRatio - ratio) < 0.01
                  ? prev
                  : { paraIndex: topParaIdx, scrollRatio: ratio }
              );
            });
          }
        }}
        onMouseUp={handleSelectionEnd}
        onTouchEnd={handleSelectionEnd}
        className="h-full w-full overflow-y-auto calm-scroll px-2 sm:px-4 py-6 sm:py-9 [@media(max-height:500px)]:py-3"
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
            {visibleIndices.map((idx) => {
              const meta = paragraphMetas[idx];
              if (!meta) return null;
              return (
                <p
                  key={meta.index}
                  data-para-index={meta.index}
                  data-para-start={meta.charStart}
                  style={{
                    marginBottom: `${readerSettings.paragraphSpacing}em`,
                  }}
                >
                  {renderParagraphText(meta)}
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
                style={{ borderColor: tokens.borderColor }}
                className="rounded-xl border px-3 sm:px-4 py-2 min-h-[42px] sm:min-h-0 font-medium disabled:opacity-35"
              >
                Previous Chapter
              </button>
              <span style={{ color: tokens.secondaryText }}>
                Section {chapterIndex + 1} of {parsed.chapters.length}
              </span>
              <button
                type="button"
                disabled={chapterIndex >= parsed.chapters.length - 1}
                onClick={(e) => {
                  e.stopPropagation();
                  goNext();
                }}
                style={{ borderColor: tokens.borderColor }}
                className="rounded-xl border px-3 sm:px-4 py-2 min-h-[42px] sm:min-h-0 font-medium disabled:opacity-35"
              >
                Next Chapter
              </button>
            </footer>
          )}
        </div>
      </div>
    );
  }
);
TxtReaderView.displayName = 'TxtReaderView';
