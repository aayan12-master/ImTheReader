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
  ReaderNavigationRequest,
  ReaderSettings,
  ReadingThemeTokens,
  SearchMatch,
  TocItem,
} from '../../types';
import { resolveHighlightVisuals } from '../../books/highlightStyles';
import type { HighlightTooltipInfo } from './HighlightLabelTooltip';
import {
  COLUMN_WIDTH_MAP,
  getFontCss,
  getNavPulseColors,
} from '../../themes/readingThemes';
import {
  classifyEpubLinkHref,
  findFragmentTargetElement,
  resolveEpubInternalHref,
  resolveEpubTocHref,
  type EpubNavHistoryEntry,
} from '../../books/epubLinks';
import {
  areReaderPropsEqual,
  createTapTracker,
  createUnifiedSwipeController,
  extractTextNodeClientRects,
  isPointInsideActiveSelection,
  subscribeBrowserFullscreenChange,
  subscribeFullscreenAndOrientationChange,
  trimRangeEdges,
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
      kind?: 'bookmark' | 'highlight' | 'toc' | 'search' | 'link' | 'return';
      highlightId?: string;
      onDisplayed?: () => void;
    }
  ) => Promise<boolean>;
  clearSelection: () => void;
  getSelectionCoords?: () => { x: number; y: number; bottom?: number } | null;
  search: (query: string) => Promise<SearchMatch[]>;
}

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

interface InternalEpubMark {
  range?: Range;
  filteredRanges?: () => DOMRect[];
  render?: () => void;
  __imthereaderPatched?: boolean;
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
  highlights?: Record<string, { mark?: InternalEpubMark }>;
  contents?: Contents;
}

