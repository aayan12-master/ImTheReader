import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import type {
  BookLocation,
  BookRecord,
  Highlight,
  PdfHighlightRect,
  ReaderNavigationRequest,
  ReaderSettings,
  ReadingThemeTokens,
  SearchMatch,
  TocItem,
} from '../../types';
import { ensurePdfWorker } from '../../books/pdfWorker';
import { computePdfProgressPercentage } from '../../books/progress';
import { getNavPulseColors } from '../../themes/readingThemes';
import {
  areReaderPropsEqual,
  createTapTracker,
  createUnifiedSwipeController,
  subscribeFullscreenAndOrientationChange,
} from '../../utils/readerGestures';
import { usePageTurnTransition } from '../../hooks/usePageTurnTransition';
import type { SelectionDraft } from './HighlightPopover';

export interface PdfReaderHandle {
  prev: () => void;
  next: () => void;
  goToPage: (pageNumber: number) => void;
  navigateToTarget: (req: ReaderNavigationRequest) => void;
  clearSelection: () => void;
  search: (query: string) => Promise<SearchMatch[]>;
}

/**
 * Extracts tight glyph-level selection rectangles strictly from #text nodes
 * inside PDF.js textLayer, avoiding oversized container or .endOfContent boxes.
 */
function extractPdfSelectionClientRects(
  textLayerEl: HTMLElement,
  range: Range,
  wrapperRect: DOMRect
): DOMRect[] {
  const out: DOMRect[] = [];
  const walker = document.createTreeWalker(textLayerEl, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();

  while (node) {
    const parentEl = node.parentElement;
    if (
      parentEl &&
      !parentEl.closest('.endOfContent') &&
      range.intersectsNode(node)
    ) {
      const len = node.textContent?.length ?? 0;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : len;
      if (end > start && node.textContent?.slice(start, end).trim()) {
        const sub = document.createRange();
        sub.setStart(node, start);
        sub.setEnd(node, end);
        for (const r of Array.from(sub.getClientRects())) {
          if (
            r.width > 1 &&
            r.height > 1 &&
            r.right > wrapperRect.left &&
            r.left < wrapperRect.right &&
            r.bottom > wrapperRect.top &&
            r.top < wrapperRect.bottom
          ) {
            out.push(r);
          }
        }
      }
    }
    node = walker.nextNode();
  }

  return out;
}

interface PdfReaderViewProps {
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
    pageNumber: number;
    rects: PdfHighlightRect[];
    percentage: number;
  }) => void;
  onClickHighlight: (
    highlight: Highlight,
    coords: { x: number; y: number }
  ) => void;
  onTapToggleChrome?: (pointerType?: string) => void;
  onScrollActivity?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => void;
}

interface PdfPulseState {
  pageNumber: number;
  rects?: PdfHighlightRect[];
  scrollRatio?: number;
}

function computePdfPageTargetWidth(containerWidth: number): number {
  if (containerWidth < 640) {
    return Math.max(220, Math.floor(containerWidth - 22));
  }
  return Math.min(Math.round(containerWidth * 0.92), 1100);
}

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  containerWidth: number;
  userScale: number;
  defaultPageRatio: number;
  pdfFilter: string;
  adaptTheme: boolean;
  tokens: ReadingThemeTokens;
  highlights: Highlight[];
  pulseOverlay?: PdfPulseState | null;
  isVisible: boolean;
  onPageRendered?: (pageNumber: number, renderKey: string) => void;
  onPageUnrendered?: (pageNumber: number) => void;
  onSelectText: (params: {
    draft: SelectionDraft;
    pageNumber: number;
    rects: PdfHighlightRect[];
  }) => void;
  onClickHighlight: (
    highlight: Highlight,
    coords: { x: number; y: number }
  ) => void;
}

