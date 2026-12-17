import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import ePub, {
  EpubCFI,
  type Book,
  type Contents,
  type NavItem,
  type Rendition,
} from 'epubjs';
import type {
  BookLocation,
  BookRecord,
  Highlight,
  HighlightColorId,
  ReaderNavigationRequest,
  ReaderSettings,
  ReadingThemeTokens,
  SearchMatch,
  TocItem,
} from '../../types';
import {
  COLUMN_WIDTH_MAP,
  getFontCss,
  getNavPulseColors,
} from '../../themes/readingThemes';
import {
  areReaderPropsEqual,
  createTapTracker,
  createUnifiedSwipeController,
  isPointInsideActiveSelection,
  subscribeFullscreenAndOrientationChange,
  type PageTurnDirection,
} from '../../utils/readerGestures';
import { usePageTurnTransition } from '../../hooks/usePageTurnTransition';
import type { SelectionDraft } from './HighlightPopover';

export interface ReaderEngineHandle {
  prev: () => void;
  next: () => void;
  goToCfiOrTarget: (
    target: string,
    options?: {
      kind?: 'bookmark' | 'highlight' | 'toc' | 'search';
      highlightId?: string;
    }
  ) => void;
  clearSelection: () => void;
  search: (query: string) => Promise<SearchMatch[]>;
}

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

interface InternalEpubView {
  index?: number;
  element?: HTMLElement;
  iframe?: HTMLIFrameElement;
  expand?: () => void;
  size?: (width?: number, height?: number) => void;
  pane?: {
    render?: () => void;
  };
  contents?: Contents;
}

interface EpubReaderViewProps {
  bookRecord: BookRecord;
  buffer: ArrayBuffer;
  readerSettings: ReaderSettings;
  tokens: ReadingThemeTokens;
  highlights: Highlight[];
  initialJump?: ReaderNavigationRequest;
  onTocLoaded: (toc: TocItem[]) => void;
  onLocationChange: (loc: BookLocation, activeHref?: string) => void;
  onCacheLocations: (locationsJson: string) => void;
  onSelectText: (params: {
    draft: SelectionDraft;
    cfiRange: string;
    locationLabel: string;
    percentage: number;
  }) => void;
  onClickHighlight: (highlight: Highlight, rect: { x: number; y: number }) => void;
  onTapToggleChrome: (pointerType?: string) => void;
  onSurfaceClick?: () => void;
  onBeforeKeyTurn?: () => void;
  onContentPointerDown?: (info: { insideSelection: boolean }) => void;
  onContentPointerEnd?: () => void;
  onPointerEdgeMove?: (clientY: number, clientX?: number) => void;
  onSelectionActivityChange?: (active: boolean) => void;
  onScrollActivity?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number
  ) => void;
  onShortcutKey?: (key: 't' | 'Escape') => void;
}

let cachedFontFaceCss: string | null = null;