function refineViewHighlightMarks(view: InternalEpubView): void {
  const doc = view.contents?.document;
  const root = doc?.body;
  const highlightsMap = view.highlights;
  if (!doc || !root || !highlightsMap) return;

  for (const entry of Object.values(highlightsMap)) {
    const mark = entry?.mark;
    if (!mark || !mark.range || mark.__imthereaderPatched) continue;
    mark.__imthereaderPatched = true;
    mark.filteredRanges = function patchedFilteredRanges() {
      const curDoc = view.contents?.document;
      const curRoot = curDoc?.body;
      if (!curDoc || !curRoot || !this.range) return [];
      return extractTextNodeClientRects(curRoot, this.range, curDoc);
    };
    mark.render?.();
  }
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
  onHoverHighlight?: (info: HighlightTooltipInfo | null) => void;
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
  onInternalLinkNavigate?: (entry: EpubNavHistoryEntry) => void;
  onSelectionCleared?: () => void;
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

function flattenNavItems(
  items: NavItem[],
  level = 0,
  navBaseHref?: string,
  spineHrefs: string[] = []
): TocItem[] {
  return items.map((item, idx) => {
    const resolvedHref = resolveEpubTocHref(
      item.href,
      navBaseHref,
      spineHrefs
    );
    return {
      id: `${item.id || `toc-${level}`}-${level}-${idx}`,
      label: item.label.trim() || 'Untitled Section',
      href: resolvedHref || undefined,
      level,
      children: item.subitems?.length
        ? flattenNavItems(item.subitems, level + 1, navBaseHref, spineHrefs)
        : undefined,
    };
  });
}

function normalizeEpubHref(raw?: string): string {
  if (!raw) return '';
  const noFrag = raw.split('#')[0].replace(/^\/+/, '');
  try {
    return decodeURIComponent(noFrag);
  } catch {
    return noFrag;
  }
}

function findMatchingChapterLabel(
  toc: TocItem[],
  href?: string
): string | undefined {
  if (!href) return undefined;
  const cleanHref = normalizeEpubHref(href);
  for (const item of toc) {
    const itemClean = normalizeEpubHref(item.href);
    if (
      itemClean &&
      (cleanHref === itemClean ||
        cleanHref.endsWith(`/${itemClean}`) ||
        itemClean.endsWith(`/${cleanHref}`) ||
        cleanHref.endsWith(itemClean) ||
        itemClean.endsWith(cleanHref))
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

function resolveTargetInSpine(
  book: Book | null,
  rawTarget: string,
  fallbackHref?: string
): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || !book) return null;

  const spine = book.spine as unknown as {
    get?: (t?: string | number) => { href?: string; idref?: string } | null;
    spineItems?: Array<{ href?: string; idref?: string; canonical?: string }>;
  };
  if (typeof spine.get !== 'function') return trimmed;

  if (trimmed.startsWith('epubcfi(')) {
    return spine.get(trimmed) ? trimmed : null;
  }

  const hashIdx = trimmed.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const pathNoQuery = rawPathPart.split('?')[0];
  const fragSuffix = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const cleanedTarget = `${pathNoQuery}${fragSuffix}`;

  if (!pathNoQuery) {
    const sec = fallbackHref ? spine.get(fallbackHref) : null;
    return sec?.href ? `${sec.href}${fragSuffix}` : fallbackHref ? cleanedTarget : null;
  }

  if (spine.get(pathNoQuery)) {
    return cleanedTarget;
  }

  try {
    const decodedPath = decodeURIComponent(pathNoQuery);
    if (decodedPath !== pathNoQuery && spine.get(decodedPath)) {
      return `${decodedPath}${fragSuffix}`;
    }
    const decodedUri = decodeURI(pathNoQuery);
    if (decodedUri !== pathNoQuery && spine.get(decodedUri)) {
      return `${decodedUri}${fragSuffix}`;
    }
  } catch {
    // Ignore malformed URI sequences
  }

  const spineItems = spine.spineItems ?? [];
  const spineHrefs = spineItems
    .map((s) => s.href)
    .filter((h): h is string => Boolean(h));

  const resolved =
    resolveEpubInternalHref(cleanedTarget, fallbackHref, spineHrefs) ??
    resolveEpubInternalHref(cleanedTarget, undefined, spineHrefs);
  if (resolved && spine.get(resolved.spineHref)) {
    return resolved.displayTarget;
  }

  // Fallback: match case-insensitively or by section canonical/idref for non-standard EPUB TOCs
  const normTarget = normalizeEpubHref(pathNoQuery).toLowerCase();
  if (normTarget) {
    const ciMatches = spineItems.filter((item) => {
      const h = normalizeEpubHref(item.href).toLowerCase();
      const c = normalizeEpubHref(item.canonical).toLowerCase();
      return (
        h === normTarget ||
        h.endsWith(`/${normTarget}`) ||
        normTarget.endsWith(`/${h}`) ||
        (c !== '' && (c === normTarget || c.endsWith(`/${normTarget}`))) ||
        (item.idref !== undefined && item.idref.toLowerCase() === normTarget)
      );
    });
    if (ciMatches.length === 1 && ciMatches[0].href) {
      return `${ciMatches[0].href}${fragSuffix}`;
    }
  }

  try {
    const rel = book.path?.relative?.(pathNoQuery);
    if (rel && spine.get(rel)) {
      return `${rel}${fragSuffix}`;
    }
  } catch {
    // Ignore
  }

  return null;
}

function expandCfiDisplayRange(doc: Document, rawRange: Range): Range {
  if (!rawRange.collapsed) return rawRange;

  const tryCreateSpan = (
    textNode: Text,
    start: number,
    end: number
  ): Range | null => {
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
    // Scan immediately following text nodes starting AT rawRange (never reset to container start!)
    if (doc.body) {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      walker.currentNode = textNode;
      let next = walker.nextNode() as Text | null;
      while (next) {
        if (next.textContent && next.textContent.trim().length > 0) {
          const lead =
            next.textContent.length - next.textContent.trimStart().length;
          const span = tryCreateSpan(next, lead, lead + 90);
          if (span) return span;
        }
        next = walker.nextNode() as Text | null;
      }
    }
    return rawRange;
  }

  if (rawRange.startContainer.nodeType === Node.ELEMENT_NODE) {
    const el = rawRange.startContainer as Element;
    const childAtOffset = el.childNodes[rawRange.startOffset] ?? el;
    const isHugeContainer =
      childAtOffset === doc.body ||
      childAtOffset === doc.documentElement ||
      (childAtOffset instanceof Element &&
        /^(HTML|BODY|MAIN|ARTICLE|SECTION)$/i.test(childAtOffset.tagName));
    if (!isHugeContainer && doc.body) {
      const walker = doc.createTreeWalker(childAtOffset, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode() as Text | null;
      while (node) {
        if (node.textContent && node.textContent.trim().length > 0) {
          const lead =
            node.textContent.length - node.textContent.trimStart().length;
          const span = tryCreateSpan(node, lead, lead + 90);
          if (span) return span;
        }
        node = walker.nextNode() as Text | null;
      }
    }
  }

  return rawRange;
}

/**
 * Finds a live CFI from the first visible non-whitespace text node inside the active view.
 */
function findFirstVisibleTextCfiInView(
  view: InternalEpubView,
  epubScroller: HTMLElement | null,
  container: HTMLElement,
  isPaginatedFlow: boolean
): string | undefined {
  const contents = view.contents;
  const doc = contents?.document;
  if (!contents || !doc?.body) return undefined;

  const scrollerRect =
    epubScroller?.getBoundingClientRect() ?? container.getBoundingClientRect();
  const iframeRect = view.iframe?.getBoundingClientRect();
  if (!iframeRect) return undefined;

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  while (node) {
    const text = node.textContent ?? '';
    if (text.trim().length > 0) {
      const r = doc.createRange();
      const lead = text.length - text.trimStart().length;
      const end = Math.min(text.length, lead + 24);
      if (end > lead) {
        r.setStart(node, lead);
        r.setEnd(node, end);
        const rects = Array.from(r.getClientRects()).filter(
          (rc) => rc.width > 0.5 && rc.height > 0.5
        );
        for (const rect of rects) {
          if (isPaginatedFlow) {
            const viewX = iframeRect.left + rect.left;
            if (
              viewX + rect.width > scrollerRect.left + 2 &&
              viewX < scrollerRect.right - 2
            ) {
              try {
                const wordEnd = Math.min(text.length, lead + 1);
                r.setEnd(node, wordEnd);
                return contents.cfiFromRange(r);
              } catch {
                // Continue
              }
            }
          } else {
            const viewY = iframeRect.top + rect.top;
            if (
              viewY + rect.height > scrollerRect.top + 4 &&
              viewY < scrollerRect.bottom - 4
            ) {
              try {
                const wordEnd = Math.min(text.length, lead + 1);
                r.setEnd(node, wordEnd);
                return contents.cfiFromRange(r);
              } catch {
                // Continue
              }
            }
          }
        }
      }
    }
    node = walker.nextNode() as Text | null;
  }

  return undefined;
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

/**
 * Synchronizes an existing rendition manager stage and active views in place to new container dimensions.
 */
function applyRenditionStageDimensions(
  rendition: Rendition,
  width: number,
  height: number,
  viewsToResize: InternalEpubView[] = []
): boolean {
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
        updateLayout?: () => void;
        bounds?: () => DOMRect | { width: number; height: number };
        views?: { show?: () => void };
      };
    }
  ).manager;
  if (!manager?.stage || typeof manager.updateLayout !== 'function') {
    return false;
  }

  const rendSettings = (
    rendition as unknown as {
      settings?: { width?: number; height?: number; gap?: number };
    }
  ).settings;
  const nextGap = width < 640 ? 16 : 32;
  if (rendSettings) {
    rendSettings.width = width;
    rendSettings.height = height;
    rendSettings.gap = nextGap;
  }
  if (manager.stage.settings) {
    manager.stage.settings.width = width;
    manager.stage.settings.height = height;
  }
  const stageSize = manager.stage.size(width, height);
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
  viewsToResize.forEach((v) => {
    if (v.contents && v.iframe) {
      v.size?.(stageSize.width, stageSize.height);
    }
  });
  manager.updateLayout();
  if (viewsToResize.length > 0) {
    manager.views?.show?.();
  }
  return true;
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
      onHoverHighlight,
      onTapToggleChrome,
      onSurfaceClick,
      onBeforeKeyTurn,
      onContentPointerDown,
      onContentPointerEnd,
      onPointerEdgeMove,
      onSelectionActivityChange,
      onScrollActivity,
      onShortcutKey,
      onInternalLinkNavigate,
      onSelectionCleared,
    },
    ref
  ) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const bookRef = useRef<Book | null>(null);
    const renditionRef = useRef<Rendition | null>(null);
    const tocRef = useRef<TocItem[]>([]);
    const bookIdRef = useRef(bookRecord.id);
    bookIdRef.current = bookRecord.id;
    const latestHrefRef = useRef<string | undefined>(undefined);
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
      Map<string, { cfi: string; colorKey: string; isDark: boolean }>
    >(new Map());
    const hoveredHighlightIdRef = useRef<string | null>(null);
    const layoutRevisionRef = useRef(0);
    const activeRealignRevRef = useRef(0);
    const navRevisionRef = useRef(0);
    const lastHandledJumpKeyRef = useRef<string | undefined>(undefined);
    const isRealigningRef = useRef(false);
    const pendingAnchorCfiRef = useRef<string | undefined>(undefined);
    const resizeAnchorCfiRef = useRef<string | undefined>(undefined);
    const lastEmittedSelKeyRef = useRef<string>('');
    const pendingReadyNavRef = useRef<{
      target: string;
      kind: 'bookmark' | 'highlight' | 'toc' | 'search' | 'link' | 'return';
    } | null>(null);
    const lastAppliedKeyRef = useRef<string | null>(null);
    const lastObservedSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const realignTimerRef = useRef<number | undefined>(undefined);
    const lastEmittedLocKeyRef = useRef<string>('');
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
    const onInternalLinkNavigateRef = useRef(onInternalLinkNavigate);
    onInternalLinkNavigateRef.current = onInternalLinkNavigate;
    const onSelectionClearedRef = useRef(onSelectionCleared);
    onSelectionClearedRef.current = onSelectionCleared;
    const onHoverHighlightRef = useRef(onHoverHighlight);
    onHoverHighlightRef.current = onHoverHighlight;
    const clearHoveredHighlight = useCallback(() => {
      if (hoveredHighlightIdRef.current !== null) {
        hoveredHighlightIdRef.current = null;
        onHoverHighlightRef.current?.(null);
      }
    }, []);
    const lastMarkClickRef = useRef(0);
    const isPointerSelectingRef = useRef(false);
    const pendingTurnDirRef = useRef<PageTurnDirection | null>(null);
    const lastRepeatTurnAtRef = useRef(0);
    const isPaginated = readerSettings.epubFlow === 'paginated';
    const cancelScheduledRealign = useCallback(() => {
      window.clearTimeout(realignTimerRef.current);
      realignTimerRef.current = undefined;
      layoutRevisionRef.current += 1;
    }, []);

    const captureLiveVisibleCfi = useCallback(
      (rendition: Rendition, container: HTMLElement): string | undefined => {
        const views = getRenditionViews(rendition);
        const primaryView = views[0];
        if (!isRealigningRef.current) {
          try {
            const cur = rendition.currentLocation?.() as unknown as {
              start?: { cfi?: string; index?: number };
            };
            const curCfi = cur?.start?.cfi;
            if (
              curCfi &&
              (primaryView?.index === undefined ||
                cur?.start?.index === undefined ||
                cur.start.index === primaryView.index)
            ) {
              return curCfi;
            }
          } catch {
            // Fall through to DOM visible text probe
          }
        }
        if (primaryView) {
          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          const visibleTextCfi = findFirstVisibleTextCfiInView(
            primaryView,
            epubScroller,
            container,
            settingsRef.current.epubFlow === 'paginated'
          );
          if (visibleTextCfi) return visibleTextCfi;
        }
        return latestCfiRef.current;
      },
      []
    );

    const { stageRef, creaseRef, triggerTurn } = usePageTurnTransition(isPaginated);
    const triggerTurnRef = useRef(triggerTurn);
    triggerTurnRef.current = triggerTurn;
    const clearPulseOverlay = useCallback(() => {
      activePulseCleanupRef.current?.();
      activePulseCleanupRef.current = null;
    }, []);
    const performPageTurnRef = useRef<
      (
        dir: PageTurnDirection,
        options?: { fromIframeOrSwipe?: boolean; isRepeat?: boolean }
      ) => void
    >(() => undefined);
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
          performPageTurnRef.current(swipeDir, { fromIframeOrSwipe: true });
        },
      })
    );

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
        :where(body *:not(img):not(svg):not(svg *):not(video):not(canvas):not(mark)) {
          background-color: transparent !important;
          background-image: none !important;
          color: ${tk.primaryText} !important;
        }
        aside, blockquote, details, summary, pre, [role="note"],
        [class*="summary" i], [class*="callout" i], [class*="takeaway" i], [class*="synopsis" i] {
          background-color: ${tk.surfaceElevated} !important;
          color: ${tk.primaryText} !important;
          border-color: ${tk.borderColor} !important;
        }
        table, th, td {
          border-color: ${tk.borderColor} !important;
        }
        th {
          background-color: ${tk.surfaceElevated} !important;
          color: ${tk.primaryText} !important;
        }
        h1, h2, h3, h4, h5, h6 {
          color: ${tk.primaryText} !important;
          font-family: ${fontCss} !important;
          line-height: 1.3 !important;
          overflow-wrap: break-word;
          margin-top: 1.15em;
          margin-bottom: 0.55em;
        }
        h1, h2, .chapter-kicker {
          text-align: center !important;
        }
        a, a * {
          color: ${tk.linkColor} !important;
          text-decoration-thickness: 1.5px;
          text-underline-offset: 2px;
        }
        a:focus-visible, button:focus-visible, summary:focus-visible, [tabindex]:focus-visible {
          outline: 2px solid ${tk.linkColor} !important;
          outline-offset: 2px !important;
          border-radius: 3px;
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
          // Remove deleted, recolored, relabeled, or theme-polarity-changed annotations in O(1)
          for (const [id, meta] of Array.from(currentMap.entries())) {
            const match = incomingMap.get(id);
            const matchKey = match
              ? `${match.color}|${match.customColor ?? ''}|${match.purposeLabel ?? ''}`
              : '';
            if (
              !match ||
              matchKey !== meta.colorKey ||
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
          const visuals = resolveHighlightVisuals(hl, tokensRef.current);
          const colorKey = `${hl.color}|${hl.customColor ?? ''}|${hl.purposeLabel ?? ''}`;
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
                fill: visuals.swatch,
                'fill-opacity': currentIsDark ? '0.32' : '0.34',
                'mix-blend-mode': currentIsDark ? 'screen' : 'multiply',
              }
            );
            currentMap.set(hl.id, {
              cfi: hl.cfiRange,
              colorKey,
              isDark: currentIsDark,
            });
            didMutate = true;
          } catch {
            // Ignore invalid CFI on another spine section
          }
        }

        if (!didMutate) {
          const views = getRenditionViews(rendition);
          views.forEach((v) => refineViewHighlightMarks(v));
          return;
        }

        try {
          const views = getRenditionViews(rendition);
          views.forEach((v) => {
            refineViewHighlightMarks(v);
            v.pane?.render?.();
          });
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
        kind: 'bookmark' | 'highlight' | 'toc' | 'search' | 'link' | 'return',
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

        if (kind === 'toc' && !target.includes('#')) return;

        // Align fragment-targeted internal links and sub-chapter TOC targets (footnotes, endnotes, page references, legacy <a name>)
        if (kind === 'link' || kind === 'toc') {
          const hashIdx = target.indexOf('#');
          if (hashIdx >= 0) {
            const rawFrag = target.slice(hashIdx + 1);
            const fragEl = findFragmentTargetElement(contents.document, rawFrag);
            if (fragEl && view.iframe) {
              const epubScroller = container.querySelector(
                '.epub-container'
              ) as HTMLElement | null;
              if (epubScroller) {
                const elRect = fragEl.getBoundingClientRect();
                if (isPaginatedFlow) {
                  const manager = (
                    rendition as unknown as {
                      manager?: { layout?: { delta?: number } };
                    }
                  ).manager;
                  const delta = Math.max(
                    1,
                    manager?.layout?.delta ?? container.clientWidth
                  );
                  const currentScrollLeft = epubScroller.scrollLeft;
                  const relativeLeft =
                    view.iframe.getBoundingClientRect().left -
                    epubScroller.getBoundingClientRect().left +
                    currentScrollLeft +
                    elRect.left;
                  const targetColumn = Math.max(
                    0,
                    Math.floor(Math.max(0, relativeLeft + 1) / delta)
                  );
                  const maxLeft = Math.max(
                    0,
                    epubScroller.scrollWidth - epubScroller.clientWidth
                  );
                  const nextLeft = Math.min(maxLeft, targetColumn * delta);
                  if (Math.abs(nextLeft - currentScrollLeft) > 2) {
                    epubScroller.scrollLeft = nextLeft;
                    await waitAnimationFrame();
                  }
                } else {
                  const scrollerRect = epubScroller.getBoundingClientRect();
                  const iframeRect = view.iframe.getBoundingClientRect();
                  const targetViewportY = iframeRect.top + elRect.top;
                  const desiredY =
                    scrollerRect.top +
                    Math.min(
                      scrollerRect.height * 0.2,
                      Math.max(24, scrollerRect.height * 0.16)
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
                  if (Math.abs(deltaY) > 6) {
                    epubScroller.scrollTop = nextTop;
                    await waitAnimationFrame();
                  }
                }
                if (
                  navRev !== navRevisionRef.current ||
                  renditionRef.current !== rendition
                ) {
                  return;
                }
                try {
                  (
                    rendition as unknown as { reportLocation?: () => void }
                  ).reportLocation?.();
                } catch {
                  // Ignore
                }
              }
            }
          }
          return;
        }

        // For return navigation, double-check paginated column alignment against the exact saved CFI
        if (kind === 'return' && isPaginatedFlow && view.iframe) {
          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          if (epubScroller) {
            try {
              const rawCfiRange = contents.range(target);
              if (rawCfiRange) {
                const displayCfiRange = expandCfiDisplayRange(
                  contents.document,
                  rawCfiRange
                );
                const cfiRect =
                  (contents.document.body
                    ? extractTextNodeClientRects(
                        contents.document.body,
                        displayCfiRange,
                        contents.document
                      )[0]
                    : undefined) ?? displayCfiRange.getBoundingClientRect();
                if (cfiRect && (cfiRect.width > 0 || cfiRect.height > 0)) {
                  const manager = (
                    rendition as unknown as {
                      manager?: { layout?: { delta?: number } };
                    }
                  ).manager;
                  const delta = Math.max(
                    1,
                    manager?.layout?.delta ?? container.clientWidth
                  );
                  const currentScrollLeft = epubScroller.scrollLeft;
                  const relativeLeft =
                    view.iframe.getBoundingClientRect().left -
                    epubScroller.getBoundingClientRect().left +
                    currentScrollLeft +
                    cfiRect.left;
                  const targetColumn = Math.max(
                    0,
                    Math.floor(Math.max(0, relativeLeft + 1) / delta)
                  );
                  const maxLeft = Math.max(
                    0,
                    epubScroller.scrollWidth - epubScroller.clientWidth
                  );
                  const nextLeft = Math.min(maxLeft, targetColumn * delta);
                  if (Math.abs(nextLeft - currentScrollLeft) > 2) {
                    epubScroller.scrollLeft = nextLeft;
                    await waitAnimationFrame();
                  }
                  if (
                    navRev !== navRevisionRef.current ||
                    renditionRef.current !== rendition
                  ) {
                    return;
                  }
                  try {
                    (
                      rendition as unknown as { reportLocation?: () => void }
                    ).reportLocation?.();
                  } catch {
                    // Ignore
                  }
                }
              }
            } catch {
              // Keep rendition.display's restoration position
            }
          }
          // Pin the exact saved CFI so relocated reports match accurately after return
          latestCfiRef.current = target;
          return;
        }

        let rawRange: Range | undefined;
        try {
          rawRange = contents.range(target);
        } catch {
          rawRange = undefined;
        }
        if (!rawRange) return;

        const displayRange = expandCfiDisplayRange(contents.document, rawRange);
        let rects = contents.document.body
          ? extractTextNodeClientRects(
              contents.document.body,
              displayRange,
              contents.document
            ).filter((r) => r.height < 180)
          : Array.from(displayRange.getClientRects()).filter(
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

        // Only actual highlight navigation renders the highlight pulse animation;
        // bookmark & search navigation scroll to position cleanly without highlighting text.
        if (kind !== 'highlight') return;

        if (!view.element || !view.iframe) return;

        // Recompute client rects after any contextual scroll adjustment
        let finalRects = contents.document.body
          ? extractTextNodeClientRects(
              contents.document.body,
              displayRange,
              contents.document
            ).filter((r) => r.height < 180)
          : Array.from(displayRange.getClientRects()).filter(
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
        kind: 'bookmark' | 'highlight' | 'toc' | 'search' | 'link' | 'return' = 'toc',
        onDisplayed?: () => void
      ): Promise<boolean> => {
        const rendition = renditionRef.current;
        const container = containerRef.current;
        if (!rendition || !container) {
          pendingReadyNavRef.current = { target, kind };
          return false;
        }
        pendingReadyNavRef.current = null;

        const effectiveTarget =
          resolveTargetInSpine(bookRef.current, target, latestHrefRef.current) ??
          (kind === 'return' || kind === 'bookmark' || kind === 'highlight'
            ? target
            : null);
        if (!effectiveTarget) return false;

        cancelScheduledRealign();
        const navRev = ++navRevisionRef.current;
        isRealigningRef.current = false;
        pendingAnchorCfiRef.current = undefined;
        resizeAnchorCfiRef.current = undefined;
        pendingTurnDirRef.current = null;
        clearPulseOverlay();
        clearIframeSelection(rendition);

        // If a viewport/fullscreen resize occurred right before this navigation and
        // hadn't applied yet, sync stage dimensions immediately before displaying target.
        const targetW = container.clientWidth;
        const targetH = container.clientHeight;
        if (targetW > 0 && targetH > 0) {
          const st = (
            rendition as unknown as {
              manager?: { _stageSize?: { width: number; height: number } };
            }
          ).manager?._stageSize;
          if (
            (!st ||
              Math.abs(st.width - targetW) > 2 ||
              Math.abs(st.height - targetH) > 2) &&
            applyRenditionStageDimensions(rendition, targetW, targetH)
          ) {
            lastObservedSizeRef.current = { w: targetW, h: targetH };
          }
        }

        try {
          await rendition.display(effectiveTarget);
          if (
            navRev !== navRevisionRef.current ||
            renditionRef.current !== rendition
          ) {
            return false;
          }
          onDisplayed?.();
          await arriveAtTarget(rendition, container, effectiveTarget, kind, navRev);
          if (
            kind === 'return' &&
            navRev === navRevisionRef.current &&
            renditionRef.current === rendition
          ) {
            latestCfiRef.current = effectiveTarget;
          }
          return true;
        } catch {
          // Ignore stale/cancelled navigation errors
          return false;
        }
      },
      [arriveAtTarget, cancelScheduledRealign, clearIframeSelection, clearPulseOverlay]
    );

    const resolveAnchorScrollPosition = useCallback(
      (
        rendition: Rendition,
        container: HTMLElement,
        anchorCfi: string
      ): { distX: number; distY: number } | null => {
        const view = findMatchingEpubView(rendition, anchorCfi);
        const contents = view?.contents;
        const doc = contents?.document;
        if (!view || !contents || !doc) return null;

        const isPaginatedFlow = settingsRef.current.epubFlow === 'paginated';
        const manager = (
          rendition as unknown as {
            manager?: {
              layout?: { delta?: number };
            };
          }
        ).manager;
        const delta = Math.max(
          1,
          manager?.layout?.delta ?? container.clientWidth
        );
        const scroller = container.querySelector(
          '.epub-container'
        ) as HTMLElement | null;

        let targetLeft: number | null = null;
        let targetTop: number | null = null;

        try {
          const rawRange = contents.range(anchorCfi);
          if (rawRange) {
            const displayRange = expandCfiDisplayRange(doc, rawRange);
            const rects = Array.from(displayRange.getClientRects()).filter(
              (r) => r.width > 0 || r.height > 0
            );
            const rect =
              rects[0] ?? displayRange.getBoundingClientRect();
            if (rect && (rect.width > 0 || rect.height > 0)) {
              targetLeft = rect.left;
              targetTop = rect.top;
            }
          }
        } catch {
          // Fall through to locationOf fallback
        }

        if (targetLeft === null && targetTop === null) {
          try {
            const locOffset = (
              view as unknown as {
                locationOf?: (target: string) => { left: number; top: number };
              }
            ).locationOf?.(anchorCfi);
            // epub.js Contents.locationOf returns { left: 0, top: 0 } on lookup miss;
            // only accept it as fallback when it resolved a non-zero offset.
            if (
              locOffset &&
              Number.isFinite(locOffset.left) &&
              Number.isFinite(locOffset.top) &&
              (locOffset.left > 0 || locOffset.top > 0)
            ) {
              targetLeft = locOffset.left;
              targetTop = locOffset.top;
            }
          } catch {
            // Ignore
          }
        }

        if (targetLeft === null || targetTop === null) return null;

        if (!isPaginatedFlow) {
          const iframeTop = view.iframe?.getBoundingClientRect().top ?? 0;
          const scrollerTop = scroller?.getBoundingClientRect().top ?? 0;
          const curScrollTop = scroller?.scrollTop ?? 0;
          const topMargin = Math.min(
            56,
            Math.round((scroller?.clientHeight ?? 600) * 0.08)
          );
          const rawY = curScrollTop + (iframeTop + targetTop - scrollerTop) - topMargin;
          const maxTop = scroller
            ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            : Math.max(0, rawY);
          return {
            distX: 0,
            distY: Math.max(0, Math.min(maxTop, rawY)),
          };
        }

        const dir =
          (doc.body?.dir || doc.documentElement?.dir || 'ltr').toLowerCase();
        const relativeLeft =
          (view.iframe && scroller
            ? view.iframe.getBoundingClientRect().left -
              scroller.getBoundingClientRect().left +
              scroller.scrollLeft
            : 0) + targetLeft;
        const maxScrollLeft = scroller
          ? Math.max(0, scroller.scrollWidth - delta)
          : Math.max(0, Math.floor(relativeLeft / delta) * delta);

        let distX = Math.floor(Math.max(0, relativeLeft + 1) / delta) * delta;
        if (dir === 'rtl') {
          distX += delta - container.clientWidth;
        }
        distX = Math.max(0, Math.min(maxScrollLeft, distX));
        return { distX, distY: 0 };
      },
      []
    );

    const realignRenditionLayout = useCallback(
      async (
        rendition: Rendition,
        container: HTMLElement,
        reason: 'resize' | 'style' = 'style'
      ) => {
        clearPulseOverlay();
        const rev = ++layoutRevisionRef.current;
        activeRealignRevRef.current = rev;
        const startNavRev = navRevisionRef.current;

        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w <= 0 || h <= 0) {
          if (activeRealignRevRef.current === rev) {
            isRealigningRef.current = false;
          }
          return;
        }

        if (reason === 'style') {
          const stableAnchor =
            resizeAnchorCfiRef.current ??
            captureLiveVisibleCfi(rendition, container);
          pendingAnchorCfiRef.current = stableAnchor;
          resizeAnchorCfiRef.current = stableAnchor;
        } else {
          const stableAnchor =
            pendingAnchorCfiRef.current ??
            resizeAnchorCfiRef.current ??
            captureLiveVisibleCfi(rendition, container);
          pendingAnchorCfiRef.current = stableAnchor;
          resizeAnchorCfiRef.current = stableAnchor;
        }
        const anchorCfi = pendingAnchorCfiRef.current;
        isRealigningRef.current = true;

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
                isRealigningRef.current = false;
              }
              return;
            }
          }
        }

        try {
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
          let usedInPlaceResize = false;

          if (currentW > 0 && currentH > 0) {
            const managerLayoutName = (
              rendition as unknown as {
                manager?: { layout?: { name?: string } };
              }
            ).manager?.layout?.name;
            const activeViews = getRenditionViews(rendition);
            const canResizeInPlace =
              activeViews.length > 0 &&
              activeViews.every((v) => Boolean(v.contents && v.iframe)) &&
              managerLayoutName !== 'pre-paginated';

            if (
              canResizeInPlace &&
              applyRenditionStageDimensions(
                rendition,
                currentW,
                currentH,
                activeViews
              )
            ) {
              usedInPlaceResize = true;
            } else {
              (
                rendition.resize as (
                  width: number,
                  height: number,
                  epubcfi?: string
                ) => void
              )(currentW, currentH, anchorCfi);
            }
            lastObservedSizeRef.current = { w: currentW, h: currentH };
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

          // Align directly in place via the live Range/CFI coordinate without calling
          // DefaultViewManager.display() (which resets scrollTo(0, 0) and falls back to column 0
          // if locationOf fails), falling back cleanly only if view was recreated.
          let alignedInPlace = false;
          if (usedInPlaceResize && anchorCfi && epubScroller) {
            const resolved = resolveAnchorScrollPosition(
              rendition,
              container,
              anchorCfi
            );
            if (resolved) {
              const manager = (
                rendition as unknown as {
                  manager?: {
                    scrollTo?: (x: number, y: number, silent?: boolean) => void;
                    scrollLeft?: number;
                    scrollTop?: number;
                    ignore?: boolean;
                  };
                }
              ).manager;
              const deltaScrollX = Math.abs(
                epubScroller.scrollLeft - resolved.distX
              );
              const deltaScrollY = Math.abs(
                epubScroller.scrollTop - resolved.distY
              );
              if (deltaScrollX > 1 || deltaScrollY > 1) {
                if (typeof manager?.scrollTo === 'function') {
                  manager.scrollTo(resolved.distX, resolved.distY, true);
                  requestAnimationFrame(() => {
                    if (manager) manager.ignore = false;
                  });
                } else {
                  epubScroller.scrollLeft = resolved.distX;
                  epubScroller.scrollTop = resolved.distY;
                }
              }
              alignedInPlace = true;
            }
          }

          if (!alignedInPlace && anchorCfi) {
            // If non-in-place resize ran and rendition already queued display() via onResized,
            // wait for that queued task instead of issuing a second duplicate display(anchorCfi).
            const renditionLoc = (
              rendition as unknown as { location?: { start?: unknown }; q?: { enqueue: (fn: () => void) => Promise<unknown> } }
            );
            if (!usedInPlaceResize && renditionLoc.location?.start && renditionLoc.q) {
              await renditionLoc.q.enqueue(() => undefined);
            } else {
              await rendition.display(anchorCfi);
            }
            if (
              rev !== layoutRevisionRef.current ||
              navRevisionRef.current !== startNavRev ||
              renditionRef.current !== rendition
            ) {
              return;
            }
          }

          const finalViews = getRenditionViews(rendition);
          finalViews.forEach((v) => {
            if (v.element) v.element.style.visibility = 'visible';
            if (v.iframe) v.iframe.style.visibility = 'visible';
            v.pane?.render?.();
          });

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

          // Sync percentage/chapter label after in-place scroll without overwriting resizeAnchorCfiRef
          if (alignedInPlace) {
            const reportFn = (
              rendition as unknown as { reportLocation?: () => Promise<void> }
            ).reportLocation;
            if (typeof reportFn === 'function') {
              isRealigningRef.current = false;
              void reportFn.call(rendition);
            }
          }
        } catch {
          // Ignore
        } finally {
          if (activeRealignRevRef.current === rev) {
            isRealigningRef.current = false;
          }
        }
      },
      [
        applyStylesToContents,
        captureLiveVisibleCfi,
        clearPulseOverlay,
        resolveAnchorScrollPosition,
        syncHighlightsOnRendition,
      ]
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
      resizeAnchorCfiRef.current = undefined;
      lastEmittedSelKeyRef.current = '';
      lastEmittedLocKeyRef.current = '';
      isRealigningRef.current = false;
      appliedHighlightIdsRef.current.clear();

      const book = ePub(buffer.slice(0));
      bookRef.current = book;

      const setup = async () => {
        try {
          await book.ready;
          if (cancelled) return;

          const nav = await book.loaded.navigation;
          const spineItems = (
            book.spine as unknown as {
              spineItems?: Array<{ href?: string }>;
            }
          ).spineItems;
          const spineHrefs = (spineItems ?? [])
            .map((s) => s.href)
            .filter((h): h is string => Boolean(h));
          const pkg = book.packaging as unknown as {
            navPath?: string;
            ncxPath?: string;
          };
          const navBaseHref = pkg?.navPath || pkg?.ncxPath || undefined;
          const flatToc = flattenNavItems(
            nav?.toc ?? [],
            0,
            navBaseHref,
            spineHrefs
          );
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
            resizeOnOrientationChange: false,
            allowScriptedContent: false,
          } as Parameters<Book['renderTo']>[1]);
          renditionRef.current = rendition;

          // Harden epub.js Queue.run against rejected task promises so a failed
          // display()/section lookup can never permanently deadlock q.running.
          const rendQ = (rendition as unknown as {
            q?: {
              _q?: unknown[];
              running?: boolean | Promise<unknown>;
              paused?: boolean;
              defered?: { resolve: () => void; promise: Promise<void> };
              tick?: (cb: () => void) => void;
              dequeue?: () => Promise<unknown>;
              run?: () => Promise<void>;
            };
          }).q;
          if (
            rendQ &&
            typeof rendQ.run === 'function' &&
            typeof rendQ.dequeue === 'function'
          ) {
            rendQ.run = function safeQueueRun(this: typeof rendQ) {
              if (!this.running) {
                this.running = true;
                let resolveFn: () => void = () => undefined;
                const promise = new Promise<void>((res) => {
                  resolveFn = res;
                });
                this.defered = { resolve: resolveFn, promise };
              }
              const tickFn = this.tick ?? requestAnimationFrame;
              tickFn.call(window, () => {
                if (this._q && this._q.length) {
                  this.dequeue!().then(
                    () => this.run!(),
                    () => this.run!()
                  );
                } else {
                  this.defered?.resolve?.();
                  this.running = undefined;
                }
              });
              if (this.paused === true) {
                this.paused = false;
              }
              return this.defered?.promise ?? Promise.resolve();
            };
          }

          const epubScroller = container.querySelector(
            '.epub-container'
          ) as HTMLElement | null;
          if (epubScroller) {
            epubScroller.style.touchAction =
              flow === 'paginated' ? 'pan-y' : 'auto';
            const onContainerScroll = () => {
              if (!isRealigningRef.current && settingsRef.current.epubFlow === 'scrolled') {
                pendingAnchorCfiRef.current = undefined;
                resizeAnchorCfiRef.current = undefined;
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
                performPageTurnRef.current(swipeDir, { fromIframeOrSwipe: true });
              },
            });

            const onDocKeyDown = (e: KeyboardEvent) => {
              if (e.key === 'F11') return;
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
              if (
                (e.key === 'ArrowRight' || e.key === 'PageDown') &&
                !e.shiftKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey
              ) {
                e.preventDefault();
                performPageTurnRef.current('next', {
                  fromIframeOrSwipe: true,
                  isRepeat: e.repeat,
                });
              } else if (
                (e.key === 'ArrowLeft' || e.key === 'PageUp') &&
                !e.shiftKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey
              ) {
                e.preventDefault();
                performPageTurnRef.current('prev', {
                  fromIframeOrSwipe: true,
                  isRepeat: e.repeat,
                });
              } else if (
                e.key === ' ' &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey
              ) {
                if (settingsRef.current.epubFlow === 'paginated') {
                  e.preventDefault();
                  performPageTurnRef.current(e.shiftKey ? 'prev' : 'next', {
                    fromIframeOrSwipe: true,
                    isRepeat: e.repeat,
                  });
                } else {
                  clearIframeSelection(rendition);
                  onBeforeKeyTurnRef.current?.();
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
              if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') {
                return;
              }
              const iframe = container.querySelector('iframe');
              const rect = iframe?.getBoundingClientRect();
              const parentY = rect ? rect.top + e.clientY : e.clientY;
              const parentX = rect ? rect.left + e.clientX : e.clientX;
              if (e.pointerType === 'mouse' || !e.pointerType) {
                onPointerEdgeMoveRef.current?.(parentY, parentX);
              }

              // Hover purpose-label hit-testing against active view's tight highlight rects
              if (isPointerSelectingRef.current || highlightsRef.current.length === 0) {
                clearHoveredHighlight();
                return;
              }
              const activeDoc = contents.document;
              const views = getRenditionViews(rendition);
              let hitInfo: HighlightTooltipInfo | null = null;
              for (const view of views) {
                if (view.contents?.document !== activeDoc || !view.highlights) continue;
                const entries = Object.entries(view.highlights);
                for (let i = entries.length - 1; i >= 0; i--) {
                  const [cfiRange, entry] = entries[i];
                  const mark = entry?.mark;
                  if (!mark?.range) continue;
                  try {
                    const bounds = mark.range.getBoundingClientRect();
                    if (
                      e.clientX < bounds.left - 2 ||
                      e.clientX > bounds.right + 2 ||
                      e.clientY < bounds.top - 2 ||
                      e.clientY > bounds.bottom + 2
                    ) {
                      continue;
                    }
                    const rects =
                      typeof mark.filteredRanges === 'function'
                        ? mark.filteredRanges()
                        : activeDoc.body
                        ? extractTextNodeClientRects(activeDoc.body, mark.range, activeDoc)
                        : Array.from(mark.range.getClientRects());
                    const matchedRect = rects.find(
                      (r) =>
                        e.clientX >= r.left - 1 &&
                        e.clientX <= r.right + 1 &&
                        e.clientY >= r.top - 1 &&
                        e.clientY <= r.bottom + 1
                    );
                    if (!matchedRect) continue;
                    const found = highlightsRef.current.find(
                      (h) => h.cfiRange === cfiRange
                    );
                    if (!found) continue;
                    const vis = resolveHighlightVisuals(found, tokensRef.current);
                    hitInfo = {
                      highlightId: found.id,
                      label: vis.label,
                      swatch: vis.swatch,
                      border: vis.border,
                      x: (rect ? rect.left : 0) + matchedRect.left + matchedRect.width / 2,
                      y: (rect ? rect.top : 0) + matchedRect.top,
                      bottom: (rect ? rect.top : 0) + matchedRect.bottom,
                    };
                    break;
                  } catch {
                    // Ignore detached range during chapter unload
                  }
                }
                if (hitInfo) break;
              }
              if (hitInfo) {
                if (hoveredHighlightIdRef.current !== hitInfo.highlightId) {
                  hoveredHighlightIdRef.current = hitInfo.highlightId;
                  onHoverHighlightRef.current?.(hitInfo);
                }
              } else {
                clearHoveredHighlight();
              }
            };

            const onDocPointerLeave = () => {
              clearHoveredHighlight();
            };

            let selDebounceTimer = 0;
            let selRafId = 0;

            const emitIframeSelectionNow = () => {
              if (cancelled || renditionRef.current !== rendition) return;
              const sel = contents.window?.getSelection?.() ?? null;
              if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
                lastEmittedSelKeyRef.current = '';
                return;
              }
              const quote = sel.toString().replace(/\s+/g, ' ').trim();
              if (!quote) return;

              const rawRange = sel.getRangeAt(0);
              const trimmedRange = trimRangeEdges(rawRange, contents.document);
              let cfiRange = '';
              try {
                cfiRange = contents.cfiFromRange(trimmedRange);
              } catch {
                return;
              }
              if (!cfiRange) return;

              const selKey = `${cfiRange}|${quote}`;
              if (lastEmittedSelKeyRef.current === selKey) return;
              lastEmittedSelKeyRef.current = selKey;

              let x = window.innerWidth / 2;
              let y = window.innerHeight / 3;
              let bottom: number | undefined;
              try {
                const rects = contents.document.body
                  ? extractTextNodeClientRects(
                      contents.document.body,
                      trimmedRange,
                      contents.document
                    )
                  : Array.from(trimmedRange.getClientRects()).filter(
                      (r) => r.width > 0.5 && r.height > 0.5
                    );
                const firstRect =
                  rects[0] ?? trimmedRange.getBoundingClientRect();
                const iframe = container.querySelector('iframe');
                const iframeRect = iframe?.getBoundingClientRect();
                if (firstRect && iframeRect) {
                  x = iframeRect.left + firstRect.left + firstRect.width / 2;
                  const minTop =
                    rects.length > 0
                      ? Math.min(...rects.map((r) => r.top))
                      : firstRect.top;
                  const maxBottom =
                    rects.length > 0
                      ? Math.max(...rects.map((r) => r.bottom))
                      : firstRect.bottom;
                  y = iframeRect.top + minTop;
                  bottom = iframeRect.top + maxBottom;
                }
              } catch {
                // Fallback center coords
              }

              onSelectText({
                draft: { quote, x, y, bottom },
                cfiRange,
                locationLabel: latestLabelRef.current,
                percentage: latestPercentageRef.current,
              });
            };

            const scheduleImmediateSelectionCheck = () => {
              window.cancelAnimationFrame(selRafId);
              selRafId = window.requestAnimationFrame(() => {
                emitIframeSelectionNow();
              });
            };

            const onDocSelectionChange = () => {
              const sel = contents.window?.getSelection?.() ?? null;
              const hasSelection = Boolean(
                sel && !sel.isCollapsed && sel.toString().trim().length > 0
              );
              onSelectionActivityChangeRef.current?.(hasSelection);
              window.clearTimeout(selDebounceTimer);
              if (!hasSelection) {
                const hadEmitted = lastEmittedSelKeyRef.current !== '';
                lastEmittedSelKeyRef.current = '';
                const activeParent = document.activeElement;
                const toolbarFocused = Boolean(
                  activeParent instanceof Element &&
                    activeParent.closest?.('[data-highlight-popover="true"]')
                );
                if (
                  hadEmitted &&
                  !isPointerSelectingRef.current &&
                  !toolbarFocused
                ) {
                  onSelectionClearedRef.current?.();
                }
                return;
              }
              if (isPointerSelectingRef.current) return;
              // Fast keyboard / touch selection-handle response (~24ms vs epub.js 250ms)
              selDebounceTimer = window.setTimeout(() => {
                if (!isPointerSelectingRef.current) {
                  emitIframeSelectionNow();
                }
              }, 24);
            };

            // Capture phase ensures tapTracker records pre-dismiss selection state
            // and outside clicks inside the EPUB iframe dismiss HighlightPopover cleanly.
            const onDocPointerDownCapture = (e: PointerEvent) => {
              isPointerSelectingRef.current =
                e.pointerType !== 'touch' && e.button === 0;
              const sel = contents.window?.getSelection?.() ?? null;
              tapTracker.recordPointerDown(
                e.clientX,
                e.clientY,
                e.pointerType,
                sel
              );
              swipeCtrl.onPointerDown(e);
              const tol = e.pointerType === 'touch' ? 16 : 2;
              const belowTol = e.pointerType === 'touch' ? 28 : tol;
              const insideSelection = isPointInsideActiveSelection(
                sel,
                e.clientX,
                e.clientY,
                tol,
                belowTol
              );
              onContentPointerDownRef.current?.({ insideSelection });
            };

            const onDocPointerMoveCapture = (e: PointerEvent) => {
              swipeCtrl.onPointerMove(e);
            };

            const finishMouseSelectionFromEvent = () => {
              isPointerSelectingRef.current = false;
              window.clearTimeout(selDebounceTimer);
              scheduleImmediateSelectionCheck();
            };

            const onDocPointerUpCapture = (e: PointerEvent) => {
              const wasMouseSelecting = isPointerSelectingRef.current;
              isPointerSelectingRef.current = false;
              swipeCtrl.onPointerUp(e);
              onContentPointerEndRef.current?.();
              if (wasMouseSelecting || e.pointerType !== 'touch') {
                finishMouseSelectionFromEvent();
              }
            };

            const onDocMouseUpCapture = (e: MouseEvent) => {
              if (e.button !== 0) {
                isPointerSelectingRef.current = false;
                return;
              }
              finishMouseSelectionFromEvent();
            };

            const onParentWindowPointerEnd = () => {
              if (!isPointerSelectingRef.current) return;
              finishMouseSelectionFromEvent();
            };

            const onDocPointerCancelCapture = (e: PointerEvent) => {
              isPointerSelectingRef.current = false;
              swipeCtrl.onPointerCancel(e);
              onContentPointerEndRef.current?.();
            };

            const onDocContextMenuOrBlur = () => {
              isPointerSelectingRef.current = false;
            };

            const onDocTouchStartCapture = (e: TouchEvent) => {
              isPointerSelectingRef.current = false;
              swipeCtrl.onTouchStart(e);
            };

            const onDocTouchMoveCapture = (e: TouchEvent) => {
              swipeCtrl.onTouchMove(e);
            };

            const onDocTouchEndCapture = (e: TouchEvent) => {
              swipeCtrl.onTouchEnd(e);
              scheduleImmediateSelectionCheck();
            };

            const onDocTouchCancelCapture = () => {
              swipeCtrl.onTouchCancel();
            };

            const onDocLinkClickCapture = (e: MouseEvent) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                return;
              }
              const targetEl = e.target as Element | null;
              const linkEl = targetEl?.closest?.('a[href], area[href]');
              if (!linkEl) return;

              const rawHref = linkEl.getAttribute('href');
              const classification = classifyEpubLinkHref(rawHref);
              if (classification === 'ignore') return;

              if (classification === 'external') {
                linkEl.setAttribute('target', '_blank');
                linkEl.setAttribute('rel', 'noopener noreferrer');
                e.stopPropagation();
                return;
              }

              if (classification === 'other-scheme') {
                if (rawHref && rawHref.trim().toLowerCase().startsWith('javascript:')) {
                  e.preventDefault();
                }
                e.stopPropagation();
                return;
              }

              // Avoid intercepting swipe releases as link clicks
              if (swipeCtrl.wasRecentSwipe()) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }

              // Internal EPUB hyperlink: intercept before epub.js's bubble handler so we
              // resolve relative/fragment targets accurately and record the exact source CFI.
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();

              const spine = book.spine as unknown as {
                get?: (target: number | string) => { href?: string } | null;
                spineItems?: Array<{ href?: string }>;
              };
              const currentSection =
                typeof contents.sectionIndex === 'number'
                  ? spine.get?.(contents.sectionIndex)
                  : undefined;
              const currentSectionHref =
                currentSection?.href ?? latestHrefRef.current;
              const spineHrefs = (spine.spineItems ?? [])
                .map((s) => s.href)
                .filter((h): h is string => Boolean(h));

              const resolved = resolveEpubInternalHref(
                rawHref ?? '',
                currentSectionHref,
                spineHrefs
              );
              if (!resolved) {
                const rel = book.path?.relative?.(rawHref ?? '');
                if (!rel || !spine.get?.(rel)) return;
              }
              const effectiveTarget =
                resolved?.displayTarget ?? book.path.relative(rawHref ?? '');
              const targetHref =
                resolved?.spineHref ?? effectiveTarget.split('#')[0];
              const targetFragment = resolved?.fragment;

              // Capture the freshest exact CFI before leaving this reading position
              let liveCfi: string | undefined;
              if (!isRealigningRef.current) {
                try {
                  const curLoc = rendition.currentLocation?.() as unknown as {
                    start?: { cfi?: string };
                  };
                  liveCfi = curLoc?.start?.cfi;
                } catch {
                  liveCfi = undefined;
                }
              }
              const sourceCfi =
                liveCfi ?? resizeAnchorCfiRef.current ?? latestCfiRef.current;
              const sourceFragment =
                linkEl.getAttribute('id') ??
                linkEl.closest('[id]')?.getAttribute('id') ??
                undefined;
              const sourceLabel =
                findMatchingChapterLabel(tocRef.current, currentSectionHref) ??
                latestLabelRef.current;

              onBeforeKeyTurnRef.current?.();

              if (sourceCfi) {
                onInternalLinkNavigateRef.current?.({
                  id: `nav-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  bookId: bookIdRef.current,
                  sourceCfi,
                  sourceHref: currentSectionHref,
                  sourceFragment,
                  sourceLabel,
                  sourcePercentage: latestPercentageRef.current,
                  targetHref,
                  targetFragment,
                  createdAt: Date.now(),
                });
              }

              void navigateToTarget(effectiveTarget, 'link');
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
            doc.addEventListener('pointerleave', onDocPointerLeave);
            doc.addEventListener('selectionchange', onDocSelectionChange);
            doc.addEventListener('pointerdown', onDocPointerDownCapture, true);
            doc.addEventListener('pointermove', onDocPointerMoveCapture, true);
            doc.addEventListener('pointerup', onDocPointerUpCapture, true);
            doc.addEventListener('mouseup', onDocMouseUpCapture, true);
            doc.addEventListener('pointercancel', onDocPointerCancelCapture, true);
            doc.addEventListener('contextmenu', onDocContextMenuOrBlur, true);
            contents.window?.addEventListener('blur', onDocContextMenuOrBlur);
            window.addEventListener('pointerup', onParentWindowPointerEnd);
            window.addEventListener('mouseup', onParentWindowPointerEnd);
            window.addEventListener('pointercancel', onParentWindowPointerEnd);
            window.addEventListener('blur', onDocContextMenuOrBlur);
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
            doc.addEventListener('click', onDocLinkClickCapture, true);
            doc.addEventListener('click', onDocClick);

            const cleanupListeners = () => {
              window.clearTimeout(selDebounceTimer);
              window.cancelAnimationFrame(selRafId);
              doc.removeEventListener('keydown', onDocKeyDown);
              doc.removeEventListener('pointermove', onDocPointerMove);
              doc.removeEventListener('pointerleave', onDocPointerLeave);
              doc.removeEventListener('selectionchange', onDocSelectionChange);
              doc.removeEventListener('pointerdown', onDocPointerDownCapture, true);
              doc.removeEventListener('pointermove', onDocPointerMoveCapture, true);
              doc.removeEventListener('pointerup', onDocPointerUpCapture, true);
              doc.removeEventListener('mouseup', onDocMouseUpCapture, true);
              doc.removeEventListener('pointercancel', onDocPointerCancelCapture, true);
              doc.removeEventListener('contextmenu', onDocContextMenuOrBlur, true);
              contents.window?.removeEventListener('blur', onDocContextMenuOrBlur);
              window.removeEventListener('pointerup', onParentWindowPointerEnd);
              window.removeEventListener('mouseup', onParentWindowPointerEnd);
              window.removeEventListener('pointercancel', onParentWindowPointerEnd);
              window.removeEventListener('blur', onDocContextMenuOrBlur);
              doc.removeEventListener('touchstart', onDocTouchStartCapture, true);
              doc.removeEventListener('touchmove', onDocTouchMoveCapture, true);
              doc.removeEventListener('touchend', onDocTouchEndCapture, true);
              doc.removeEventListener('touchcancel', onDocTouchCancelCapture, true);
              doc.removeEventListener('click', onDocLinkClickCapture, true);
              doc.removeEventListener('click', onDocClick);
              onSelectionActivityChangeRef.current?.(false);
              clearHoveredHighlight();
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
                    views.forEach((v) => {
                      refineViewHighlightMarks(v);
                      v.pane?.render?.();
                    });
                  } catch {
                    // Ignore
                  }
                });
              })
              .catch(() => undefined);
          });

          rendition.hooks.render.register((view: unknown) => {
            refineViewHighlightMarks(view as InternalEpubView);
          });

          rendition.on('relocated', (location: { start: { cfi: string; href?: string; percentage?: number } }) => {
            if (cancelled || isRealigningRef.current) return;
            const cfi = location?.start?.cfi;
            if (!cfi) return;
            const prevCfi = latestCfiRef.current;
            const preservedResizeCfi = resizeAnchorCfiRef.current;
            const effectiveCfi = preservedResizeCfi ?? cfi;
            latestCfiRef.current = effectiveCfi;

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
                pct = Math.round(book.locations.percentageFromCfi(effectiveCfi) * 100);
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
            if (location.start.href) {
              latestHrefRef.current = location.start.href;
            }

            const locKey = `${effectiveCfi}|${pct}|${chapterLabel}|${location.start.href ?? ''}`;
            if (lastEmittedLocKeyRef.current === locKey) {
              return;
            }
            lastEmittedLocKeyRef.current = locKey;

            onLocationChange(
              {
                cfi: effectiveCfi,
                percentage: pct,
                label: chapterLabel,
              },
              location.start.href
            );
          });

          rendition.on('selected', (cfiRange: string, contents: Contents) => {
            if (isPointerSelectingRef.current) return;
            const sel = contents.window.getSelection();
            const quote = sel?.toString().replace(/\s+/g, ' ').trim();
            if (!quote) return;

            let effectiveCfiRange = cfiRange;
            let trimmedRange: Range | undefined;
            if (sel && sel.rangeCount > 0) {
              trimmedRange = trimRangeEdges(
                sel.getRangeAt(0),
                contents.document
              );
              try {
                const tightCfi = contents.cfiFromRange(trimmedRange);
                if (tightCfi) effectiveCfiRange = tightCfi;
              } catch {
                // Keep original CFI range fallback
              }
            }

            const selKey = `${effectiveCfiRange}|${quote}`;
            if (lastEmittedSelKeyRef.current === selKey) return;
            lastEmittedSelKeyRef.current = selKey;

            let x = window.innerWidth / 2;
            let y = window.innerHeight / 3;
            let bottom: number | undefined;
            try {
              const range = trimmedRange ?? sel?.getRangeAt(0);
              const rects =
                range && contents.document.body
                  ? extractTextNodeClientRects(
                      contents.document.body,
                      range,
                      contents.document
                    )
                  : range
                  ? Array.from(range.getClientRects()).filter(
                      (r) => r.width > 0.5 && r.height > 0.5
                    )
                  : [];
              const rect = rects[0] ?? range?.getBoundingClientRect();
              const iframe = container.querySelector('iframe');
              const iframeRect = iframe?.getBoundingClientRect();
              if (rect && iframeRect) {
                x = iframeRect.left + rect.left + rect.width / 2;
                const minTop =
                  rects.length > 0
                    ? Math.min(...rects.map((r) => r.top))
                    : rect.top;
                const maxBottom =
                  rects.length > 0
                    ? Math.max(...rects.map((r) => r.bottom))
                    : rect.bottom;
                y = iframeRect.top + minTop;
                bottom = iframeRect.top + maxBottom;
              }
            } catch {
              // Fallback center coords
            }

            onSelectText({
              draft: { quote, x, y, bottom },
              cfiRange: effectiveCfiRange,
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
          } else if (startTarget && initNavRev === navRevisionRef.current) {
            void arriveAtTarget(
              rendition,
              container,
              startTarget,
              'return',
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

          // Generate locations asynchronously after initial idle paint so first-interaction
          // selection/navigation is never blocked by heavy full-book DOM parsing.
          if (book.locations.length() === 0) {
            const scheduleLocations = (delayMs: number) => {
              const winIdle = window as Window & {
                requestIdleCallback?: (
                  cb: () => void,
                  opts?: { timeout: number }
                ) => number;
              };
              const runLocationsGen = () => {
                if (cancelled) return;
                if (isPointerSelectingRef.current) {
                  scheduleLocations(350);
                  return;
                }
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
              };
              if (typeof winIdle.requestIdleCallback === 'function') {
                winIdle.requestIdleCallback(runLocationsGen, { timeout: delayMs });
              } else {
                window.setTimeout(runLocationsGen, Math.min(450, delayMs));
              }
            };
            scheduleLocations(1200);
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

    // Resize observer for F11, native fullscreen, immersive mode, & viewport changes
    useEffect(() => {
      const el = containerRef.current;
      if (!el || !ready) return;
      if (lastObservedSizeRef.current.w <= 0 || lastObservedSizeRef.current.h <= 0) {
        lastObservedSizeRef.current = { w: el.clientWidth, h: el.clientHeight };
      }
      const scheduleRealign = (fromFsOrOrientation = false) => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w <= 0 || h <= 0) return;

        const rendition = renditionRef.current;
        const stageSize = (
          rendition as unknown as {
            manager?: { _stageSize?: { width: number; height: number } };
          } | null
        )?.manager?._stageSize;

        const dwObserved = Math.abs(w - lastObservedSizeRef.current.w);
        const dhObserved = Math.abs(h - lastObservedSizeRef.current.h);
        const dwStage = stageSize ? Math.abs(w - stageSize.width) : dwObserved;
        const dhStage = stageSize ? Math.abs(h - stageSize.height) : dhObserved;
        if (dwObserved <= 2 && dhObserved <= 2 && dwStage <= 2 && dhStage <= 2) {
          return;
        }

        if (!pendingAnchorCfiRef.current) {
          const anchor =
            resizeAnchorCfiRef.current ??
            (rendition ? captureLiveVisibleCfi(rendition, el) : latestCfiRef.current);
          if (anchor) {
            pendingAnchorCfiRef.current = anchor;
            resizeAnchorCfiRef.current = anchor;
          }
        }
        isRealigningRef.current = true;
        lastObservedSizeRef.current = { w, h };
        window.clearTimeout(realignTimerRef.current);
        realignTimerRef.current = window.setTimeout(() => {
          realignTimerRef.current = undefined;
          const activeRendition = renditionRef.current;
          if (!activeRendition) return;
          void realignRenditionLayout(activeRendition, el, 'resize');
        }, fromFsOrOrientation ? 140 : 95);
      };
      const unsubFs = subscribeFullscreenAndOrientationChange(() => {
        scheduleRealign(true);
      });
      const unsubBrowserFs = subscribeBrowserFullscreenChange(() => {
        scheduleRealign(false);
      });
      const onWindowResize = () => scheduleRealign(false);
      window.addEventListener('resize', onWindowResize);
      const ro = new ResizeObserver(() => scheduleRealign(false));
      ro.observe(el);
      return () => {
        window.clearTimeout(realignTimerRef.current);
        realignTimerRef.current = undefined;
        unsubFs();
        unsubBrowserFs();
        window.removeEventListener('resize', onWindowResize);
        ro.disconnect();
      };
    }, [ready, realignRenditionLayout, captureLiveVisibleCfi]);

    const performPageTurn = useCallback(
      (
        dir: PageTurnDirection,
        options?: { fromIframeOrSwipe?: boolean; isRepeat?: boolean }
      ) => {
        const rendition = renditionRef.current;
        if (!rendition) return;

        if (options?.isRepeat) {
          const now = Date.now();
          if (now - lastRepeatTurnAtRef.current < 180) return;
          lastRepeatTurnAtRef.current = now;
        }

        const paginated = settingsRef.current.epubFlow === 'paginated';
        const manager = (
          rendition as unknown as {
            manager?: {
              views?: {
                length: number;
                first?: () => { section?: { prev?: () => unknown } } | undefined;
                last?: () => { section?: { next?: () => unknown } } | undefined;
              };
              container?: HTMLElement;
              layout?: { delta?: number };
              settings?: { axis?: string; direction?: string };
            };
          }
        ).manager;

        let turnKind: 'blocked' | 'same-section' | 'cross-section' =
          'cross-section';
        if (manager?.views && manager.views.length > 0) {
          const firstView = manager.views.first?.();
          const lastView = manager.views.last?.();
          const hasAdjacent =
            dir === 'next'
              ? Boolean(lastView?.section?.next?.())
              : Boolean(firstView?.section?.prev?.());

          if (
            paginated &&
            manager.settings?.axis === 'horizontal' &&
            manager.settings?.direction !== 'rtl' &&
            manager.container &&
            (manager.layout?.delta ?? 0) > 0
          ) {
            const scroller = manager.container;
            const delta = manager.layout!.delta!;
            if (dir === 'next') {
              const left = scroller.scrollLeft + scroller.offsetWidth + delta;
              turnKind =
                left <= scroller.scrollWidth
                  ? 'same-section'
                  : hasAdjacent
                  ? 'cross-section'
                  : 'blocked';
            } else {
              turnKind =
                scroller.scrollLeft > 1
                  ? 'same-section'
                  : hasAdjacent
                  ? 'cross-section'
                  : 'blocked';
            }
          } else if (!hasAdjacent && !paginated) {
            turnKind = 'blocked';
          }
        }

        if (turnKind === 'blocked') return;

        cancelScheduledRealign();
        navRevisionRef.current += 1;
        isRealigningRef.current = false;
        pendingAnchorCfiRef.current = undefined;
        resizeAnchorCfiRef.current = undefined;
        clearPulseOverlay();
        clearHoveredHighlight();
        clearIframeSelection(rendition);
        if (options?.fromIframeOrSwipe) {
          onBeforeKeyTurnRef.current?.();
        }

        if (paginated) {
          if (turnKind === 'same-section') {
            pendingTurnDirRef.current = null;
            triggerTurnRef.current(dir);
          } else {
            pendingTurnDirRef.current = dir;
          }
        } else {
          pendingTurnDirRef.current = null;
        }

        if (dir === 'next') void rendition.next();
        else void rendition.prev();
      },
      [cancelScheduledRealign, clearIframeSelection, clearPulseOverlay]
    );
    performPageTurnRef.current = performPageTurn;

    useImperativeHandle(
      ref,
      () => ({
        prev: () => {
          performPageTurn('prev');
        },
        next: () => {
          performPageTurn('next');
        },
        goToCfiOrTarget: (
          target: string,
          options?: {
            kind?: 'bookmark' | 'highlight' | 'toc' | 'search' | 'link' | 'return';
            highlightId?: string;
            onDisplayed?: () => void;
          }
        ) =>
          navigateToTarget(target, options?.kind ?? 'toc', options?.onDisplayed),
        clearSelection: () => {
          lastEmittedSelKeyRef.current = '';
          clearIframeSelection();
        },
        getSelectionCoords: () => {
          const rendition = renditionRef.current;
          const container = containerRef.current;
          if (!rendition || !container) return null;
          try {
            const contentsList = rendition.getContents() as unknown as Contents[];
            for (const c of contentsList) {
              const sel = c.window?.getSelection?.();
              if (!sel || sel.isCollapsed || sel.rangeCount === 0) continue;
              const doc = c.document;
              const trimmed = trimRangeEdges(sel.getRangeAt(0), doc);
              const rects = doc.body
                ? extractTextNodeClientRects(doc.body, trimmed, doc)
                : Array.from(trimmed.getClientRects()).filter(
                    (r) => r.width > 0.5 && r.height > 0.5
                  );
              const firstRect = rects[0] ?? trimmed.getBoundingClientRect();
              const iframe = container.querySelector('iframe');
              const iframeRect = iframe?.getBoundingClientRect();
              if (firstRect && iframeRect) {
                const minTop =
                  rects.length > 0
                    ? Math.min(...rects.map((r) => r.top))
                    : firstRect.top;
                const maxBottom =
                  rects.length > 0
                    ? Math.max(...rects.map((r) => r.bottom))
                    : firstRect.bottom;
                return {
                  x: iframeRect.left + firstRect.left + firstRect.width / 2,
                  y: iframeRect.top + minTop,
                  bottom: iframeRect.top + maxBottom,
                };
              }
            }
          } catch {
            // Ignore
          }
          return null;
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
    [clearHoveredHighlight, clearIframeSelection, navigateToTarget, performPageTurn]
  );

    const colMaxWidth = COLUMN_WIDTH_MAP[readerSettings.columnWidth].maxWidthPx;

    if (loadError) {
      return (
        <div className="flex h-full items-center justify-center p-8 text-center">
          <div className="max-w-md space-y-2">
            <p className="font-editorial text-xl font-semibold">
              Could not open this EPUB
            </p>
            <p style={{ color: tokens.secondaryText }} className="text-sm">
              {loadError}
            </p>
          </div>
        </div>
      );
    }

    return (
      <div className="relative h-full w-full flex justify-center overflow-hidden">
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span
              style={{ color: tokens.secondaryText }}
              className="text-xs uppercase tracking-widest"
            >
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
            onPointerCancel={(e) => stageSwipeRef.current.onPointerCancel(e)}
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
            className={`h-full min-w-0 min-h-0 overflow-hidden ${
              isPaginated ? 'reader-content' : 'w-full'
            }`}
          />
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
EpubReaderView.displayName = 'EpubReaderView';
