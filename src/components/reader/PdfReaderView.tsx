import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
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
import { getNavPulseColors } from '../../themes/readingThemes';
import { createTapTracker } from '../../utils/readerGestures';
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
  onTapToggleChrome?: () => void;
  onScrollActivity?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => void;
}

interface PdfPulseState {
  pageNumber: number;
  kind: 'bookmark' | 'highlight';
  rects?: PdfHighlightRect[];
  scrollRatio?: number;
}

function computePdfPageTargetWidth(containerWidth: number): number {
  if (containerWidth < 640) {
    return Math.max(220, containerWidth - 20);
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
  onTapToggleChrome?: () => void;
  onScrollActivity?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => void;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = ({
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
  const activeRenderPromiseRef = useRef<Promise<unknown> | null>(null);
  const [dims, setDims] = useState<{ width: number; height: number } | null>(
    null
  );

  useEffect(() => {
    if (!isVisible) {
      onPageUnrendered?.(pageNumber);
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (textLayerRef.current) {
        textLayerRef.current.innerHTML = '';
      }
      return;
    }

    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let textLayerInstance: { cancel: () => void } | null = null;
    const renderKey = `${containerWidth}|${userScale}`;

    const renderPage = async () => {
      if (activeRenderPromiseRef.current) {
        await activeRenderPromiseRef.current.catch(() => undefined);
      }
      if (cancelled) return;

      let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
      try {
        const pdfjs = await ensurePdfWorker();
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
        activeRenderPromiseRef.current = renderTask.promise;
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
        activeRenderPromiseRef.current = null;
        try {
          page?.cleanup();
        } catch {
          // Ignore
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      onPageUnrendered?.(pageNumber);
      try {
        renderTask?.cancel();
      } catch {
        // Ignore
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // Ignore
      }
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
    const wrapper = pageWrapperRef.current;
    const textEl = textLayerRef.current;
    textEl?.classList.remove('selecting');
    if (!wrapper || !textEl) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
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

    const firstRect = clientRects[0];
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
        textLayerRef.current?.classList.add('selecting');
      }}
      onPointerCancel={() => {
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
};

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

export const PdfReaderView = forwardRef<PdfReaderHandle, PdfReaderViewProps>(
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
    const [containerWidth, setContainerWidth] = useState(() =>
      typeof window !== 'undefined' ? Math.min(window.innerWidth, 760) : 760
    );
    const [visiblePages, setVisiblePages] = useState<Set<number>>(
      () => new Set([initialJump?.page ?? bookRecord.progress.page ?? 1])
    );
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
            kind: req.kind,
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
        const pending = pendingNavRef.current;
        if (pending && pending.targetPage === pageNumber) {
          pendingNavRef.current = null;
          requestAnimationFrame(() => {
            completePdfNavigation(pageNumber, pending.req, pending.navRev);
          });
        }
      },
      [completePdfNavigation]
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
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => {
        window.cancelAnimationFrame(restoreFrame);
        ro.disconnect();
      };
    }, [
      pdfDoc,
      readerSettings.pdfMode,
      captureContinuousScrollAnchor,
      lockProgrammaticScroll,
    ]);

    // Persist progress whenever currentPage updates
    useEffect(() => {
      if (!pdfDoc) return;
      const pct = Math.round((currentPage / Math.max(1, numPages)) * 100);
      onLocationChange({
        page: currentPage,
        totalPages: numPages,
        percentage: pct,
        label: `Page ${currentPage} of ${numPages}`,
      });
    }, [currentPage, numPages, pdfDoc, onLocationChange]);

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
      ]
    );

    useImperativeHandle(
      ref,
      () => ({
        prev: () => goToPage(currentPage - 1),
        next: () => goToPage(currentPage + 1),
        goToPage,
        navigateToTarget,
        clearSelection,
        search: async (query: string) => {
          if (!pdfDoc || query.trim().length < 2) return [];
          const needle = query.trim().toLowerCase();
          const matches: SearchMatch[] = [];

          for (let p = 1; p <= pdfDoc.numPages; p++) {
            if (matches.length >= 60) break;
            try {
              const page = await pdfDoc.getPage(p);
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
            }
          }
          return matches;
        },
      }),
      [pdfDoc, currentPage, goToPage, navigateToTarget, clearSelection]
    );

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

    return (
      <div
        ref={containerRef}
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
          if (shouldToggle) onTapToggleChrome?.();
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          onScrollActivity?.(el.scrollTop, el.clientHeight, el.scrollHeight);
          if (
            readerSettings.pdfMode === 'continuous' &&
            !programmaticScrollLockRef.current
          ) {
            const anchor = captureContinuousScrollAnchor(el);
            if (anchor) {
              scrollAnchorRef.current = anchor;
              if (anchor.page !== currentPage) {
                setCurrentPage(anchor.page);
              }
            }
          }
        }}
        className="h-full w-full overflow-y-auto overflow-x-auto calm-scroll py-4 sm:py-6 px-2 sm:px-4 space-y-5 sm:space-y-6"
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
              highlights={highlights.filter((h) => h.pageNumber === pageNum)}
              pulseOverlay={
                activePulse && activePulse.pageNumber === pageNum
                  ? activePulse
                  : null
              }
              isVisible={
                readerSettings.pdfMode === 'single' ||
                visiblePages.has(pageNum) ||
                Math.abs(pageNum - currentPage) <= 2
              }
              onPageRendered={handlePageRendered}
              onPageUnrendered={handlePageUnrendered}
              onSelectText={(params) =>
                onSelectText({
                  ...params,
                  percentage: Math.round(
                    (params.pageNumber / Math.max(1, numPages)) * 100
                  ),
                })
              }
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
    );
  }
);
PdfReaderView.displayName = 'PdfReaderView';