const EMPTY_PDF_HIGHLIGHTS: Highlight[] = [];

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(({
  pdfDoc,
  pageNumber,
  containerWidth,
  userScale,
  defaultPageRatio,
  pdfFilter,
  adaptTheme,
  tokens,
  highlights,
  pulseOverlay,
  isVisible,
  onPageRendered,
  onPageUnrendered,
  onSelectText,
  onClickHighlight,
}) => {
  const pageWrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const isMouseDraggingRef = useRef(false);
  const lastEmittedSelKeyRef = useRef('');
  const handleSelectionRef = useRef<() => void>(() => undefined);
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  const cancelActiveRenderRef = useRef<(() => void) | null>(null);
  const [dims, setDims] = useState<{ width: number; height: number } | null>(
    null
  );

  // Release canvas GPU/bitmap buffers on unmount even in single-page mode
  useEffect(() => {
    const canvasEl = canvasRef.current;
    const textEl = textLayerRef.current;
    return () => {
      cancelActiveRenderRef.current?.();
      cancelActiveRenderRef.current = null;
      void renderChainRef.current.then(() => {
        if (canvasEl) {
          canvasEl.width = 0;
          canvasEl.height = 0;
        }
        if (textEl) {
          textEl.innerHTML = '';
        }
      });
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    cancelActiveRenderRef.current?.();

    if (!isVisible) {
      onPageUnrendered?.(pageNumber);
      cancelActiveRenderRef.current = null;
      const evictTask = renderChainRef.current.then(() => {
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        if (textLayerRef.current) {
          textLayerRef.current.innerHTML = '';
        }
      });
      renderChainRef.current = evictTask.catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }

    let renderTask: RenderTask | null = null;
    let textLayerInstance: { cancel: () => void } | null = null;
    const renderKey = `${containerWidth}|${userScale}`;

    const cancelCurrent = () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // Ignore cancellation errors
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // Ignore cancellation errors
      }
    };
    cancelActiveRenderRef.current = cancelCurrent;

    const renderPage = async () => {
      if (cancelled) return;

      let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
      try {
        const pdfjs = await ensurePdfWorker();
        if (cancelled) return;
        page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const baseVp = page.getViewport({ scale: 1 });
        const targetWidth = computePdfPageTargetWidth(containerWidth);
        const fitScale = targetWidth / baseVp.width;
        const scale = Math.max(0.4, fitScale * userScale);
        const viewport = page.getViewport({ scale });

        if (cancelled) return;
        setDims({ width: viewport.width, height: viewport.height });

        const canvas = canvasRef.current;
        const textEl = textLayerRef.current;
        if (!canvas || !textEl) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        textEl.style.width = `${viewport.width}px`;
        textEl.style.height = `${viewport.height}px`;

        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, viewport.width, viewport.height);
        }

        renderTask = page.render({
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;
        if (cancelled) return;

        textEl.innerHTML = '';
        textEl.style.setProperty(
          '--total-scale-factor',
          String(viewport.scale)
        );
        const textContent = await page.getTextContent();
        if (cancelled) return;

        const textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textEl,
          viewport,
        });
        textLayerInstance = textLayer;
        await textLayer.render();
        if (!cancelled) {
          onPageRendered?.(pageNumber, renderKey);
        }
      } catch {
        // Ignore cancelled render tasks
      } finally {
        if (cancelActiveRenderRef.current === cancelCurrent) {
          cancelActiveRenderRef.current = null;
        }
        try {
          page?.cleanup();
        } catch {
          // Ignore
        }
      }
    };

    const nextOp = renderChainRef.current.catch(() => undefined).then(renderPage);
    renderChainRef.current = nextOp.catch(() => undefined);

    return () => {
      cancelCurrent();
      onPageUnrendered?.(pageNumber);
    };
  }, [
    pdfDoc,
    pageNumber,
    containerWidth,
    userScale,
    isVisible,
    onPageRendered,
    onPageUnrendered,
  ]);

  const handleMouseOrTouchEnd = () => {
    isMouseDraggingRef.current = false;
    const wrapper = pageWrapperRef.current;
    const textEl = textLayerRef.current;
    textEl?.classList.remove('selecting');
    if (!wrapper || !textEl) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      lastEmittedSelKeyRef.current = '';
      return;
    }
    const quote = sel.toString().replace(/\s+/g, ' ').trim();
    if (quote.length < 2) return;

    const range = sel.getRangeAt(0);
    if (!wrapper.contains(range.commonAncestorContainer)) return;

    const wrapperRect = wrapper.getBoundingClientRect();
    if (wrapperRect.width <= 0 || wrapperRect.height <= 0) return;

    let clientRects = extractPdfSelectionClientRects(textEl, range, wrapperRect);
    if (clientRects.length === 0) {
      clientRects = Array.from(range.getClientRects()).filter(
        (r) =>
          r.width > 1 &&
          r.height > 1 &&
          r.height < wrapperRect.height * 0.35
      );
    }
    if (clientRects.length === 0) return;

    const firstRect = clientRects[0];
    const selKey = `${pageNumber}|${quote}|${Math.round(firstRect.left)}|${Math.round(firstRect.top)}`;
    if (lastEmittedSelKeyRef.current === selKey) return;
    lastEmittedSelKeyRef.current = selKey;

    const normalizedRects: PdfHighlightRect[] = clientRects.map((r) => {
      const clampedLeft = Math.max(wrapperRect.left, r.left);
      const clampedTop = Math.max(wrapperRect.top, r.top);
      const clampedRight = Math.min(wrapperRect.right, r.right);
      const clampedBottom = Math.min(wrapperRect.bottom, r.bottom);
      return {
        left: (clampedLeft - wrapperRect.left) / wrapperRect.width,
        top: (clampedTop - wrapperRect.top) / wrapperRect.height,
        width: Math.max(0, (clampedRight - clampedLeft) / wrapperRect.width),
        height: Math.max(0, (clampedBottom - clampedTop) / wrapperRect.height),
      };
    });

    onSelectText({
      draft: {
        quote,
        x: firstRect.left + firstRect.width / 2,
        y: firstRect.top,
      },
      pageNumber,
      rects: normalizedRects,
    });
  };
  handleSelectionRef.current = handleMouseOrTouchEnd;

  // Support mobile touch long-press / native selection-handle adjustments that
  // fire `selectionchange` without bubbling a `mouseup`/`touchend` on the page.
  useEffect(() => {
    if (!isVisible) return;
    let timer = 0;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        lastEmittedSelKeyRef.current = '';
        return;
      }
      if (isMouseDraggingRef.current) return;
      const wrapper = pageWrapperRef.current;
      if (!wrapper || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!wrapper.contains(range.commonAncestorContainer)) return;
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
          handleSelectionRef.current();
        }
      }, 220);
    };
    const onGlobalPointerUp = () => {
      isMouseDraggingRef.current = false;
      textLayerRef.current?.classList.remove('selecting');
    };
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('pointerup', onGlobalPointerUp);
    window.addEventListener('pointercancel', onGlobalPointerUp);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('pointerup', onGlobalPointerUp);
      window.removeEventListener('pointercancel', onGlobalPointerUp);
    };
  }, [isVisible, pageNumber]);

  const estimatedW = Math.round(
    computePdfPageTargetWidth(containerWidth) * userScale
  );
  const estimatedH = Math.max(300, Math.round(estimatedW * defaultPageRatio));
  const pulseColors = pulseOverlay ? getNavPulseColors(tokens) : null;

  return (
    <div
      ref={pageWrapperRef}
      data-pdf-page={pageNumber}
      onPointerDown={(e) => {
        pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
        if (e.pointerType !== 'touch') {
          isMouseDraggingRef.current = true;
          textLayerRef.current?.classList.add('selecting');
        }
      }}
      onPointerCancel={() => {
        isMouseDraggingRef.current = false;
        pointerDownPosRef.current = null;
        textLayerRef.current?.classList.remove('selecting');
      }}
      onClick={(e) => {
        const down = pointerDownPosRef.current;
        pointerDownPosRef.current = null;
        if (down && (Math.abs(e.clientX - down.x) > 6 || Math.abs(e.clientY - down.y) > 6)) {
          return;
        }
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const buttons = pageWrapperRef.current?.querySelectorAll<HTMLElement>('[data-highlight-id]');
        if (!buttons || buttons.length === 0) return;
        for (const btn of buttons) {
          const b = btn.getBoundingClientRect();
          if (
            e.clientX >= b.left &&
            e.clientX <= b.right &&
            e.clientY >= b.top &&
            e.clientY <= b.bottom
          ) {
            const hlId = btn.dataset.highlightId;
            const hl = highlights.find((h) => h.id === hlId);
            if (hl) {
              e.stopPropagation();
              onClickHighlight(hl, {
                x: b.left + b.width / 2,
                y: b.top,
              });
              return;
            }
          }
        }
      }}
      onMouseUp={handleMouseOrTouchEnd}
      onTouchEnd={handleMouseOrTouchEnd}
      style={{
        width: dims ? `${dims.width}px` : `${estimatedW}px`,
        height: dims ? `${dims.height}px` : `${estimatedH}px`,
        borderColor: tokens.borderColor,
      }}
      className="relative mx-auto rounded-md border shadow-md overflow-hidden bg-white select-text"
    >
      <canvas
        ref={canvasRef}
        style={{
          filter: adaptTheme ? pdfFilter : 'none',
        }}
        className="block"
      />

      {/* Saved PDF Highlights Overlay — rendered only after real page dimensions resolve */}
      {dims && (
        <div className="pointer-events-none absolute inset-0 z-[1]">
          {highlights.map((hl) => {
            const swatch = tokens.highlightColors[hl.color];
            return (hl.pdfRects ?? []).map((rect, idx) => (
              <button
                key={`${hl.id}-${idx}`}
                type="button"
                data-highlight-id={hl.id}
                aria-label={`Highlight: ${hl.quote}`}
                onClick={(e) => {
                  e.stopPropagation();
                  const b = e.currentTarget.getBoundingClientRect();
                  onClickHighlight(hl, {
                    x: b.left + b.width / 2,
                    y: b.top,
                  });
                }}
                style={{
                  left: `${rect.left * 100}%`,
                  top: `${rect.top * 100}%`,
                  width: `${rect.width * 100}%`,
                  height: `${rect.height * 100}%`,
                  backgroundColor: swatch.bg,
                  borderBottom: `2px solid ${swatch.border}`,
                }}
                className="pointer-events-auto absolute rounded-[2px] cursor-pointer"
              />
            ));
          })}
        </div>
      )}

      {/* Selectable Text Layer */}
      <div ref={textLayerRef} className="textLayer" />

      {/* Ephemeral Navigation Pulse Overlay (independent of saved highlight styles) */}
      {dims && pulseOverlay && pulseColors && (
        <div
          data-imthereader-nav-pulse="true"
          aria-hidden="true"
          className="imthereader-nav-pulse-layer z-[3]"
          style={
            {
              '--nav-pulse-bg': pulseColors.bg,
              '--nav-pulse-ring': pulseColors.ring,
            } as React.CSSProperties
          }
        >
          {pulseOverlay.rects && pulseOverlay.rects.length > 0 ? (
            pulseOverlay.rects.map((rect, idx) => (
              <span
                key={`pulse-${idx}`}
                className="imthereader-pulse-rect"
                style={{
                  left: `calc(${rect.left * 100}% - 2px)`,
                  top: `calc(${rect.top * 100}% - 1px)`,
                  width: `calc(${rect.width * 100}% + 4px)`,
                  height: `calc(${rect.height * 100}% + 2px)`,
                }}
              />
            ))
          ) : pulseOverlay.scrollRatio !== undefined ? (
            <span
              className="imthereader-pulse-rect"
              style={{
                left: '2%',
                top: `${Math.max(1, Math.min(92, pulseOverlay.scrollRatio * 100))}%`,
                width: '96%',
                height: '32px',
              }}
            />
          ) : (
            <span
              className="imthereader-pulse-rect"
              style={{
                left: '4px',
                top: '4px',
                right: '4px',
                bottom: '4px',
                backgroundColor: 'transparent',
                borderRadius: '6px',
              }}
            />
          )}
        </div>
      )}
    </div>
  );
});
PdfPageCanvas.displayName = 'PdfPageCanvas';