function collectFontFaceCss(): string {
  if (cachedFontFaceCss !== null) return cachedFontFaceCss;
  const chunks: string[] = [];
  try {
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        const rules = sheet.cssRules;
        if (!rules) continue;
        for (const rule of Array.from(rules)) {
          if (rule instanceof CSSFontFaceRule) {
            // Ensure relative font urls resolve against parent origin
            const css = rule.cssText.replace(
              /url\((['"]?)\/(?!\/)/g,
              `url($1${window.location.origin}/`
            );
            chunks.push(css);
          }
        }
      } catch {
        // Cross-origin stylesheet guard
      }
    }
  } catch {
    // Ignore
  }
  const assembled = chunks.join('\n');
  if (assembled.length > 0) {
    cachedFontFaceCss = assembled;
  }
  return assembled;
}

function flattenNavItems(items: NavItem[], level = 0): TocItem[] {
  return items.map((item, idx) => ({
    id: item.id || `${level}-${idx}-${item.href}`,
    label: item.label.trim() || 'Untitled Section',
    href: item.href,
    level,
    children: item.subitems?.length
      ? flattenNavItems(item.subitems, level + 1)
      : undefined,
  }));
}

function findMatchingChapterLabel(
  toc: TocItem[],
  href?: string
): string | undefined {
  if (!href) return undefined;
  const cleanHref = href.split('#')[0];
  for (const item of toc) {
    const itemClean = item.href?.split('#')[0];
    if (
      itemClean &&
      (cleanHref.endsWith(itemClean) || itemClean.endsWith(cleanHref))
    ) {
      return item.label;
    }
    if (item.children) {
      const nested = findMatchingChapterLabel(item.children, href);
      if (nested) return nested;
    }
  }
  return undefined;
}

function expandCfiDisplayRange(doc: Document, rawRange: Range): Range {
  if (!rawRange.collapsed) return rawRange;

  const tryCreateSpan = (textNode: Text, start: number, end: number): Range | null => {
    const s = Math.max(0, Math.min(textNode.length, start));
    const e = Math.max(0, Math.min(textNode.length, end));
    if (e <= s || !textNode.textContent?.slice(s, e).trim()) return null;
    const r = doc.createRange();
    r.setStart(textNode, s);
    r.setEnd(textNode, e);
    return r;
  };

  if (rawRange.startContainer.nodeType === Node.TEXT_NODE) {
    const textNode = rawRange.startContainer as Text;
    const offset = rawRange.startOffset;
    const forward = tryCreateSpan(textNode, offset, offset + 90);
    if (forward) return forward;
    const backward = tryCreateSpan(textNode, offset - 70, offset);
    if (backward) return backward;
  }

  const anchorEl =
    rawRange.startContainer.nodeType === Node.ELEMENT_NODE
      ? (rawRange.startContainer as Element)
      : rawRange.startContainer.parentElement ?? doc.body;
  if (anchorEl) {
    const walker = doc.createTreeWalker(anchorEl, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text | null;
    while (node) {
      if (node.textContent && node.textContent.trim().length > 0) {
        const leadingWs = node.textContent.length - node.textContent.trimStart().length;
        const span = tryCreateSpan(node, leadingWs, leadingWs + 90);
        if (span) return span;
      }
      node = walker.nextNode() as Text | null;
    }
  }

  return rawRange;
}

function getRenditionViews(rendition: Rendition): InternalEpubView[] {
  const raw = rendition.views?.() as unknown;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as InternalEpubView[];
  const maybeAll = raw as { all?: () => InternalEpubView[]; _views?: InternalEpubView[] };
  if (typeof maybeAll.all === 'function') {
    return maybeAll.all() ?? [];
  }
  if (Array.isArray(maybeAll._views)) {
    return maybeAll._views;
  }
  return [];
}

function findMatchingEpubView(
  rendition: Rendition,
  target: string
): InternalEpubView | undefined {
  const views = getRenditionViews(rendition);
  if (views.length === 0) return undefined;
  try {
    const parsed = new EpubCFI(target);
    const match = views.find((v) => v.index === parsed.spinePos);
    if (match) return match;
  } catch {
    // Non-CFI target (e.g. href)
  }
  return views[0];
}

export const EpubReaderView = React.memo(
  forwardRef<ReaderEngineHandle, EpubReaderViewProps>(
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
      onCacheLocations,
      onSelectText,
      onClickHighlight,
      onTapToggleChrome,
      onSurfaceClick,
      onBeforeKeyTurn,
      onContentPointerDown,
      onContentPointerEnd,
      onPointerEdgeMove,
      onSelectionActivityChange,
      onScrollActivity,
      onShortcutKey,
    },
    ref
  ) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const bookRef = useRef<Book | null>(null);
    const renditionRef = useRef<Rendition | null>(null);
    const tocRef = useRef<TocItem[]>([]);
    const latestCfiRef = useRef<string | undefined>(
      initialJump?.cfi ?? bookRecord.progress.cfi
    );
    const latestLabelRef = useRef<string>(
      bookRecord.progress.label ?? 'Opening'
    );
    const latestPercentageRef = useRef<number>(
      bookRecord.progress.percentage ?? 0
    );
    const appliedHighlightIdsRef = useRef<
      Map<string, { cfi: string; color: HighlightColorId; isDark: boolean }>
    >(new Map());
    const layoutRevisionRef = useRef(0);
    const navRevisionRef = useRef(0);
    const lastHandledJumpKeyRef = useRef<string | undefined>(undefined);
    const isRealigningRef = useRef(false);
    const pendingAnchorCfiRef = useRef<string | undefined>(undefined);
    const pendingReadyNavRef = useRef<{
      target: string;
      kind: 'bookmark' | 'highlight' | 'toc' | 'search';
    } | null>(null);
    const lastAppliedKeyRef = useRef<string | null>(null);
    const lastObservedSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const activePulseCleanupRef = useRef<(() => void) | null>(null);
    const highlightsRef = useRef<Highlight[]>(highlights);
    highlightsRef.current = highlights;

    const settingsRef = useRef(readerSettings);
    settingsRef.current = readerSettings;
    const tokensRef = useRef(tokens);
    tokensRef.current = tokens;
    const onTapToggleChromeRef = useRef(onTapToggleChrome);
    onTapToggleChromeRef.current = onTapToggleChrome;
    const onSurfaceClickRef = useRef(onSurfaceClick);
    onSurfaceClickRef.current = onSurfaceClick;
    const onBeforeKeyTurnRef = useRef(onBeforeKeyTurn);
    onBeforeKeyTurnRef.current = onBeforeKeyTurn;
    const onContentPointerDownRef = useRef(onContentPointerDown);
    onContentPointerDownRef.current = onContentPointerDown;
    const onContentPointerEndRef = useRef(onContentPointerEnd);
    onContentPointerEndRef.current = onContentPointerEnd;
    const onPointerEdgeMoveRef = useRef(onPointerEdgeMove);
    onPointerEdgeMoveRef.current = onPointerEdgeMove;
    const onSelectionActivityChangeRef = useRef(onSelectionActivityChange);
    onSelectionActivityChangeRef.current = onSelectionActivityChange;
    const onScrollActivityRef = useRef(onScrollActivity);
    onScrollActivityRef.current = onScrollActivity;
    const onShortcutKeyRef = useRef(onShortcutKey);
    onShortcutKeyRef.current = onShortcutKey;
    const lastMarkClickRef = useRef(0);
    const pendingTurnDirRef = useRef<PageTurnDirection | null>(null);
    const isPaginated = readerSettings.epubFlow === 'paginated';
    const { stageRef, turnState, triggerTurn } = usePageTurnTransition(isPaginated);
    const triggerTurnRef = useRef(triggerTurn);
    triggerTurnRef.current = triggerTurn;
    const stageSwipeRef = useRef(
      createUnifiedSwipeController({
        isEnabled: () => settingsRef.current.epubFlow === 'paginated',
        getSelection: () => {
          try {
            const list = renditionRef.current?.getContents() as unknown as Contents[] | undefined;
            return list?.[0]?.window?.getSelection?.() ?? window.getSelection();
          } catch {
            return window.getSelection();
          }
        },
        onSwipe: (swipeDir) => {
          if (!renditionRef.current) return;
          navRevisionRef.current += 1;
          isRealigningRef.current = false;
          pendingAnchorCfiRef.current = undefined;
          pendingTurnDirRef.current = swipeDir;
          clearPulseOverlay();
          clearIframeSelection(renditionRef.current);
          onBeforeKeyTurnRef.current?.();
          if (swipeDir === 'next') void renditionRef.current.next();
          else void renditionRef.current.prev();
        },
      })
    );

    const clearPulseOverlay = useCallback(() => {
      activePulseCleanupRef.current?.();
      activePulseCleanupRef.current = null;
    }, []);

    const [ready, setReady] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);

    const applyStylesToContents = useCallback((contents: Contents) => {
      const doc = contents.document;
      if (!doc || !doc.head) return;

      const rs = settingsRef.current;
      const tk = tokensRef.current;
      const fontCss = getFontCss(rs.fontFamily);
      const colMaxWidth = COLUMN_WIDTH_MAP[rs.columnWidth].maxWidthPx;

      let fontStyleEl = doc.getElementById(
        'imthereader-fonts'
      ) as HTMLStyleElement | null;
      if (!fontStyleEl) {
        fontStyleEl = doc.createElement('style');
        fontStyleEl.id = 'imthereader-fonts';
        fontStyleEl.textContent = collectFontFaceCss();
        doc.head.appendChild(fontStyleEl);
      }

      let themeStyleEl = doc.getElementById(
        'imthereader-theme'
      ) as HTMLStyleElement | null;
      if (!themeStyleEl) {
        themeStyleEl = doc.createElement('style');
        themeStyleEl.id = 'imthereader-theme';
        doc.head.appendChild(themeStyleEl);
      }

      const isScrolled = rs.epubFlow === 'scrolled';
      themeStyleEl.textContent = `
        html, body {
          background-color: ${tk.background} !important;
          color: ${tk.primaryText} !important;
          font-family: ${fontCss} !important;
          font-size: ${rs.fontSize}px !important;
          line-height: ${rs.lineHeight} !important;
          letter-spacing: ${rs.letterSpacing}em !important;
          text-align: ${rs.textAlign} !important;
          -webkit-font-smoothing: antialiased;
          -webkit-text-size-adjust: 100% !important;
          text-size-adjust: 100% !important;
          touch-action: ${isScrolled ? 'auto' : 'pan-y'} !important;
          box-sizing: border-box;
        }
        body {
          -webkit-user-select: text;
          user-select: text;
          overflow-wrap: break-word;
          box-sizing: border-box !important;
          ${
            isScrolled
              ? `width: min(94%, ${colMaxWidth}px) !important; max-width: 100% !important; margin: 0 auto !important; padding: clamp(54px, 9vh, 66px) clamp(12px, 4vw, 24px) clamp(52px, 9vh, 64px) !important; box-sizing: border-box !important; overflow-x: hidden !important;`
              : `margin-top: 0 !important; margin-bottom: 0 !important; padding-top: clamp(50px, 8.5vh, 64px) !important; padding-bottom: clamp(46px, 8vh, 56px) !important;`
          }
        }
        img, svg, video, figure, canvas, table {
          max-width: 100% !important;
          height: auto !important;
          box-sizing: border-box !important;
        }
        pre, code {
          max-width: 100% !important;
          white-space: pre-wrap !important;
          overflow-wrap: anywhere !important;
        }
        p, li, blockquote, dd {
          font-family: ${fontCss} !important;
          font-size: ${rs.fontSize}px !important;
          line-height: ${rs.lineHeight} !important;
          letter-spacing: ${rs.letterSpacing}em !important;
          text-align: ${rs.textAlign} !important;
          color: ${tk.primaryText} !important;
          overflow-wrap: break-word;
        }
        p {
          margin-top: 0 !important;
          margin-bottom: ${rs.paragraphSpacing}em !important;
        }
        h1, h2, h3, h4, h5, h6 {
          color: ${tk.primaryText} !important;
          font-family: ${fontCss} !important;
          line-height: 1.28 !important;
          overflow-wrap: break-word;
        }
        h1, h2, .chapter-kicker {
          text-align: center !important;
        }
        a {
          color: ${tk.linkColor} !important;
        }
        ::selection {
          background: ${tk.selectionBg} !important;
          color: ${tk.selectionText} !important;
        }
        .chapter-kicker {
          color: ${tk.secondaryText} !important;
        }
      `;
    }, []);

    const clearIframeSelection = useCallback((rendition?: Rendition | null) => {
      const active = rendition ?? renditionRef.current;
      if (!active) return;
      try {
        const contentsList = active.getContents() as unknown as Contents[];
        contentsList.forEach((c) => {
          c.window?.getSelection()?.removeAllRanges();
        });
      } catch {
        // Ignore
      }
    }, []);

    const syncHighlightsOnRendition = useCallback(
      (rendition: Rendition, forceRebuild = false) => {
        const currentMap = appliedHighlightIdsRef.current;
        const incoming = highlightsRef.current;
        const incomingMap = new Map(incoming.map((h) => [h.id, h]));
        const currentIsDark = tokensRef.current.isDark;
        let didMutate = false;

        const currentViews = getRenditionViews(rendition);
        const safeRemoveAnnotation = (cfiRange: string) => {
          if (currentViews.length > 0) {
            rendition.annotations.remove(cfiRange, 'highlight');
            return;
          }
          const annMgr = rendition.annotations as unknown as {
            _annotations?: Record<string, { sectionIndex?: number }>;
            _annotationsBySectionIndex?: Record<number, string[]>;
          };
          const hash = encodeURI(`${cfiRange}highlight`);
          const entry = annMgr?._annotations?.[hash];
          if (entry) {
            const secIdx = entry.sectionIndex;
            if (
              secIdx !== undefined &&
              Array.isArray(annMgr._annotationsBySectionIndex?.[secIdx])
            ) {
              annMgr._annotationsBySectionIndex[secIdx] =
                annMgr._annotationsBySectionIndex[secIdx].filter((h) => h !== hash);
            }
            delete annMgr._annotations![hash];
          }
        };

        if (forceRebuild) {
          for (const [, meta] of Array.from(currentMap.entries())) {
            try {
              safeRemoveAnnotation(meta.cfi);
              didMutate = true;
            } catch {
              // Ignore
            }
          }
          currentMap.clear();
        } else {
          // Remove deleted, recolored, or theme-polarity-changed annotations in O(1)
          for (const [id, meta] of Array.from(currentMap.entries())) {
            const match = incomingMap.get(id);
            if (
              !match ||
              match.color !== meta.color ||
              meta.isDark !== currentIsDark
            ) {
              try {
                safeRemoveAnnotation(meta.cfi);
                didMutate = true;
              } catch {
                // Ignore
              }
              currentMap.delete(id);
            }
          }
        }

        // Add missing highlights from canonical CFI anchors
        for (const hl of incoming) {
          if (!hl.cfiRange || currentMap.has(hl.id)) continue;
          const swatch = tokensRef.current.highlightColors[hl.color];
          try {
            rendition.annotations.add(
              'highlight',
              hl.cfiRange,
              { highlightId: hl.id },
              () => {
                // Handled via markClicked
              },
              'imthereader-hl',
              {
                fill: swatch.swatch,
                'fill-opacity': currentIsDark ? '0.32' : '0.38',
                'mix-blend-mode': currentIsDark ? 'screen' : 'multiply',
              }
            );
            currentMap.set(hl.id, {
              cfi: hl.cfiRange,
              color: hl.color,
              isDark: currentIsDark,
            });
            didMutate = true;
          } catch {
            // Ignore invalid CFI on another spine section
          }
        }

        if (!didMutate) return;

        try {
          const views = getRenditionViews(rendition);
          views.forEach((v) => v.pane?.render?.());
        } catch {
          // Ignore
        }
      },
      []
    );

    const arriveAtTarget = useCallback(
      async (
        rendition: Rendition,
        container: HTMLElement,
        target: string,
        kind: 'bookmark' | 'highlight' | 'toc' | 'search',
        navRev: number
      ) => {
        if (navRev !== navRevisionRef.current || renditionRef.current !== rendition) {
          return;
        }

        const isPaginatedFlow = settingsRef.current.epubFlow === 'paginated';
        if (isPaginatedFlow) {
          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          const initialScrollW = epubScroller?.scrollWidth ?? 0;
          let prevScrollW = -1;
          let stableFrames = 0;
          for (let i = 0; i < 6; i++) {
            if (
              navRev !== navRevisionRef.current ||
              renditionRef.current !== rendition
            ) {
              return;
            }
            const views = getRenditionViews(rendition);
            views.forEach((v) => {
              if (v.contents && v.iframe) {
                v.expand?.();
              }
            });
            await waitAnimationFrame();
            const curScrollW = epubScroller?.scrollWidth ?? 0;
            if (curScrollW > 0 && curScrollW === prevScrollW) {
              stableFrames += 1;
              if (stableFrames >= 2) break;
            } else {
              stableFrames = 0;
            }
            prevScrollW = curScrollW;
          }
          if (
            navRev !== navRevisionRef.current ||
            renditionRef.current !== rendition
          ) {
            return;
          }
          if (
            epubScroller &&
            epubScroller.scrollWidth > initialScrollW + 4
          ) {
            await rendition.display(target);
            if (
              navRev !== navRevisionRef.current ||
              renditionRef.current !== rendition
            ) {
              return;
            }
          }
        }

        const view = findMatchingEpubView(rendition, target);
        const contents = view?.contents;
        if (!view || !contents?.document) return;

        try {
          const fonts = contents.document.fonts;
          if (fonts && fonts.status !== 'loaded') {
            await fonts.ready;
          }
        } catch {
          // Proceed even if fonts check is unavailable
        }
        if (
          navRev !== navRevisionRef.current ||
          renditionRef.current !== rendition
        ) {
          return;
        }

        syncHighlightsOnRendition(rendition, false);
        await waitAnimationFrame();
        if (
          navRev !== navRevisionRef.current ||
          renditionRef.current !== rendition
        ) {
          return;
        }

        if (kind === 'toc') return;

        let rawRange: Range | undefined;
        try {
          rawRange = contents.range(target);
        } catch {
          rawRange = undefined;
        }
        if (!rawRange) return;

        const displayRange = expandCfiDisplayRange(contents.document, rawRange);
        let rects = Array.from(displayRange.getClientRects()).filter(
          (r) => r.width > 1 && r.height > 1 && r.height < 180
        );
        if (rects.length === 0) {
          const fallbackRect = displayRange.getBoundingClientRect();
          if (fallbackRect.width > 1 && fallbackRect.height > 1) {
            rects = [fallbackRect];
          }
        }
        if (rects.length === 0) return;

        if (!isPaginatedFlow && view.iframe) {
          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          if (epubScroller) {
            const scrollerRect = epubScroller.getBoundingClientRect();
            const iframeRect = view.iframe.getBoundingClientRect();
            const firstRect = rects[0];
            const targetViewportY = iframeRect.top + firstRect.top;
            const desiredY =
              scrollerRect.top +
              Math.min(
                scrollerRect.height * 0.36,
                Math.max(48, scrollerRect.height * 0.32)
              );
            const deltaY = targetViewportY - desiredY;
            const maxTop = Math.max(
              0,
              epubScroller.scrollHeight - epubScroller.clientHeight
            );
            const nextTop = Math.max(
              0,
              Math.min(maxTop, epubScroller.scrollTop + deltaY)
            );
            if (Math.abs(deltaY) > 10) {
              epubScroller.scrollTop = nextTop;
              await waitAnimationFrame();
              if (
                navRev !== navRevisionRef.current ||
                renditionRef.current !== rendition
              ) {
                return;
              }
            }
          }
        }

        if (!view.element || !view.iframe) return;

        // Recompute client rects after any contextual scroll adjustment
        let finalRects = Array.from(displayRange.getClientRects()).filter(
          (r) => r.width > 1 && r.height > 1 && r.height < 180
        );
        if (finalRects.length === 0) {
          const fallbackRect = displayRange.getBoundingClientRect();
          if (fallbackRect.width > 1 && fallbackRect.height > 1) {
            finalRects = [fallbackRect];
          }
        }
        if (finalRects.length === 0) return;

        clearPulseOverlay();

        const viewRect = view.element.getBoundingClientRect();
        const iframeRect = view.iframe.getBoundingClientRect();
        const pulseColors = getNavPulseColors(tokensRef.current);

        const layer = document.createElement('div');
        layer.className = 'imthereader-nav-pulse-layer';
        layer.setAttribute('data-imthereader-nav-pulse', 'true');
        layer.setAttribute('aria-hidden', 'true');
        layer.style.setProperty('--nav-pulse-bg', pulseColors.bg);
        layer.style.setProperty('--nav-pulse-ring', pulseColors.ring);

        for (const r of finalRects) {
          const span = document.createElement('span');
          span.className = 'imthereader-pulse-rect';
          span.style.left = `${iframeRect.left - viewRect.left + r.left - 2}px`;
          span.style.top = `${iframeRect.top - viewRect.top + r.top - 1}px`;
          span.style.width = `${r.width + 4}px`;
          span.style.height = `${r.height + 2}px`;
          layer.appendChild(span);
        }

        view.element.appendChild(layer);
        const timer = window.setTimeout(() => {
          layer.remove();
          if (activePulseCleanupRef.current === cleanup) {
            activePulseCleanupRef.current = null;
          }
        }, 1400);

        const cleanup = () => {
          window.clearTimeout(timer);
          layer.remove();
        };
        activePulseCleanupRef.current = cleanup;
      },
      [clearPulseOverlay, syncHighlightsOnRendition]
    );

    const navigateToTarget = useCallback(
      async (
        target: string,
        kind: 'bookmark' | 'highlight' | 'toc' | 'search' = 'toc'
      ) => {
        const rendition = renditionRef.current;
        const container = containerRef.current;
        if (!rendition || !container) {
          pendingReadyNavRef.current = { target, kind };
          return;
        }
        pendingReadyNavRef.current = null;

        const navRev = ++navRevisionRef.current;
        isRealigningRef.current = false;
        pendingAnchorCfiRef.current = undefined;
        clearPulseOverlay();
        clearIframeSelection(rendition);

        try {
          await rendition.display(target);
          await arriveAtTarget(rendition, container, target, kind, navRev);
        } catch {
          // Ignore stale/cancelled navigation errors
        }
      },
      [arriveAtTarget, clearIframeSelection, clearPulseOverlay]
    );

    const realignRenditionLayout = useCallback(
      async (
        rendition: Rendition,
        container: HTMLElement,
        reason: 'resize' | 'style' = 'style'
      ) => {
        clearPulseOverlay();
        const rev = ++layoutRevisionRef.current;
        const startNavRev = navRevisionRef.current;
        if (reason === 'style') {
          pendingAnchorCfiRef.current = latestCfiRef.current;
        } else if (!pendingAnchorCfiRef.current && latestCfiRef.current) {
          pendingAnchorCfiRef.current = latestCfiRef.current;
        }
        const anchorCfi = pendingAnchorCfiRef.current;

        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w <= 0 || h <= 0) return;

        // In scrolled flow, pure viewport-height changes (e.g. F11 chrome toggling, toolbars)
        // never change line wrapping. Adjust the scroll viewport height in place without
        // clearing or recreating iframes so reading scroll stays pixel-identical.
        if (reason === 'resize' && settingsRef.current.epubFlow === 'scrolled') {
          const manager = (
            rendition as unknown as {
              manager?: {
                _stageSize?: { width: number; height: number };
                container?: HTMLElement;
              };
            }
          ).manager;
          const stage = manager?._stageSize;
          if (stage && Math.abs(stage.width - w) <= 2) {
            const epubScroller = (manager?.container ??
              container.querySelector('.epub-container')) as HTMLElement | null;
            if (epubScroller) {
              const prevTop = epubScroller.scrollTop;
              epubScroller.style.height = `${h}px`;
              stage.height = h;
              const maxTop = Math.max(0, epubScroller.scrollHeight - h);
              const targetTop = Math.min(prevTop, maxTop);
              if (Math.abs(epubScroller.scrollTop - targetTop) > 1) {
                epubScroller.scrollTop = targetTop;
              }
              await waitAnimationFrame();
              if (
                rev === layoutRevisionRef.current &&
                navRevisionRef.current === startNavRev &&
                renditionRef.current === rendition
              ) {
                pendingAnchorCfiRef.current = undefined;
              }
              return;
            }
          }
        }

        let contentsList: Contents[] = [];
        try {
          contentsList = rendition.getContents() as unknown as Contents[];
          contentsList.forEach((c) => applyStylesToContents(c));
        } catch {
          return;
        }

        try {
          await Promise.all(
            contentsList.map((c) => {
              const fonts = c.document?.fonts;
              if (!fonts || fonts.status === 'loaded') return Promise.resolve();
              return fonts.ready;
            })
          );
        } catch {
          // Proceed even if fonts check is unavailable
        }
        if (
          rev !== layoutRevisionRef.current ||
          navRevisionRef.current !== startNavRev ||
          renditionRef.current !== rendition
        ) {
          return;
        }

        await waitAnimationFrame();
        await waitAnimationFrame();
        if (
          rev !== layoutRevisionRef.current ||
          navRevisionRef.current !== startNavRev ||
          renditionRef.current !== rendition
        ) {
          return;
        }

        const currentW = container.clientWidth;
        const currentH = container.clientHeight;
        isRealigningRef.current = true;
        try {
          if (currentW > 0 && currentH > 0) {
            const manager = (
              rendition as unknown as {
                manager?: {
                  _stageSize?: { width: number; height: number };
                  _bounds?: DOMRect | { width: number; height: number };
                  stage?: {
                    size: (w?: number, h?: number) => { width: number; height: number };
                    settings?: { width?: number | string; height?: number | string };
                  };
                  settings?: { gap?: number };
                  viewSettings?: { width: number; height: number };
                  layout?: { name?: string };
                  updateLayout?: () => void;
                  bounds?: () => DOMRect | { width: number; height: number };
                  views?: { show?: () => void };
                };
              }
            ).manager;
            const rendSettings = (
              rendition as unknown as {
                settings?: { width?: number; height?: number; gap?: number };
              }
            ).settings;
            const activeViews = getRenditionViews(rendition);
            const canResizeInPlace =
              activeViews.length > 0 &&
              activeViews.every((v) => Boolean(v.contents && v.iframe)) &&
              Boolean(manager?.stage) &&
              typeof manager?.updateLayout === 'function' &&
              manager?.layout?.name !== 'pre-paginated';

            if (canResizeInPlace && manager?.stage) {
              const nextGap = currentW < 640 ? 16 : 32;
              if (rendSettings) {
                rendSettings.width = currentW;
                rendSettings.height = currentH;
                rendSettings.gap = nextGap;
              }
              if (manager.stage.settings) {
                manager.stage.settings.width = currentW;
                manager.stage.settings.height = currentH;
              }
              const stageSize = manager.stage.size(currentW, currentH);
              manager._stageSize = stageSize;
              if (manager.bounds) {
                manager._bounds = manager.bounds();
              }
              if (manager.settings) {
                manager.settings.gap = nextGap;
              }
              if (manager.viewSettings) {
                manager.viewSettings.width = stageSize.width;
                manager.viewSettings.height = stageSize.height;
              }
              activeViews.forEach((v) => {
                if (v.contents && v.iframe) {
                  v.size?.(stageSize.width, stageSize.height);
                }
              });
              manager.updateLayout?.();
              manager.views?.show?.();
            } else {
              (
                rendition.resize as (
                  width: number,
                  height: number,
                  epubcfi?: string
                ) => void
              )(currentW, currentH, anchorCfi);
            }
          }

          if (
            rev !== layoutRevisionRef.current ||
            navRevisionRef.current !== startNavRev ||
            renditionRef.current !== rendition
          ) {
            return;
          }

          try {
            const refreshedContents =
              rendition.getContents() as unknown as Contents[];
            refreshedContents.forEach((c) => applyStylesToContents(c));
            await Promise.all(
              refreshedContents.map((c) => {
                const fonts = c.document?.fonts;
                if (!fonts || fonts.status === 'loaded') return Promise.resolve();
                return fonts.ready;
              })
            );
          } catch {
            // Proceed even if fonts check is unavailable
          }

          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          let prevScrollW = -1;
          let stableFrames = 0;
          for (let i = 0; i < 10; i++) {
            if (
              rev !== layoutRevisionRef.current ||
              navRevisionRef.current !== startNavRev ||
              renditionRef.current !== rendition
            ) {
              return;
            }
            const views = getRenditionViews(rendition);
            views.forEach((v) => {
              if (v.contents && v.iframe) {
                v.expand?.();
              }
            });
            await waitAnimationFrame();
            const curScrollW = epubScroller?.scrollWidth ?? 0;
            if (curScrollW > 0 && curScrollW === prevScrollW) {
              stableFrames += 1;
              if (stableFrames >= 2) break;
            } else {
              stableFrames = 0;
            }
            prevScrollW = curScrollW;
          }

          if (
            rev !== layoutRevisionRef.current ||
            navRevisionRef.current !== startNavRev ||
            renditionRef.current !== rendition
          ) {
            return;
          }

          // Now that full column scrollWidth is established, re-align cleanly
          // to anchorCfi without recreating views.
          isRealigningRef.current = false;
          if (anchorCfi) {
            await rendition.display(anchorCfi);
          }
          const finalViews = getRenditionViews(rendition);
          finalViews.forEach((v) => {
            if (v.element) v.element.style.visibility = 'visible';
            if (v.iframe) v.iframe.style.visibility = 'visible';
            v.pane?.render?.();
          });
        } catch {
          // Ignore
        } finally {
          isRealigningRef.current = false;
        }

        await waitAnimationFrame();
        if (
          rev !== layoutRevisionRef.current ||
          navRevisionRef.current !== startNavRev ||
          renditionRef.current !== rendition
        ) {
          return;
        }

        syncHighlightsOnRendition(rendition, true);
        pendingAnchorCfiRef.current = undefined;
      },
      [applyStylesToContents, syncHighlightsOnRendition]
    );

    // Initialize EPUB book & rendition
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      let cancelled = false;
      let scrollerCleanup: (() => void) | null = null;
      const iframeCleanups = new Set<() => void>();
      setReady(false);
      setLoadError(null);
      pendingAnchorCfiRef.current = undefined;
      isRealigningRef.current = false;
      appliedHighlightIdsRef.current.clear();

      const book = ePub(buffer.slice(0));
      bookRef.current = book;

      const setup = async () => {
        try {
          await book.ready;
          if (cancelled) return;

          const nav = await book.loaded.navigation;
          const flatToc = flattenNavItems(nav?.toc ?? []);
          tocRef.current = flatToc;
          onTocLoaded(flatToc);

          const flow =
            readerSettings.epubFlow === 'scrolled'
              ? 'scrolled-doc'
              : 'paginated';

          // Pass explicit numeric dimensions so epub.js's Stage does not bind its
          // own uncoordinated 50ms window.resize listener without our CFI anchor.
          const initW = Math.max(120, container.clientWidth);
          const initH = Math.max(120, container.clientHeight);
          lastObservedSizeRef.current = { w: initW, h: initH };
          const rendition = book.renderTo(container, {
            width: initW,
            height: initH,
            flow,
            spread: 'none',
            gap: initW < 640 ? 16 : 32,
            allowScriptedContent: false,
          } as Parameters<Book['renderTo']>[1]);
          renditionRef.current = rendition;

          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          if (epubScroller) {
            epubScroller.style.touchAction =
              flow === 'paginated' ? 'pan-y' : 'auto';
            const onContainerScroll = () => {
              if (!isRealigningRef.current && settingsRef.current.epubFlow === 'scrolled') {
                pendingAnchorCfiRef.current = undefined;
              }
              onScrollActivityRef.current?.(
                epubScroller.scrollTop,
                epubScroller.clientHeight,
                epubScroller.scrollHeight
              );
            };
            epubScroller.addEventListener('scroll', onContainerScroll, {
              passive: true,
            });
            scrollerCleanup = () =>
              epubScroller.removeEventListener('scroll', onContainerScroll);
          }

          rendition.hooks.content.register((contents: Contents) => {
            applyStylesToContents(contents);

            const tapTracker = createTapTracker();
            const doc = contents.document;
            const swipeCtrl = createUnifiedSwipeController({
              isEnabled: () => settingsRef.current.epubFlow === 'paginated',
              getSelection: () => contents.window?.getSelection?.() ?? null,
              onSwipe: (swipeDir) => {
                navRevisionRef.current += 1;
                isRealigningRef.current = false;
                pendingAnchorCfiRef.current = undefined;
                pendingTurnDirRef.current = swipeDir;
                clearPulseOverlay();
                clearIframeSelection(rendition);
                onBeforeKeyTurnRef.current?.();
                if (swipeDir === 'next') void rendition.next();
                else void rendition.prev();
              },
            });

            const onDocKeyDown = (e: KeyboardEvent) => {
              const target = e.target as HTMLElement | null;
              if (
                target &&
                (target.tagName === 'INPUT' ||
                  target.tagName === 'TEXTAREA' ||
                  target.tagName === 'SELECT' ||
                  target.isContentEditable)
              ) {
                return;
              }
              if (e.key === 'ArrowRight' || e.key === 'PageDown') {
                e.preventDefault();
                navRevisionRef.current += 1;
                isRealigningRef.current = false;
                pendingAnchorCfiRef.current = undefined;
                pendingTurnDirRef.current =
                  settingsRef.current.epubFlow === 'paginated' ? 'next' : null;
                clearPulseOverlay();
                clearIframeSelection(rendition);
                onBeforeKeyTurnRef.current?.();
                void rendition.next();
              } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
                e.preventDefault();
                navRevisionRef.current += 1;
                isRealigningRef.current = false;
                pendingAnchorCfiRef.current = undefined;
                pendingTurnDirRef.current =
                  settingsRef.current.epubFlow === 'paginated' ? 'prev' : null;
                clearPulseOverlay();
                clearIframeSelection(rendition);
                onBeforeKeyTurnRef.current?.();
                void rendition.prev();
              } else if (
                e.key === ' ' &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey
              ) {
                clearIframeSelection(rendition);
                onBeforeKeyTurnRef.current?.();
                if (settingsRef.current.epubFlow === 'paginated') {
                  e.preventDefault();
                  navRevisionRef.current += 1;
                  isRealigningRef.current = false;
                  pendingAnchorCfiRef.current = undefined;
                  clearPulseOverlay();
                  pendingTurnDirRef.current = e.shiftKey ? 'prev' : 'next';
                  if (e.shiftKey) void rendition.prev();
                  else void rendition.next();
                }
              } else if (
                (e.key === 't' || e.key === 'T') &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey
              ) {
                e.preventDefault();
                onShortcutKeyRef.current?.('t');
              } else if (e.key === 'Escape') {
                clearIframeSelection(rendition);
                onBeforeKeyTurnRef.current?.();
                onShortcutKeyRef.current?.('Escape');
              }
            };

            const onDocPointerMove = (e: PointerEvent) => {
              if (e.pointerType && e.pointerType !== 'mouse') return;
              const iframe = container.querySelector('iframe');
              const rect = iframe?.getBoundingClientRect();
              const parentY = rect ? rect.top + e.clientY : e.clientY;
              const parentX = rect ? rect.left + e.clientX : e.clientX;
              onPointerEdgeMoveRef.current?.(parentY, parentX);
            };

            const onDocSelectionChange = () => {
              const sel = contents.window?.getSelection?.() ?? null;
              const hasSelection = Boolean(
                sel && !sel.isCollapsed && sel.toString().trim().length > 0
              );
              onSelectionActivityChangeRef.current?.(hasSelection);
            };

            // Capture phase ensures tapTracker records pre-dismiss selection state
            // and outside clicks inside the EPUB iframe dismiss HighlightPopover cleanly.
            const onDocPointerDownCapture = (e: PointerEvent) => {
              const sel = contents.window?.getSelection?.() ?? null;
              tapTracker.recordPointerDown(
                e.clientX,
                e.clientY,
                e.pointerType,
                sel
              );
              swipeCtrl.onPointerDown(e);
              const tol = e.pointerType === 'touch' ? 8 : 2;
              const insideSelection = isPointInsideActiveSelection(
                sel,
                e.clientX,
                e.clientY,
                tol
              );
              onContentPointerDownRef.current?.({ insideSelection });
            };

            const onDocPointerMoveCapture = (e: PointerEvent) => {
              swipeCtrl.onPointerMove(e);
            };

            const onDocPointerUpCapture = (e: PointerEvent) => {
              swipeCtrl.onPointerUp(e);
              onContentPointerEndRef.current?.();
            };

            const onDocPointerCancelCapture = () => {
              swipeCtrl.onPointerCancel();
              onContentPointerEndRef.current?.();
            };

            const onDocTouchStartCapture = (e: TouchEvent) => {
              swipeCtrl.onTouchStart(e);
            };

            const onDocTouchMoveCapture = (e: TouchEvent) => {
              swipeCtrl.onTouchMove(e);
            };

            const onDocTouchEndCapture = (e: TouchEvent) => {
              swipeCtrl.onTouchEnd(e);
            };

            const onDocTouchCancelCapture = () => {
              swipeCtrl.onTouchCancel();
            };

            const onDocClick = (e: MouseEvent) => {
              if (
                Date.now() - lastMarkClickRef.current < 250 ||
                swipeCtrl.wasRecentSwipe()
              ) {
                return;
              }
              const { isCleanClick, pointerType } = tapTracker.consumeTap(
                e.clientX,
                e.clientY,
                e.target,
                contents.window.getSelection()
              );
              if (isCleanClick) {
                onSurfaceClickRef.current?.();
                onTapToggleChromeRef.current(pointerType);
              }
            };

            doc.addEventListener('keydown', onDocKeyDown);
            doc.addEventListener('pointermove', onDocPointerMove);
            doc.addEventListener('selectionchange', onDocSelectionChange);
            doc.addEventListener('pointerdown', onDocPointerDownCapture, true);
            doc.addEventListener('pointermove', onDocPointerMoveCapture, true);
            doc.addEventListener('pointerup', onDocPointerUpCapture, true);
            doc.addEventListener('pointercancel', onDocPointerCancelCapture, true);
            doc.addEventListener('touchstart', onDocTouchStartCapture, {
              capture: true,
              passive: true,
            });
            doc.addEventListener('touchmove', onDocTouchMoveCapture, {
              capture: true,
              passive: true,
            });
            doc.addEventListener('touchend', onDocTouchEndCapture, {
              capture: true,
              passive: true,
            });
            doc.addEventListener('touchcancel', onDocTouchCancelCapture, {
              capture: true,
              passive: true,
            });
            doc.addEventListener('click', onDocClick);

            const cleanupListeners = () => {
              doc.removeEventListener('keydown', onDocKeyDown);
              doc.removeEventListener('pointermove', onDocPointerMove);
              doc.removeEventListener('selectionchange', onDocSelectionChange);
              doc.removeEventListener('pointerdown', onDocPointerDownCapture, true);
              doc.removeEventListener('pointermove', onDocPointerMoveCapture, true);
              doc.removeEventListener('pointerup', onDocPointerUpCapture, true);
              doc.removeEventListener('pointercancel', onDocPointerCancelCapture, true);
              doc.removeEventListener('touchstart', onDocTouchStartCapture, true);
              doc.removeEventListener('touchmove', onDocTouchMoveCapture, true);
              doc.removeEventListener('touchend', onDocTouchEndCapture, true);
              doc.removeEventListener('touchcancel', onDocTouchCancelCapture, true);
              doc.removeEventListener('click', onDocClick);
              onSelectionActivityChangeRef.current?.(false);
              iframeCleanups.delete(cleanupListeners);
            };
            iframeCleanups.add(cleanupListeners);
            const emitter = contents as unknown as {
              on?: (event: string, fn: () => void) => void;
            };
            emitter.on?.('unload', cleanupListeners);
            // Re-render SVG marks once iframe fonts finish loading on rendered section
            contents.document?.fonts?.ready
              ?.then(() => {
                if (cancelled || renditionRef.current !== rendition) return;
                requestAnimationFrame(() => {
                  if (cancelled || renditionRef.current !== rendition) return;
                  try {
                    const views = getRenditionViews(rendition);
                    views.forEach((v) => v.pane?.render?.());
                  } catch {
                    // Ignore
                  }
                });
              })
              .catch(() => undefined);
          });

          rendition.on('relocated', (location: { start: { cfi: string; href?: string; percentage?: number } }) => {
            if (cancelled || isRealigningRef.current) return;
            const cfi = location?.start?.cfi;
            if (!cfi) return;
            const prevCfi = latestCfiRef.current;
            latestCfiRef.current = cfi;

            const turnDir = pendingTurnDirRef.current;
            pendingTurnDirRef.current = null;
            if (
              turnDir &&
              prevCfi &&
              cfi !== prevCfi &&
              settingsRef.current.epubFlow === 'paginated'
            ) {
              triggerTurnRef.current(turnDir);
            }

            let pct = 0;
            try {
              if (book.locations.length() > 0) {
                pct = Math.round(book.locations.percentageFromCfi(cfi) * 100);
              } else if (typeof location.start.percentage === 'number') {
                pct = Math.round(location.start.percentage * 100);
              }
            } catch {
              pct = latestPercentageRef.current;
            }

            const chapterLabel =
              findMatchingChapterLabel(tocRef.current, location.start.href) ??
              latestLabelRef.current;

            latestLabelRef.current = chapterLabel;
            latestPercentageRef.current = pct;

            onLocationChange(
              {
                cfi,
                percentage: pct,
                label: chapterLabel,
              },
              location.start.href
            );
          });

          rendition.on('selected', (cfiRange: string, contents: Contents) => {
            const sel = contents.window.getSelection();
            const quote = sel?.toString().replace(/\s+/g, ' ').trim();
            if (!quote) return;

            let x = window.innerWidth / 2;
            let y = window.innerHeight / 3;
            try {
              const range = sel?.getRangeAt(0);
              const rect = range?.getBoundingClientRect();
              const iframe = container.querySelector('iframe');
              const iframeRect = iframe?.getBoundingClientRect();
              if (rect && iframeRect) {
                x = iframeRect.left + rect.left + rect.width / 2;
                y = iframeRect.top + rect.top;
              }
            } catch {
              // Fallback center coords
            }

            onSelectText({
              draft: { quote, x, y },
              cfiRange,
              locationLabel: latestLabelRef.current,
              percentage: latestPercentageRef.current,
            });
          });

          rendition.on(
            'markClicked',
            (_cfiRange: string, data: { highlightId?: string }, contents: Contents) => {
              lastMarkClickRef.current = Date.now();
              if (!data?.highlightId) return;
              const found = highlightsRef.current.find(
                (h) => h.id === data.highlightId
              );
              if (!found) return;
              const iframe = container.querySelector('iframe');
              const iframeRect = iframe?.getBoundingClientRect();
              const rect = contents.range(found.cfiRange!)?.getBoundingClientRect();
              const x =
                iframeRect && rect
                  ? iframeRect.left + rect.left + rect.width / 2
                  : window.innerWidth / 2;
              const y =
                iframeRect && rect
                  ? iframeRect.top + rect.top
                  : window.innerHeight / 3;
              onClickHighlight(found, { x, y });
            }
          );

          // Load cached locations before initial display so initial relocated % is accurate
          if (bookRecord.epubLocationsCache) {
            try {
              book.locations.load(bookRecord.epubLocationsCache);
            } catch {
              // Regenerate asynchronously below if cache is invalid
            }
          }

          const jumpOnInit = initialJump;
          const startTarget = jumpOnInit?.cfi || latestCfiRef.current || undefined;
          const initNavRev = ++navRevisionRef.current;
          if (jumpOnInit) {
            lastHandledJumpKeyRef.current = jumpOnInit.requestKey;
          }

          await rendition.display(startTarget);
          if (cancelled) return;

          lastObservedSizeRef.current = {
            w: container.clientWidth,
            h: container.clientHeight,
          };
          setReady(true);
          syncHighlightsOnRendition(rendition);

          const readyJump = pendingReadyNavRef.current;
          pendingReadyNavRef.current = null;
          if (readyJump) {
            const queuedNavRev = ++navRevisionRef.current;
            await rendition.display(readyJump.target);
            if (!cancelled) {
              await arriveAtTarget(
                rendition,
                container,
                readyJump.target,
                readyJump.kind,
                queuedNavRev
              );
            }
          } else if (jumpOnInit?.cfi && initNavRev === navRevisionRef.current) {
            void arriveAtTarget(
              rendition,
              container,
              jumpOnInit.cfi,
              jumpOnInit.kind,
              initNavRev
            );
          } else if (!latestCfiRef.current) {
            const curLoc = rendition.currentLocation?.() as unknown as {
              start?: { cfi?: string; href?: string; percentage?: number };
            };
            const curCfi = curLoc?.start?.cfi;
            if (curCfi) {
              latestCfiRef.current = curCfi;
              const label =
                findMatchingChapterLabel(tocRef.current, curLoc?.start?.href) ??
                latestLabelRef.current;
              latestLabelRef.current = label;
              onLocationChange(
                {
                  cfi: curCfi,
                  percentage: latestPercentageRef.current,
                  label,
                },
                curLoc?.start?.href
              );
            }
          }

          // Generate locations if missing or invalid cache, and recompute initial %
          if (book.locations.length() === 0) {
            book.locations
              .generate(1024)
              .then(() => {
                if (cancelled) return;
                onCacheLocations(book.locations.save());
                const curCfi = latestCfiRef.current;
                if (curCfi && book.locations.length() > 0) {
                  try {
                    const nextPct = Math.round(
                      book.locations.percentageFromCfi(curCfi) * 100
                    );
                    if (
                      Number.isFinite(nextPct) &&
                      nextPct !== latestPercentageRef.current
                    ) {
                      latestPercentageRef.current = nextPct;
                      onLocationChange({
                        cfi: curCfi,
                        percentage: nextPct,
                        label: latestLabelRef.current,
                      });
                    }
                  } catch {
                    // Retain fallback percentage if CFI lookup fails
                  }
                }
              })
              .catch(() => undefined);
          }
        } catch (err) {
          if (!cancelled) {
            setLoadError(
              err instanceof Error
                ? err.message
                : 'Unable to render this EPUB file.'
            );
          }
        }
      };

      void setup();

      return () => {
        cancelled = true;
        clearPulseOverlay();
        scrollerCleanup?.();
        Array.from(iframeCleanups).forEach((fn) => fn());
        iframeCleanups.clear();
        renditionRef.current = null;
        bookRef.current = null;
        try {
          book.destroy();
        } catch {
          // Ignore
        }
      };
      // Recreate rendition when book buffer or epub flow mode changes
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bookRecord.id, buffer, readerSettings.epubFlow]);

    // Navigate when route jump target changes after mount
    useEffect(() => {
      if (!initialJump?.cfi || !renditionRef.current || !ready) return;
      if (lastHandledJumpKeyRef.current === initialJump.requestKey) return;
      lastHandledJumpKeyRef.current = initialJump.requestKey;
      void navigateToTarget(initialJump.cfi, initialJump.kind);
    }, [initialJump, ready, navigateToTarget]);

    // Live-apply theme & typography changes without reloading the book
    useEffect(() => {
      const rendition = renditionRef.current;
      const el = containerRef.current;
      if (!rendition || !el || !ready) return;
      const styleKey = [
        readerSettings.fontFamily,
        readerSettings.fontSize,
        readerSettings.lineHeight,
        readerSettings.letterSpacing,
        readerSettings.paragraphSpacing,
        readerSettings.columnWidth,
        readerSettings.textAlign,
        readerSettings.epubFlow,
        tokens.id,
      ].join('|');
      if (lastAppliedKeyRef.current === null) {
        lastAppliedKeyRef.current = styleKey;
        return;
      }
      if (lastAppliedKeyRef.current === styleKey) return;
      lastAppliedKeyRef.current = styleKey;
      void realignRenditionLayout(rendition, el, 'style');
    }, [readerSettings, tokens, ready, realignRenditionLayout]);

    // Sync highlights when highlights or theme changes
    useEffect(() => {
      const rendition = renditionRef.current;
      if (!rendition || !ready) return;
      syncHighlightsOnRendition(rendition, false);
    }, [highlights, tokens, ready, syncHighlightsOnRendition]);

    // Resize observer for sidebar toggles, immersive mode, & viewport changes
    useEffect(() => {
      const el = containerRef.current;
      if (!el || !ready) return;
      if (lastObservedSizeRef.current.w <= 0 || lastObservedSizeRef.current.h <= 0) {
        lastObservedSizeRef.current = { w: el.clientWidth, h: el.clientHeight };
      }
      let timer: number | undefined;
      const scheduleRealign = (force = false) => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w <= 0 || h <= 0) return;
        const dw = Math.abs(w - lastObservedSizeRef.current.w);
        const dh = Math.abs(h - lastObservedSizeRef.current.h);
        if (!force && dw <= 2 && dh <= 2) {
          return;
        }
        if (!pendingAnchorCfiRef.current && latestCfiRef.current) {
          pendingAnchorCfiRef.current = latestCfiRef.current;
        }
        lastObservedSizeRef.current = { w, h };
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          const rendition = renditionRef.current;
          if (!rendition) return;
          void realignRenditionLayout(rendition, el, 'resize');
        }, force ? 140 : 95);
      };
      const unsubFs = subscribeFullscreenAndOrientationChange(() => {
        scheduleRealign(true);
      });
      const onWindowResize = () => scheduleRealign(false);
      window.addEventListener('resize', onWindowResize);
      const ro = new ResizeObserver(() => scheduleRealign(false));
      ro.observe(el);
      return () => {
        window.clearTimeout(timer);
        unsubFs();
        window.removeEventListener('resize', onWindowResize);
        ro.disconnect();
      };
    }, [ready, realignRenditionLayout]);

    useImperativeHandle(
      ref,
      () => ({
        prev: () => {
          navRevisionRef.current += 1;
          isRealigningRef.current = false;
          pendingAnchorCfiRef.current = undefined;
          pendingTurnDirRef.current =
            settingsRef.current.epubFlow === 'paginated' ? 'prev' : null;
          clearPulseOverlay();
          clearIframeSelection();
          void renditionRef.current?.prev();
        },
        next: () => {
          navRevisionRef.current += 1;
          isRealigningRef.current = false;
          pendingAnchorCfiRef.current = undefined;
          pendingTurnDirRef.current =
            settingsRef.current.epubFlow === 'paginated' ? 'next' : null;
          clearPulseOverlay();
          clearIframeSelection();
          void renditionRef.current?.next();
        },
        goToCfiOrTarget: (
          target: string,
          options?: {
            kind?: 'bookmark' | 'highlight' | 'toc' | 'search';
            highlightId?: string;
          }
        ) => {
          void navigateToTarget(target, options?.kind ?? 'toc');
        },
        clearSelection: () => {
          clearIframeSelection();
        },
        search: async (query: string) => {
        const book = bookRef.current;
        if (!book || query.trim().length < 2) return [];
        const matches: SearchMatch[] = [];
        const spineItems = (
          book.spine as unknown as {
            spineItems: Array<{
              href: string;
              load: (loader: unknown) => Promise<unknown>;
              find: (q: string) => Array<{ cfi: string; excerpt: string }>;
              unload: () => void;
            }>;
          }
        ).spineItems;

        for (const item of spineItems) {
          if (matches.length >= 60) break;
          try {
            await item.load(book.load.bind(book));
            const found = item.find(query);
            const label =
              findMatchingChapterLabel(tocRef.current, item.href) ??
              item.href;
            for (const f of found) {
              if (matches.length >= 60) break;
              matches.push({
                id: `${f.cfi}-${matches.length}`,
                cfi: f.cfi,
                excerpt: f.excerpt.trim(),
                locationLabel: label,
              });
            }
            item.unload();
          } catch {
            // Continue searching remaining sections
          }
        }
        return matches;
      },
    }),
    [clearIframeSelection, clearPulseOverlay, navigateToTarget]
  );

    const colMaxWidth = COLUMN_WIDTH_MAP[readerSettings.columnWidth].maxWidthPx;

    if (loadError) {
      return (
        <div className="flex h-full items-center justify-center p-8 text-center">
          <div className="max-w-md space-y-2">
            <p className="font-editorial text-xl font-semibold">
              Could not open this EPUB
            </p>
            <p className="text-sm opacity-75">{loadError}</p>
          </div>
        </div>
      );
    }

    return (
      <div className="relative h-full w-full flex justify-center overflow-hidden">
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="text-xs uppercase tracking-widest opacity-60">
              Typesetting edition…
            </span>
          </div>
        )}
        <div ref={stageRef} className="h-full w-full flex justify-center">
          <div
            ref={containerRef}
            onPointerDown={(e) => stageSwipeRef.current.onPointerDown(e)}
            onPointerMove={(e) => stageSwipeRef.current.onPointerMove(e)}
            onPointerUp={(e) => stageSwipeRef.current.onPointerUp(e)}
            onPointerCancel={() => stageSwipeRef.current.onPointerCancel()}
            onTouchStart={(e) => stageSwipeRef.current.onTouchStart(e)}
            onTouchMove={(e) => stageSwipeRef.current.onTouchMove(e)}
            onTouchEnd={(e) => stageSwipeRef.current.onTouchEnd(e)}
            onTouchCancel={() => stageSwipeRef.current.onTouchCancel()}
            style={
              {
                '--reader-max-width': `${colMaxWidth}px`,
                backgroundColor: tokens.background,
                touchAction: isPaginated ? 'pan-y' : 'auto',
              } as React.CSSProperties
            }
            className={`h-full ${
              isPaginated ? 'reader-content' : 'w-full'
            }`}
          />
        </div>
        {turnState && isPaginated && (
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
EpubReaderView.displayName = 'EpubReaderView';