async function buildPdfOutlineToc(
  pdfDoc: PDFDocumentProxy
): Promise<TocItem[]> {
  const rawOutline = await pdfDoc.getOutline().catch(() => null);
  if (!rawOutline || rawOutline.length === 0) return [];

  const resolvePage = async (dest: unknown): Promise<number | undefined> => {
    try {
      let resolved = dest;
      if (typeof dest === 'string') {
        resolved = await pdfDoc.getDestination(dest);
      }
      if (Array.isArray(resolved) && resolved[0]) {
        const idx = await pdfDoc.getPageIndex(resolved[0]);
        return idx + 1;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const mapItems = async (
    items: typeof rawOutline,
    level = 0
  ): Promise<TocItem[]> => {
    const out: TocItem[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const page = await resolvePage(item.dest);
      const children = item.items?.length
        ? await mapItems(item.items, level + 1)
        : undefined;
      out.push({
        id: `pdf-toc-${level}-${i}-${item.title}`,
        label: item.title || `Section ${i + 1}`,
        page,
        level,
        children,
      });
    }
    return out;
  };

  return mapItems(rawOutline);
}

export const PdfReaderView = React.memo(
  forwardRef<PdfReaderHandle, PdfReaderViewProps>(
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
    const containerRef = useRef<HTMLDivElement>(null);
    const tapTrackerRef = useRef(createTapTracker());
    const continuousScrollRafRef = useRef(0);
    const isSingleMode = readerSettings.pdfMode === 'single';
    const isSingleModeRef = useRef(isSingleMode);
    isSingleModeRef.current = isSingleMode;
    const { stageRef, turnState, triggerTurn } = usePageTurnTransition(isSingleMode);
    const goToPageRef = useRef<(pageNum: number) => void>(() => undefined);
    const currentPageRef = useRef(1);
    const swipeCtrlRef = useRef(
      createUnifiedSwipeController({
        isEnabled: () => {
          const el = containerRef.current;
          const noHorizPan = !el || el.scrollWidth <= el.clientWidth + 12;
          return isSingleModeRef.current && noHorizPan;
        },
        getSelection: () => window.getSelection(),
        onSwipe: (dir) => {
          const cur = currentPageRef.current;
          goToPageRef.current(dir === 'next' ? cur + 1 : cur - 1);
        },
      })
    );
    const lastObservedSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const scrollAnchorRef = useRef<{ page: number; offsetRatio: number } | null>(null);
    const programmaticScrollLockRef = useRef(false);
    const programmaticTimerRef = useRef<number | undefined>(undefined);
    const navRevisionRef = useRef(0);
    const lastHandledJumpKeyRef = useRef<string | undefined>(undefined);
    const pendingNavRef = useRef<{
      req: ReaderNavigationRequest;
      targetPage: number;
      navRev: number;
    } | null>(null);
    const renderedPagesRef = useRef<Map<number, string>>(new Map());
    const pulseTimerRef = useRef<number | undefined>(undefined);

    const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
    const [numPages, setNumPages] = useState(bookRecord.pageCount ?? 1);
    const [defaultPageRatio, setDefaultPageRatio] = useState(1.414);
    const [currentPage, setCurrentPage] = useState(
      initialJump?.page ?? bookRecord.progress.page ?? 1
    );
    currentPageRef.current = currentPage;
    const [containerWidth, setContainerWidth] = useState(() =>
      typeof window !== 'undefined' ? Math.min(window.innerWidth, 760) : 760
    );
    const [visiblePages, setVisiblePages] = useState<Set<number>>(
      () => new Set([initialJump?.page ?? bookRecord.progress.page ?? 1])
    );
    const [singlePageScroll, setSinglePageScroll] = useState<{
      maxScroll: number;
      scrollRatio: number;
    }>({ maxScroll: 0, scrollRatio: 0 });
    const [activePulse, setActivePulse] = useState<PdfPulseState | null>(null);
    const [error, setError] = useState<string | null>(null);

    const clearPulse = useCallback(() => {
      window.clearTimeout(pulseTimerRef.current);
      setActivePulse(null);
    }, []);

    // Load PDF document
    useEffect(() => {
      let cancelled = false;
      let loadedDoc: PDFDocumentProxy | null = null;
      setError(null);
      renderedPagesRef.current.clear();
      pendingNavRef.current = null;

      const load = async () => {
        try {
          const pdfjs = await ensurePdfWorker();
          const task = pdfjs.getDocument({
            data: new Uint8Array(buffer.slice(0)),
          });
          const doc = await task.promise;
          if (cancelled) {
            await doc.destroy();
            return;
          }
          loadedDoc = doc;
          try {
            const p1 = await doc.getPage(1);
            const vp1 = p1.getViewport({ scale: 1 });
            if (vp1.width > 0 && vp1.height > 0) {
              setDefaultPageRatio(vp1.height / vp1.width);
            }
            p1.cleanup();
          } catch {
            // Keep fallback A4 aspect ratio
          }

          setPdfDoc(doc);
          setNumPages(doc.numPages);

          const startPage = Math.max(
            1,
            Math.min(
              doc.numPages,
              initialJump?.page ?? bookRecord.progress.page ?? 1
            )
          );
          setCurrentPage(startPage);
          setVisiblePages(
            new Set(
              [startPage - 1, startPage, startPage + 1].filter(
                (p) => p >= 1 && p <= doc.numPages
              )
            )
          );

          const outline = await buildPdfOutlineToc(doc);
          if (!cancelled) {
            if (outline.length > 0) {
              onTocLoaded(outline);
            } else {
              // Provide lightweight page index TOC when PDF has no outline
              onTocLoaded(
                Array.from({ length: doc.numPages }, (_, idx) => ({
                  id: `pdf-page-${idx + 1}`,
                  label: `Page ${idx + 1}`,
                  page: idx + 1,
                  level: 0,
                }))
              );
            }
          }
        } catch (err) {
          if (!cancelled) {
            setError(
              err instanceof Error
                ? err.message
                : 'Unable to open PDF document.'
            );
          }
        }
      };

      void load();

      return () => {
        cancelled = true;
        clearPulse();
        renderedPagesRef.current.clear();
        setPdfDoc(null);
        if (loadedDoc) {
          void loadedDoc.destroy().catch(() => undefined);
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bookRecord.id, buffer]);

    const captureContinuousScrollAnchor = useCallback(
      (root: HTMLElement): { page: number; offsetRatio: number } | null => {
        const rootRect = root.getBoundingClientRect();
        if (rootRect.height <= 0) return null;
        const pageEls = root.querySelectorAll<HTMLElement>('[data-pdf-page]');
        if (pageEls.length === 0) return null;

        const focusY = rootRect.top + rootRect.height * 0.3;
        let bestPage = 1;
        let bestRatio = 0;
        let bestDistance = Infinity;
        let maxVisibleOverlap = -1;

        pageEls.forEach((el) => {
          const p = Number(el.dataset.pdfPage ?? '0');
          if (!p) return;
          const rect = el.getBoundingClientRect();
          const h = Math.max(1, rect.height);
          const overlap = Math.max(
            0,
            Math.min(rect.bottom, rootRect.bottom) - Math.max(rect.top, rootRect.top)
          );
          if (focusY >= rect.top && focusY <= rect.bottom) {
            bestPage = p;
            bestRatio = Math.max(0, Math.min(1, (rootRect.top - rect.top) / h));
            bestDistance = 0;
            maxVisibleOverlap = Infinity;
            return;
          }
          if (overlap > maxVisibleOverlap) {
            maxVisibleOverlap = overlap;
            bestPage = p;
            bestRatio = Math.max(0, Math.min(1, (rootRect.top - rect.top) / h));
          } else if (overlap === 0 && maxVisibleOverlap <= 0) {
            const dist = Math.min(
              Math.abs(rect.top - focusY),
              Math.abs(rect.bottom - focusY)
            );
            if (dist < bestDistance) {
              bestDistance = dist;
              bestPage = p;
              bestRatio = 0;
            }
          }
        });

        return { page: bestPage, offsetRatio: bestRatio };
      },
      []
    );

    const lockProgrammaticScroll = useCallback((ms = 420) => {
      programmaticScrollLockRef.current = true;
      window.clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = window.setTimeout(() => {
        programmaticScrollLockRef.current = false;
      }, ms);
    }, []);

    useEffect(() => {
      return () => {
        window.clearTimeout(programmaticTimerRef.current);
        window.clearTimeout(pulseTimerRef.current);
      };
    }, []);

    const completePdfNavigation = useCallback(
      (pageNum: number, req: ReaderNavigationRequest, navRev: number) => {
        if (navRev !== navRevisionRef.current) return;
        const root = containerRef.current;
        const pageWrapper = root?.querySelector<HTMLElement>(
          `[data-pdf-page="${pageNum}"]`
        );
        if (!root || !pageWrapper) return;

        const reducedMotion =
          typeof document !== 'undefined' &&
          (document.documentElement.dataset.reducedMotion === 'true' ||
            window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

        const rootRect = root.getBoundingClientRect();
        const wrapperRect = pageWrapper.getBoundingClientRect();
        const rects = req.pdfRects;

        if (rects && rects.length > 0 && wrapperRect.height > 0) {
          const minTop = Math.min(...rects.map((r) => r.top));
          const maxBottom = Math.max(...rects.map((r) => r.top + r.height));
          const minLeft = Math.min(...rects.map((r) => r.left));
          const maxRight = Math.max(...rects.map((r) => r.left + r.width));
          const targetCenterY =
            wrapperRect.top + ((minTop + maxBottom) / 2) * wrapperRect.height;
          const desiredY =
            rootRect.top +
            Math.min(rootRect.height * 0.36, Math.max(48, rootRect.height * 0.32));
          const deltaY = targetCenterY - desiredY;
          const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
          const nextTop = Math.max(
            0,
            Math.min(maxTop, root.scrollTop + deltaY)
          );

          let nextLeft = root.scrollLeft;
          if (root.scrollWidth > root.clientWidth + 4) {
            const leftPx = wrapperRect.left + minLeft * wrapperRect.width;
            const rightPx = wrapperRect.left + maxRight * wrapperRect.width;
            if (leftPx < rootRect.left + 12 || rightPx > rootRect.right - 12) {
              const centerX =
                wrapperRect.left +
                ((minLeft + maxRight) / 2) * wrapperRect.width;
              const deltaX = centerX - (rootRect.left + rootRect.width / 2);
              const maxLeft = Math.max(0, root.scrollWidth - root.clientWidth);
              nextLeft = Math.max(0, Math.min(maxLeft, root.scrollLeft + deltaX));
            }
          }

          lockProgrammaticScroll(500);
          root.scrollTo({
            top: nextTop,
            left: nextLeft,
            behavior: reducedMotion ? 'auto' : 'smooth',
          });
          scrollAnchorRef.current = {
            page: pageNum,
            offsetRatio: Math.max(0, Math.min(1, minTop)),
          };
        } else if (req.scrollRatio !== undefined && wrapperRect.height > 0) {
          const targetY =
            wrapperRect.top + req.scrollRatio * wrapperRect.height;
          const desiredY = rootRect.top + rootRect.height * 0.36;
          const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
          const nextTop = Math.max(
            0,
            Math.min(maxTop, root.scrollTop + (targetY - desiredY))
          );
          lockProgrammaticScroll(500);
          root.scrollTo({
            top: nextTop,
            behavior: reducedMotion ? 'auto' : 'smooth',
          });
          scrollAnchorRef.current = {
            page: pageNum,
            offsetRatio: req.scrollRatio,
          };
        } else if (readerSettings.pdfMode === 'continuous') {
          const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
          const nextTop = Math.max(
            0,
            Math.min(maxTop, root.scrollTop + (wrapperRect.top - rootRect.top - 16))
          );
          lockProgrammaticScroll(500);
          root.scrollTo({
            top: nextTop,
            behavior: reducedMotion ? 'auto' : 'smooth',
          });
          scrollAnchorRef.current = { page: pageNum, offsetRatio: 0 };
        } else {
          root.scrollTo({ top: 0, behavior: 'auto' });
        }

        if (req.kind === 'bookmark' || req.kind === 'highlight') {
          window.clearTimeout(pulseTimerRef.current);
          setActivePulse({
            pageNumber: pageNum,
            rects: req.pdfRects,
            scrollRatio: req.scrollRatio,
          });
          pulseTimerRef.current = window.setTimeout(() => {
            if (navRevisionRef.current === navRev) {
              setActivePulse(null);
            }
          }, 1400);
        }
      },
      [readerSettings.pdfMode, lockProgrammaticScroll]
    );

    const navigateToTarget = useCallback(
      (req: ReaderNavigationRequest) => {
        if (!pdfDoc) return;
        const navRev = ++navRevisionRef.current;
        clearPulse();
        const clamped = Math.max(1, Math.min(numPages, req.page ?? 1));
        pendingNavRef.current = { req, targetPage: clamped, navRev };
        scrollAnchorRef.current = {
          page: clamped,
          offsetRatio: req.scrollRatio ?? 0,
        };

        if (readerSettings.pdfMode === 'continuous') {
          lockProgrammaticScroll(500);
          setVisiblePages((prev) => {
            const next = new Set(prev);
            for (
              let p = Math.max(1, clamped - 1);
              p <= Math.min(numPages, clamped + 1);
              p++
            ) {
              next.add(p);
            }
            return next;
          });
        }
        currentPageRef.current = clamped;
        setCurrentPage(clamped);

        const expectedKey = `${containerWidth}|${readerSettings.pdfScale}`;
        if (renderedPagesRef.current.get(clamped) === expectedKey) {
          pendingNavRef.current = null;
          requestAnimationFrame(() => {
            completePdfNavigation(clamped, req, navRev);
          });
        }
      },
      [
        pdfDoc,
        numPages,
        readerSettings.pdfMode,
        readerSettings.pdfScale,
        containerWidth,
        clearPulse,
        lockProgrammaticScroll,
        completePdfNavigation,
      ]
    );

    const handlePageRendered = useCallback(
      (pageNumber: number, renderKey: string) => {
        renderedPagesRef.current.set(pageNumber, renderKey);
        if (numPages === 1 && containerRef.current) {
          const el = containerRef.current;
          const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
          const ratio =
            maxScroll > 0
              ? Math.min(1, Math.max(0, el.scrollTop / maxScroll))
              : 0;
          setSinglePageScroll((prev) =>
            Math.abs(prev.maxScroll - maxScroll) <= 4 &&
            Math.abs(prev.scrollRatio - ratio) < 0.02
              ? prev
              : { maxScroll, scrollRatio: ratio }
          );
        }
        const pending = pendingNavRef.current;
        if (pending && pending.targetPage === pageNumber) {
          pendingNavRef.current = null;
          requestAnimationFrame(() => {
            completePdfNavigation(pageNumber, pending.req, pending.navRev);
          });
        }
      },
      [numPages, completePdfNavigation]
    );

    const handlePageUnrendered = useCallback((pageNumber: number) => {
      renderedPagesRef.current.delete(pageNumber);
    }, []);

    // Jump to explicit page/coordinates when route jump target changes
    useEffect(() => {
      if (!initialJump?.page || !pdfDoc) return;
      if (lastHandledJumpKeyRef.current === initialJump.requestKey) return;
      lastHandledJumpKeyRef.current = initialJump.requestKey;
      navigateToTarget(initialJump);
    }, [initialJump, pdfDoc, navigateToTarget]);

    // Track container width cleanly whenever PDF container mounts or resizes.
    // Ignore sub-2px fluctuations and pure viewport-height changes (F11 chrome toggling)
    // so zoom scale and canvas rendering remain completely untouched.
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      let restoreFrame = 0;
      const update = () => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w <= 0) return;

        const prevW = lastObservedSizeRef.current.w;
        const prevH = lastObservedSizeRef.current.h;
        if (prevW === 0) {
          lastObservedSizeRef.current = { w, h };
          setContainerWidth(w);
          return;
        }

        const widthChanged = Math.abs(w - prevW) > 2;
        const heightChanged = Math.abs(h - prevH) > 2;
        lastObservedSizeRef.current = { w, h };

        if (!widthChanged) {
          if (heightChanged) {
            // Brief guard so browser scroll clamping on shorter viewports cannot flip currentPage
            lockProgrammaticScroll(180);
            if (numPages === 1) {
              const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
              const ratio =
                maxScroll > 0
                  ? Math.min(1, Math.max(0, el.scrollTop / maxScroll))
                  : 0;
              setSinglePageScroll((prev) =>
                Math.abs(prev.maxScroll - maxScroll) <= 4 &&
                Math.abs(prev.scrollRatio - ratio) < 0.02
                  ? prev
                  : { maxScroll, scrollRatio: ratio }
              );
            }
          }
          return;
        }

        const anchor =
          readerSettings.pdfMode === 'continuous'
            ? captureContinuousScrollAnchor(el) ?? scrollAnchorRef.current
            : null;
        if (anchor) {
          scrollAnchorRef.current = anchor;
        }

        setContainerWidth(w);

        if (anchor && readerSettings.pdfMode === 'continuous') {
          lockProgrammaticScroll(240);
          window.cancelAnimationFrame(restoreFrame);
          restoreFrame = window.requestAnimationFrame(() => {
            restoreFrame = window.requestAnimationFrame(() => {
              const target = el.querySelector<HTMLElement>(
                `[data-pdf-page="${anchor.page}"]`
              );
              if (target) {
                const containerTop = el.getBoundingClientRect().top;
                const targetRect = target.getBoundingClientRect();
                const desiredTop =
                  el.scrollTop +
                  (targetRect.top - containerTop) +
                  targetRect.height * anchor.offsetRatio;
                el.scrollTop = Math.max(0, desiredTop);
              }
            });
          });
        }
      };
      let delayedTimer: number | undefined;
      update();
      const unsubFs = subscribeFullscreenAndOrientationChange(() => {
        window.clearTimeout(delayedTimer);
        delayedTimer = window.setTimeout(update, 120);
      });
      const onWindowResize = () => update();
      window.addEventListener('resize', onWindowResize);
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => {
        window.clearTimeout(delayedTimer);
        window.cancelAnimationFrame(restoreFrame);
        unsubFs();
        window.removeEventListener('resize', onWindowResize);
        ro.disconnect();
      };
    }, [
      pdfDoc,
      numPages,
      readerSettings.pdfMode,
      captureContinuousScrollAnchor,
      lockProgrammaticScroll,
    ]);

    // Persist progress whenever currentPage (or scroll depth on a 1-page PDF) updates
    useEffect(() => {
      if (!pdfDoc) return;
      const pct = computePdfProgressPercentage({
        page: currentPage,
        numPages,
        maxScroll: singlePageScroll.maxScroll,
        scrollRatio: singlePageScroll.scrollRatio,
      });
      onLocationChange({
        page: currentPage,
        totalPages: numPages,
        percentage: pct,
        label: `Page ${currentPage} of ${numPages}`,
      });
    }, [
      currentPage,
      numPages,
      pdfDoc,
      singlePageScroll.maxScroll,
      singlePageScroll.scrollRatio,
      onLocationChange,
    ]);

    // Intersection observer for lazy page rendering in continuous mode
    useEffect(() => {
      if (readerSettings.pdfMode !== 'continuous' || !pdfDoc) return;
      const root = containerRef.current;
      if (!root) return;

      const io = new IntersectionObserver(
        (entries) => {
          setVisiblePages((prev) => {
            const next = new Set(prev);
            for (const entry of entries) {
              const p = Number(
                (entry.target as HTMLElement).dataset.pdfPage ?? '0'
              );
              if (!p) continue;
              if (entry.isIntersecting) {
                next.add(p);
              } else {
                next.delete(p);
              }
            }
            return next;
          });
        },
        { root, rootMargin: '400px 0px', threshold: 0.05 }
      );

      root
        .querySelectorAll('[data-pdf-page]')
        .forEach((node) => io.observe(node));

      return () => io.disconnect();
    }, [readerSettings.pdfMode, pdfDoc, numPages]);

    const clearSelection = useCallback(() => {
      window.getSelection()?.removeAllRanges();
      containerRef.current
        ?.querySelectorAll('.textLayer.selecting')
        .forEach((el) => el.classList.remove('selecting'));
    }, []);

    const goToPage = useCallback(
      (pageNum: number) => {
        navRevisionRef.current += 1;
        pendingNavRef.current = null;
        clearPulse();
        clearSelection();
        const clamped = Math.max(1, Math.min(numPages, pageNum));
        if (clamped !== currentPageRef.current && readerSettings.pdfMode === 'single') {
          triggerTurn(clamped > currentPageRef.current ? 'next' : 'prev');
        }
        currentPageRef.current = clamped;
        setCurrentPage(clamped);
        scrollAnchorRef.current = { page: clamped, offsetRatio: 0 };
        if (readerSettings.pdfMode === 'continuous') {
          lockProgrammaticScroll();
          setVisiblePages((prev) => new Set(prev).add(clamped));
          const el = containerRef.current?.querySelector(
            `[data-pdf-page="${clamped}"]`
          );
          el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          containerRef.current?.scrollTo({ top: 0 });
        }
      },
      [
        numPages,
        readerSettings.pdfMode,
        clearPulse,
        clearSelection,
        lockProgrammaticScroll,
        triggerTurn,
      ]
    );
    goToPageRef.current = goToPage;

    useImperativeHandle(
      ref,
      () => ({
        prev: () => goToPage(currentPageRef.current - 1),
        next: () => goToPage(currentPageRef.current + 1),
        goToPage,
        navigateToTarget,
        clearSelection,
        search: async (query: string) => {
          if (!pdfDoc || query.trim().length < 2) return [];
          const needle = query.trim().toLowerCase();
          const matches: SearchMatch[] = [];

          for (let p = 1; p <= pdfDoc.numPages; p++) {
            if (matches.length >= 60) break;
            let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
            try {
              page = await pdfDoc.getPage(p);
              const content = await page.getTextContent();
              const pageText = content.items
                .map((item) => ('str' in item ? item.str : ''))
                .join(' ');
              const lower = pageText.toLowerCase();
              let pos = 0;
              while (pos < lower.length && matches.length < 60) {
                const idx = lower.indexOf(needle, pos);
                if (idx === -1) break;
                const start = Math.max(0, idx - 42);
                const end = Math.min(pageText.length, idx + needle.length + 68);
                matches.push({
                  id: `pdf-match-${p}-${idx}`,
                  page: p,
                  locationLabel: `Page ${p}`,
                  excerpt: `${start > 0 ? '…' : ''}${pageText
                    .slice(start, end)
                    .trim()}${end < pageText.length ? '…' : ''}`,
                });
                pos = idx + needle.length;
              }
            } catch {
              // Skip unreadable page
            } finally {
              try {
                page?.cleanup();
              } catch {
                // Ignore
              }
            }
          }
          return matches;
        },
      }),
      [pdfDoc, goToPage, navigateToTarget, clearSelection]
    );

    const highlightsByPage = useMemo(() => {
      const map = new Map<number, Highlight[]>();
      for (const hl of highlights) {
        if (hl.pageNumber === undefined) continue;
        const arr = map.get(hl.pageNumber);
        if (arr) arr.push(hl);
        else map.set(hl.pageNumber, [hl]);
      }
      return map;
    }, [highlights]);

    const handleCanvasSelectText = useCallback(
      (params: {
        draft: SelectionDraft;
        pageNumber: number;
        rects: PdfHighlightRect[];
      }) => {
        onSelectText({
          ...params,
          percentage: computePdfProgressPercentage({
            page: params.pageNumber,
            numPages,
            maxScroll: singlePageScroll.maxScroll,
            scrollRatio: singlePageScroll.scrollRatio,
          }),
        });
      },
      [
        onSelectText,
        numPages,
        singlePageScroll.maxScroll,
        singlePageScroll.scrollRatio,
      ]
    );

    useEffect(() => {
      return () => {
        window.cancelAnimationFrame(continuousScrollRafRef.current);
      };
    }, []);

    if (error) {
      return (
        <div className="flex h-full items-center justify-center p-8 text-center">
          <div className="max-w-md space-y-2">
            <p className="font-editorial text-xl font-semibold">
              Unable to render PDF
            </p>
            <p className="text-sm opacity-75">{error}</p>
          </div>
        </div>
      );
    }

    if (!pdfDoc) {
      return (
        <div className="flex h-full items-center justify-center">
          <span className="text-xs uppercase tracking-widest opacity-60">
            Rendering PDF pages…
          </span>
        </div>
      );
    }

    const pagesToRender =
      readerSettings.pdfMode === 'single'
        ? [currentPage]
        : Array.from({ length: numPages }, (_, i) => i + 1);

    const canSwipeSingle =
      isSingleMode && readerSettings.pdfScale <= 1.05;

    return (
      <div className="relative h-full w-full overflow-hidden">
        <div ref={stageRef} className="h-full w-full">
          <div
            ref={containerRef}
            style={{ touchAction: canSwipeSingle ? 'pan-y' : 'auto' }}
            onPointerDown={(e) => {
              const sel = window.getSelection();
              tapTrackerRef.current.recordPointerDown(
                e.clientX,
                e.clientY,
                e.pointerType,
                sel
              );
              swipeCtrlRef.current.onPointerDown(e);
            }}
            onPointerMove={(e) => swipeCtrlRef.current.onPointerMove(e)}
            onPointerUp={(e) => swipeCtrlRef.current.onPointerUp(e)}
            onPointerCancel={() => swipeCtrlRef.current.onPointerCancel()}
            onTouchStart={(e) => swipeCtrlRef.current.onTouchStart(e)}
            onTouchMove={(e) => swipeCtrlRef.current.onTouchMove(e)}
            onTouchEnd={(e) => swipeCtrlRef.current.onTouchEnd(e)}
            onTouchCancel={() => swipeCtrlRef.current.onTouchCancel()}
            onClick={(e) => {
              if (swipeCtrlRef.current.wasRecentSwipe()) return;
              const { isCleanClick, pointerType } = tapTrackerRef.current.consumeTap(
                e.clientX,
                e.clientY,
                e.target,
                window.getSelection()
              );
              if (isCleanClick) onTapToggleChrome?.(pointerType);
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              onScrollActivity?.(el.scrollTop, el.clientHeight, el.scrollHeight);
              if (numPages === 1) {
                const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
                const ratio =
                  maxScroll > 0
                    ? Math.min(1, Math.max(0, el.scrollTop / maxScroll))
                    : 0;
                setSinglePageScroll((prev) =>
                  Math.abs(prev.maxScroll - maxScroll) <= 4 &&
                  Math.abs(prev.scrollRatio - ratio) < 0.02
                    ? prev
                    : { maxScroll, scrollRatio: ratio }
                );
              }
              if (
                readerSettings.pdfMode === 'continuous' &&
                !programmaticScrollLockRef.current
              ) {
                window.cancelAnimationFrame(continuousScrollRafRef.current);
                continuousScrollRafRef.current = window.requestAnimationFrame(() => {
                  const targetEl = containerRef.current;
                  if (!targetEl || programmaticScrollLockRef.current) return;
                  const anchor = captureContinuousScrollAnchor(targetEl);
                  if (anchor) {
                    scrollAnchorRef.current = anchor;
                    setCurrentPage((prev) => (prev === anchor.page ? prev : anchor.page));
                  }
                });
              }
            }}
            className="h-full w-full overflow-y-auto overflow-x-auto calm-scroll pt-16 pb-14 [@media(max-height:500px)]:pt-12 [@media(max-height:500px)]:pb-12 px-2 sm:px-4 space-y-5 sm:space-y-6"
          >
            {pagesToRender.map((pageNum) => (
              <div key={pageNum} className="space-y-1.5">
                <PdfPageCanvas
                  pdfDoc={pdfDoc}
                  pageNumber={pageNum}
                  containerWidth={containerWidth}
                  userScale={readerSettings.pdfScale}
                  defaultPageRatio={defaultPageRatio}
                  pdfFilter={tokens.pdfFilter}
                  adaptTheme={readerSettings.pdfAdaptTheme}
                  tokens={tokens}
                  highlights={highlightsByPage.get(pageNum) ?? EMPTY_PDF_HIGHLIGHTS}
                  pulseOverlay={
                    activePulse && activePulse.pageNumber === pageNum
                      ? activePulse
                      : null
                  }
                  isVisible={
                    readerSettings.pdfMode === 'single' ||
                    visiblePages.has(pageNum) ||
                    Math.abs(pageNum - currentPage) <= 1
                  }
                  onPageRendered={handlePageRendered}
                  onPageUnrendered={handlePageUnrendered}
                  onSelectText={handleCanvasSelectText}
                  onClickHighlight={onClickHighlight}
                />
                {readerSettings.pdfMode === 'continuous' && (
                  <p className="text-center text-[11px] opacity-55">
                    Page {pageNum} of {numPages}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
        {turnState && isSingleMode && (
          <div
            key={turnState.seq}
            aria-hidden="true"
            className={`imthereader-page-crease ${
              turnState.dir === 'next'
                ? 'imthereader-page-crease-next'
                : 'imthereader-page-crease-prev'
            }`}
          />
        )}
      </div>
    );
  }
),
  areReaderPropsEqual
);
PdfReaderView.displayName = 'PdfReaderView';
