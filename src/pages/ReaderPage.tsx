import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowLeft,
  Bookmark as BookmarkIcon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Highlighter,
  Info,
  ListTree,
  Maximize2,
  Minimize2,
  Search,
  Type,
} from 'lucide-react';
import type {
  BookLocation,
  Bookmark,
  Highlight,
  HighlightColorId,
  PdfHighlightRect,
  ReaderNavigationRequest,
  SearchMatch,
  TocItem,
} from '../types';
import {
  DUPLICATE_BOOKMARK_MESSAGE,
  findDuplicateBookmark,
} from '../books/bookmarks';
import { createVisibleReadingStopwatch } from '../books/stateHelpers';
import { getBookFileBuffer } from '../storage/db';
import { useLibrary } from '../context/LibraryContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter, type AppRoute } from '../context/RouterContext';
import {
  EpubReaderView,
  type ReaderEngineHandle,
} from '../components/reader/EpubReaderView';
import {
  PdfReaderView,
  type PdfReaderHandle,
} from '../components/reader/PdfReaderView';
import {
  TxtReaderView,
  type TxtReaderHandle,
} from '../components/reader/TxtReaderView';
import {
  ReaderSidebar,
  type SidebarTab,
} from '../components/reader/ReaderSidebar';
import { ReaderSettingsPanel } from '../components/reader/ReaderSettingsPanel';
import {
  HighlightPopover,
  type SelectionDraft,
} from '../components/reader/HighlightPopover';
import { useImmersiveReaderUI } from '../hooks/useImmersiveReaderUI';
import {
  exitDocumentFullscreen,
  getFullscreenElement,
  isBrowserDisplayFullscreen,
  isEventInsideHighlightToolbar,
  isPointInsideActiveSelection,
  requestElementFullscreen,
  subscribeBrowserFullscreenChange,
  subscribeFullscreenAndOrientationChange,
} from '../utils/readerGestures';

interface ReaderPageProps {
  bookId: string;
  jump?: Extract<AppRoute, { name: 'reader' }>['jump'];
}

type PendingSelectionMeta =
  | {
      format: 'epub';
      cfiRange: string;
      locationLabel: string;
      percentage: number;
    }
  | {
      format: 'pdf';
      pageNumber: number;
      rects: PdfHighlightRect[];
      percentage: number;
    }
  | {
      format: 'txt';
      chapterIndex: number;
      startOffset: number;
      endOffset: number;
      locationLabel: string;
      percentage: number;
    };

export const ReaderPage: React.FC<ReaderPageProps> = ({ bookId, jump }) => {
  const {
    books,
    bookmarks,
    highlights,
    isLoading: libraryLoading,
    markBookOpened,
    updateProgress,
    cacheEpubLocations,
    updateBookNotes,
    addBookmark,
    removeBookmark,
    addHighlight,
    updateHighlight,
    removeHighlight,
    recordReadingTime,
  } = useLibrary();
  const { settings, readingThemeTokens } = useTheme();
  const { navigate } = useRouter();

  const book = useMemo(
    () => books.find((b) => b.id === bookId),
    [books, bookId]
  );

  const [buffer, setBuffer] = useState<ArrayBuffer | null>(null);
  const [bufferError, setBufferError] = useState<string | null>(null);
  const [toc, setToc] = useState<TocItem[]>([]);
  const [activeHrefOrIndex, setActiveHrefOrIndex] = useState<
    string | number | undefined
  >(undefined);
  const [liveLocation, setLiveLocation] = useState<BookLocation | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('toc');
  const [notesDraftByBook, setNotesDraftByBook] = useState<
    Record<string, string>
  >({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(() =>
    Boolean(getFullscreenElement())
  );
  const [isBrowserFullscreen, setIsBrowserFullscreen] = useState(() =>
    isBrowserDisplayFullscreen()
  );
  const [hasActiveSelection, setHasActiveSelection] = useState(false);
  const [iframeSelectionActive, setIframeSelectionActive] = useState(false);
  const [bookmarkToast, setBookmarkToast] = useState<{
    message: string;
    tone: 'success' | 'duplicate';
    id: number;
  } | null>(null);

  const [selectionDraft, setSelectionDraft] = useState<SelectionDraft | null>(
    null
  );
  const [pendingMeta, setPendingMeta] = useState<PendingSelectionMeta | null>(
    null
  );
  const [editingHighlight, setEditingHighlight] = useState<Highlight | null>(
    null
  );

  const {
    ui,
    enterImmersive,
    exitImmersive,
    showBoth,
    toggleToolbars,
    handleTapReadingSurface,
    handlePointerEdgeMove,
    setToolbarHovered,
    resetIdleTimer,
    handleScrollActivity,
  } = useImmersiveReaderUI({
    initialImmersive: false,
    autoHideEnabled: settings.reader.autoHideToolbar,
    settingsOpen,
    popupOpen: Boolean(selectionDraft),
    sidebarOpen,
    selecting: hasActiveSelection || iframeSelectionActive,
  });

  const epubRef = useRef<ReaderEngineHandle>(null);
  const pdfRef = useRef<PdfReaderHandle>(null);
  const txtRef = useRef<TxtReaderHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const highlightPopoverRef = useRef<HTMLDivElement>(null);
  const selectionDraftRef = useRef<SelectionDraft | null>(null);
  selectionDraftRef.current = selectionDraft;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const liveLocationRef = useRef<BookLocation | null>(null);
  liveLocationRef.current = liveLocation;
  const bookmarksRef = useRef(bookmarks);
  bookmarksRef.current = bookmarks;
  const highlightsRef = useRef(highlights);
  highlightsRef.current = highlights;
  const bookmarkToastTimerRef = useRef<number | undefined>(undefined);
  const progressFlushTimerRef = useRef<number | undefined>(undefined);
  const pendingProgressRef = useRef<{
    bookId: string;
    loc: BookLocation;
  } | null>(null);
  const committedInitialLocBookIdRef = useRef<string | null>(null);
  const navCounterRef = useRef(0);
  const dismissedPopoverThisTapRef = useRef(false);
  const dismissTapResetTimerRef = useRef<number | undefined>(undefined);
  const enteredNativeFsRef = useRef(false);
  const [toolbarHeights, setToolbarHeights] = useState({ top: 57, bottom: 47 });

  useEffect(() => {
    return () => {
      window.clearTimeout(bookmarkToastTimerRef.current);
    };
  }, []);

  const showBookmarkToast = useCallback(
    (message: string, tone: 'success' | 'duplicate') => {
      window.clearTimeout(bookmarkToastTimerRef.current);
      const id = Date.now() + Math.random();
      setBookmarkToast({ message, tone, id });
      bookmarkToastTimerRef.current = window.setTimeout(
        () => setBookmarkToast(null),
        tone === 'duplicate' ? 3200 : 2200
      );
    },
    []
  );

  const bookBookmarks = useMemo(
    () =>
      bookmarks
        .filter((bm) => bm.bookId === bookId)
        .sort((a, b) => b.createdAt - a.createdAt),
    [bookmarks, bookId]
  );

  const bookHighlights = useMemo(
    () =>
      highlights
        .filter((hl) => hl.bookId === bookId)
        .sort((a, b) => b.createdAt - a.createdAt),
    [highlights, bookId]
  );

  const initialJump = useMemo<ReaderNavigationRequest | undefined>(() => {
    if (!jump) return undefined;
    const hasTarget =
      jump.cfi ||
      jump.page !== undefined ||
      jump.chapter !== undefined ||
      jump.offset !== undefined ||
      jump.paragraph !== undefined ||
      jump.highlightId ||
      jump.bookmarkId;
    if (!hasTarget) return undefined;

    const hl = jump.highlightId
      ? highlightsRef.current.find((h) => h.id === jump.highlightId)
      : undefined;
    const bm = jump.bookmarkId
      ? bookmarksRef.current.find((b) => b.id === jump.bookmarkId)
      : undefined;

    const kind: ReaderNavigationRequest['kind'] = jump.highlightId
      ? 'highlight'
      : 'bookmark';
    const requestKey = [
      bookId,
      kind,
      jump.highlightId ?? '',
      jump.bookmarkId ?? '',
      jump.cfi ?? '',
      jump.page ?? '',
      jump.chapter ?? '',
      jump.offset ?? '',
      jump.paragraph ?? '',
      jump.ratio ?? '',
    ].join('|');

    return {
      requestKey,
      kind,
      cfi: jump.cfi ?? hl?.cfiRange ?? bm?.location.cfi,
      page: jump.page ?? hl?.pageNumber ?? bm?.location.page,
      scrollRatio: jump.ratio ?? bm?.location.scrollRatio,
      chapterIndex:
        jump.chapter ?? hl?.chapterIndex ?? bm?.location.chapterIndex,
      charOffset: jump.offset ?? hl?.startOffset ?? bm?.location.charOffset,
      endOffset: hl?.endOffset,
      paragraphIndex: jump.paragraph ?? bm?.location.paragraphIndex,
      highlightId: jump.highlightId,
      bookmarkId: jump.bookmarkId,
      pdfRects: hl?.pdfRects,
    };
  }, [bookId, jump]);

  // Load book binary from IndexedDB
  useEffect(() => {
    let cancelled = false;
    window.clearTimeout(bookmarkToastTimerRef.current);
    setBookmarkToast(null);
    setBuffer(null);
    setBufferError(null);
    setToc([]);
    setLiveLocation(null);
    setActiveHrefOrIndex(undefined);
    setSidebarOpen(false);
    setSettingsOpen(false);
    setSelectionDraft(null);
    setEditingHighlight(null);
    setPendingMeta(null);
    setHasActiveSelection(false);
    setIframeSelectionActive(false);
    if (!uiRef.current.immersive) {
      showBoth();
    }

    const load = async () => {
      try {
        const data = await getBookFileBuffer(bookId);
        if (cancelled) return;
        if (!data) {
          setBufferError('Book file data could not be found in local storage.');
          return;
        }
        setBuffer(data);
        await markBookOpened(bookId);
      } catch (err) {
        if (!cancelled) {
          setBufferError(
            err instanceof Error ? err.message : 'Unable to open book file.'
          );
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [bookId, markBookOpened, showBoth]);

  // Active reading time tracker (tracks strictly while tab/document is visible)
  useEffect(() => {
    if (!book || !buffer) return;
    const currentBookId = book.id;
    const stopwatch = createVisibleReadingStopwatch(
      document.visibilityState === 'visible'
    );

    const onVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      stopwatch.setVisible(visible);
      if (!visible) {
        const pausedChunk = stopwatch.consumeChunkSeconds(3);
        if (pausedChunk > 0) {
          void recordReadingTime(currentBookId, pausedChunk);
        }
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    const timer = window.setInterval(() => {
      const sec = stopwatch.consumeChunkSeconds(15);
      if (sec > 0) {
        void recordReadingTime(currentBookId, sec);
      }
    }, 5000);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      const remainder = stopwatch.consumeRemainingSeconds(3);
      if (remainder > 0) {
        void recordReadingTime(currentBookId, remainder);
      }
    };
  }, [book?.id, buffer, recordReadingTime]);

  // Track rendered header/footer heights for immersive floating overlay clearance
  useEffect(() => {
    let rafId = 0;
    const measure = () => {
      const topH = headerRef.current?.offsetHeight ?? 57;
      const bottomH = footerRef.current?.offsetHeight ?? 47;
      setToolbarHeights((prev) =>
        prev.top === topH && prev.bottom === bottomH
          ? prev
          : { top: topH, bottom: bottomH }
      );
    };
    const scheduleMeasure = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(measure);
    };
    measure();
    const unsubFs = subscribeFullscreenAndOrientationChange(scheduleMeasure);
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(measure)
        : null;
    if (ro && headerRef.current) ro.observe(headerRef.current);
    if (ro && footerRef.current) ro.observe(footerRef.current);
    return () => {
      window.cancelAnimationFrame(rafId);
      unsubFs();
      ro?.disconnect();
    };
  }, [book?.id, libraryLoading]);

  // Close floating Reader Panel when clicking outside without blocking selection
  useEffect(() => {
    if (!sidebarOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        return;
      }
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const clickedProtected = path.some(
        (node) =>
          node instanceof Element &&
          node.matches(
            '[data-reader-panel], [data-reader-panel-trigger], [data-reader-toolbar], [data-reader-control], [role="dialog"]'
          )
      );
      if (clickedProtected) return;

      const target = e.target as Element | null;
      if (target && !target.isConnected) return;
      if (
        target?.closest(
          '[data-reader-panel], [data-reader-panel-trigger], [data-reader-toolbar], [data-reader-control], [role="dialog"]'
        )
      ) {
        return;
      }
      setSidebarOpen(false);
    };
    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, [sidebarOpen]);

  // Track active DOM text selection in parent document so toolbars never auto-hide mid-selection
  useEffect(() => {
    const onSelectionChange = () => {
      const sel = window.getSelection();
      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT')
      ) {
        setHasActiveSelection(false);
        return;
      }
      setHasActiveSelection(
        Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
      );
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () =>
      document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  // Native Fullscreen API sync (independent from browser F11 fullscreen)
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(getFullscreenElement());
      setIsNativeFullscreen(active);
      setIsBrowserFullscreen(isBrowserDisplayFullscreen());
      if (!active && enteredNativeFsRef.current) {
        enteredNativeFsRef.current = false;
        exitImmersive();
      }
    };
    return subscribeFullscreenAndOrientationChange(onFsChange);
  }, [exitImmersive]);

  // Browser-level fullscreen (e.g. F11) & resize tracking — never toggles Element Fullscreen
  useEffect(() => {
    const onBrowserFsChange = () => {
      setIsBrowserFullscreen(isBrowserDisplayFullscreen());
    };
    onBrowserFsChange();
    return subscribeBrowserFullscreenChange(onBrowserFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const fsActive = Boolean(getFullscreenElement());
    if (fsActive || uiRef.current.immersive) {
      enteredNativeFsRef.current = false;
      exitImmersive();
      if (fsActive) {
        await exitDocumentFullscreen().catch(() => undefined);
      }
      return;
    }

    enterImmersive();
    if (
      rootRef.current &&
      !getFullscreenElement() &&
      !isBrowserDisplayFullscreen()
    ) {
      try {
        enteredNativeFsRef.current = await requestElementFullscreen(
          rootRef.current
        );
      } catch {
        // Native fullscreen blocked/unavailable (e.g. mobile Safari) — retain app-level immersive mode
        enteredNativeFsRef.current = false;
      }
    }
  }, [enterImmersive, exitImmersive]);

  const clearSelectionOverlay = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    epubRef.current?.clearSelection();
    pdfRef.current?.clearSelection();
    txtRef.current?.clearSelection();
  }, []);

  const dismissSelectionDraft = useCallback(() => {
    clearSelectionOverlay();
    setSelectionDraft(null);
    setEditingHighlight(null);
    setPendingMeta(null);
  }, [clearSelectionOverlay]);

  const markPopoverDismissedOnPointer = useCallback(() => {
    dismissedPopoverThisTapRef.current = true;
    window.clearTimeout(dismissTapResetTimerRef.current);
  }, []);

  const scheduleDismissTapReset = useCallback(() => {
    window.clearTimeout(dismissTapResetTimerRef.current);
    dismissTapResetTimerRef.current = window.setTimeout(() => {
      dismissedPopoverThisTapRef.current = false;
    }, 120);
  }, []);

  const onReaderSurfaceTap = useCallback(
    (pointerType?: string) => {
      if (dismissedPopoverThisTapRef.current) {
        dismissedPopoverThisTapRef.current = false;
        return;
      }
      handleTapReadingSurface(pointerType);
    },
    [handleTapReadingSurface]
  );

  const handleContentPointerDown = useCallback(
    ({ insideSelection }: { insideSelection: boolean }) => {
      if (!selectionDraftRef.current) return;
      if (insideSelection) return;
      markPopoverDismissedOnPointer();
      dismissSelectionDraft();
    },
    [markPopoverDismissedOnPointer, dismissSelectionDraft]
  );

  // Dismiss HighlightPopover when clicking/tapping anywhere outside the toolbar
  // and outside the active text selection. Capture phase runs before the browser
  // collapses DOM selection on outside click.
  useEffect(() => {
    return () => {
      window.clearTimeout(dismissTapResetTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!selectionDraft) return;
    const onPointerDownCapture = (e: PointerEvent) => {
      if (isEventInsideHighlightToolbar(e, highlightPopoverRef.current)) {
        return;
      }

      const target = e.target;
      if (editingHighlight && target instanceof Element) {
        const stacked =
          typeof document.elementsFromPoint === 'function'
            ? document.elementsFromPoint(e.clientX, e.clientY)
            : [target];
        for (const node of stacked) {
          const markEl =
            node instanceof Element
              ? node.closest('[data-highlight-id], .imthereader-hl')
              : null;
          if (markEl) {
            const idAttr = markEl.getAttribute('data-highlight-id');
            if (!idAttr || idAttr === editingHighlight.id) {
              return;
            }
          }
        }
      }

      const tol = e.pointerType === 'touch' ? 8 : 2;
      if (
        isPointInsideActiveSelection(
          window.getSelection(),
          e.clientX,
          e.clientY,
          tol
        )
      ) {
        return;
      }

      markPopoverDismissedOnPointer();
      dismissSelectionDraft();
    };

    document.addEventListener('pointerdown', onPointerDownCapture, true);
    document.addEventListener('pointerup', scheduleDismissTapReset, true);
    document.addEventListener('pointercancel', scheduleDismissTapReset, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDownCapture, true);
      document.removeEventListener('pointerup', scheduleDismissTapReset, true);
      document.removeEventListener('pointercancel', scheduleDismissTapReset, true);
    };
  }, [
    selectionDraft,
    editingHighlight,
    dismissSelectionDraft,
    markPopoverDismissedOnPointer,
    scheduleDismissTapReset,
  ]);

  const handleEscapeKey = useCallback(() => {
    if (selectionDraftRef.current) {
      dismissSelectionDraft();
      return;
    }
    if (settingsOpenRef.current) {
      setSettingsOpen(false);
      return;
    }
    if (sidebarOpenRef.current) {
      setSidebarOpen(false);
      return;
    }
    if (getFullscreenElement()) {
      enteredNativeFsRef.current = false;
      exitImmersive();
      void exitDocumentFullscreen().catch(() => undefined);
      return;
    }
    const cur = uiRef.current;
    if (cur.immersive) {
      if (!cur.topVisible || !cur.bottomVisible) {
        showBoth();
      } else {
        exitImmersive();
      }
    } else if (cur.autoHide && (!cur.topVisible || !cur.bottomVisible)) {
      showBoth();
    }
  }, [showBoth, exitImmersive, dismissSelectionDraft]);

  const handlePrev = useCallback(() => {
    if (!book) return;
    dismissSelectionDraft();
    if (book.format === 'epub') epubRef.current?.prev();
    else if (book.format === 'pdf') pdfRef.current?.prev();
    else txtRef.current?.prev();
  }, [book, dismissSelectionDraft]);

  const handleNext = useCallback(() => {
    if (!book) return;
    dismissSelectionDraft();
    if (book.format === 'epub') epubRef.current?.next();
    else if (book.format === 'pdf') pdfRef.current?.next();
    else txtRef.current?.next();
  }, [book, dismissSelectionDraft]);

  // Keyboard navigation & immersive controls shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleEscapeKey();
        return;
      }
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
        handleNext();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        handlePrev();
      } else if (
        (e.key === 't' || e.key === 'T') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        toggleToolbars();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNext, handlePrev, toggleToolbars, handleEscapeKey]);

  const flushPendingProgress = useCallback(() => {
    window.clearTimeout(progressFlushTimerRef.current);
    progressFlushTimerRef.current = undefined;
    const pending = pendingProgressRef.current;
    if (!pending) return;
    pendingProgressRef.current = null;
    void updateProgress(pending.bookId, pending.loc);
  }, [updateProgress]);

  useEffect(() => {
    const onVisibilityOrHide = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingProgress();
      }
    };
    window.addEventListener('pagehide', flushPendingProgress);
    document.addEventListener('visibilitychange', onVisibilityOrHide);
    return () => {
      window.removeEventListener('pagehide', flushPendingProgress);
      document.removeEventListener('visibilitychange', onVisibilityOrHide);
      flushPendingProgress();
    };
  }, [bookId, flushPendingProgress]);

  const handleLocationChange = useCallback(
    (loc: BookLocation, activeHref?: string) => {
      liveLocationRef.current = loc;
      setLiveLocation(loc);
      if (activeHref) setActiveHrefOrIndex(activeHref);
      else if (loc.chapterIndex !== undefined)
        setActiveHrefOrIndex(loc.chapterIndex);
      else if (loc.page !== undefined) setActiveHrefOrIndex(loc.page);

      if (committedInitialLocBookIdRef.current !== bookId) {
        committedInitialLocBookIdRef.current = bookId;
        pendingProgressRef.current = null;
        window.clearTimeout(progressFlushTimerRef.current);
        void updateProgress(bookId, loc);
        return;
      }

      pendingProgressRef.current = { bookId, loc };
      window.clearTimeout(progressFlushTimerRef.current);
      progressFlushTimerRef.current = window.setTimeout(() => {
        flushPendingProgress();
      }, 220);
    },
    [bookId, updateProgress, flushPendingProgress]
  );

  const handleEpubCacheLocations = useCallback(
    (json: string) => {
      void cacheEpubLocations(bookId, json);
    },
    [bookId, cacheEpubLocations]
  );

  const handleEpubSelectText = useCallback(
    ({
      draft,
      cfiRange,
      locationLabel,
      percentage,
    }: {
      draft: SelectionDraft;
      cfiRange: string;
      locationLabel: string;
      percentage: number;
    }) => {
      setEditingHighlight(null);
      setSelectionDraft(draft);
      setPendingMeta({
        format: 'epub',
        cfiRange,
        locationLabel,
        percentage,
      });
    },
    []
  );

  const handlePdfSelectText = useCallback(
    ({
      draft,
      pageNumber,
      rects,
      percentage,
    }: {
      draft: SelectionDraft;
      pageNumber: number;
      rects: PdfHighlightRect[];
      percentage: number;
    }) => {
      setEditingHighlight(null);
      setSelectionDraft(draft);
      setPendingMeta({
        format: 'pdf',
        pageNumber,
        rects,
        percentage,
      });
    },
    []
  );

  const handleTxtSelectText = useCallback(
    ({
      draft,
      chapterIndex,
      startOffset,
      endOffset,
      locationLabel,
      percentage,
    }: {
      draft: SelectionDraft;
      chapterIndex: number;
      startOffset: number;
      endOffset: number;
      locationLabel: string;
      percentage: number;
    }) => {
      setEditingHighlight(null);
      setSelectionDraft(draft);
      setPendingMeta({
        format: 'txt',
        chapterIndex,
        startOffset,
        endOffset,
        locationLabel,
        percentage,
      });
    },
    []
  );

  const handleReaderClickHighlight = useCallback(
    (hl: Highlight, coords: { x: number; y: number }) => {
      setPendingMeta(null);
      setEditingHighlight(hl);
      setSelectionDraft({
        quote: hl.quote,
        x: coords.x,
        y: coords.y,
        existingHighlightId: hl.id,
        initialColor: hl.color,
        initialNote: hl.note,
      });
    },
    []
  );

  const handleReaderSurfaceClick = useCallback(() => {
    if (dismissedPopoverThisTapRef.current) return;
    setSidebarOpen(false);
  }, []);

  const handleReaderPointerEdgeMove = useCallback(
    (clientY: number, clientX?: number) => {
      const bounds = rootRef.current?.getBoundingClientRect();
      if (bounds) handlePointerEdgeMove(clientY, bounds, 'mouse', clientX);
    },
    [handlePointerEdgeMove]
  );

  const handleReaderShortcutKey = useCallback(
    (key: 't' | 'Escape') => {
      if (key === 't') toggleToolbars();
      else if (key === 'Escape') handleEscapeKey();
    },
    [toggleToolbars, handleEscapeKey]
  );

  const handleAddBookmark = useCallback(async () => {
    if (!book) return;
    const loc = liveLocationRef.current ?? book.progress;
    const bm: Bookmark = {
      id: `bm-${crypto.randomUUID()}`,
      bookId: book.id,
      title: loc.label || `Bookmark at ${loc.percentage}%`,
      location: loc,
      createdAt: Date.now(),
    };
    const result = await addBookmark(bm);
    if (result.status === 'duplicate') {
      showBookmarkToast(DUPLICATE_BOOKMARK_MESSAGE, 'duplicate');
    } else {
      showBookmarkToast('Bookmark saved', 'success');
    }
  }, [book, addBookmark, showBookmarkToast]);

  const handleSaveHighlight = async (color: HighlightColorId, note: string) => {
    if (!book) return;

    if (editingHighlight) {
      const targetEdit = editingHighlight;
      setEditingHighlight(null);
      setSelectionDraft(null);
      await updateHighlight({
        ...targetEdit,
        color,
        note,
        updatedAt: Date.now(),
      });
      return;
    }

    if (!selectionDraft || !pendingMeta) return;
    const now = Date.now();
    let newHighlight: Highlight;

    if (pendingMeta.format === 'epub') {
      newHighlight = {
        id: `hl-${crypto.randomUUID()}`,
        bookId: book.id,
        quote: selectionDraft.quote,
        note,
        color,
        createdAt: now,
        updatedAt: now,
        cfiRange: pendingMeta.cfiRange,
        locationLabel: pendingMeta.locationLabel,
        percentage: pendingMeta.percentage,
      };
    } else if (pendingMeta.format === 'pdf') {
      newHighlight = {
        id: `hl-${crypto.randomUUID()}`,
        bookId: book.id,
        quote: selectionDraft.quote,
        note,
        color,
        createdAt: now,
        updatedAt: now,
        pageNumber: pendingMeta.pageNumber,
        pdfRects: pendingMeta.rects,
        locationLabel: `Page ${pendingMeta.pageNumber}`,
        percentage: pendingMeta.percentage,
      };
    } else {
      newHighlight = {
        id: `hl-${crypto.randomUUID()}`,
        bookId: book.id,
        quote: selectionDraft.quote,
        note,
        color,
        createdAt: now,
        updatedAt: now,
        chapterIndex: pendingMeta.chapterIndex,
        startOffset: pendingMeta.startOffset,
        endOffset: pendingMeta.endOffset,
        locationLabel: pendingMeta.locationLabel,
        percentage: pendingMeta.percentage,
      };
    }

    dismissSelectionDraft();
    await addHighlight(newHighlight);
  };

  const handleDeleteHighlight = async (id: string) => {
    await removeHighlight(id);
    dismissSelectionDraft();
  };

  const handleSelectToc = (item: TocItem) => {
    if (!book) return;
    dismissSelectionDraft();
    if (book.format === 'epub' && item.href) {
      epubRef.current?.goToCfiOrTarget(item.href, { kind: 'toc' });
    } else if (book.format === 'pdf' && item.page) {
      pdfRef.current?.goToPage(item.page);
    } else if (book.format === 'txt' && item.chapterIndex !== undefined) {
      txtRef.current?.goToChapter(item.chapterIndex);
    }
    if (window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  };

  const handleSelectBookmark = (bm: Bookmark) => {
    if (!book) return;
    dismissSelectionDraft();
    const requestKey = `bm-${bm.id}-${++navCounterRef.current}`;
    const req: ReaderNavigationRequest = {
      requestKey,
      kind: 'bookmark',
      bookmarkId: bm.id,
      cfi: bm.location.cfi,
      page: bm.location.page,
      scrollRatio: bm.location.scrollRatio,
      chapterIndex: bm.location.chapterIndex,
      charOffset: bm.location.charOffset,
      paragraphIndex: bm.location.paragraphIndex,
    };

    if (book.format === 'epub') {
      const epubTarget =
        bm.location.cfi ||
        toc.find((item) => item.label === bm.location.label)?.href;
      if (epubTarget) {
        epubRef.current?.goToCfiOrTarget(epubTarget, { kind: 'bookmark' });
      }
    } else if (book.format === 'pdf') {
      pdfRef.current?.navigateToTarget({
        ...req,
        page: bm.location.page ?? 1,
      });
    } else if (book.format === 'txt') {
      txtRef.current?.navigateToTarget({
        ...req,
        chapterIndex: bm.location.chapterIndex ?? 0,
      });
    }
    if (window.innerWidth < 1024) setSidebarOpen(false);
  };

  const handleSelectHighlight = (hl: Highlight) => {
    if (!book) return;
    dismissSelectionDraft();
    const requestKey = `hl-${hl.id}-${++navCounterRef.current}`;
    const req: ReaderNavigationRequest = {
      requestKey,
      kind: 'highlight',
      highlightId: hl.id,
      cfi: hl.cfiRange,
      page: hl.pageNumber,
      chapterIndex: hl.chapterIndex,
      charOffset: hl.startOffset,
      endOffset: hl.endOffset,
      pdfRects: hl.pdfRects,
    };

    if (book.format === 'epub' && hl.cfiRange) {
      epubRef.current?.goToCfiOrTarget(hl.cfiRange, {
        kind: 'highlight',
        highlightId: hl.id,
      });
    } else if (book.format === 'pdf') {
      pdfRef.current?.navigateToTarget({
        ...req,
        page: hl.pageNumber ?? 1,
      });
    } else if (book.format === 'txt') {
      txtRef.current?.navigateToTarget({
        ...req,
        chapterIndex: hl.chapterIndex ?? 0,
      });
    }
    if (window.innerWidth < 1024) setSidebarOpen(false);
  };

  const handleSearch = async (query: string): Promise<SearchMatch[]> => {
    if (!book) return [];
    if (book.format === 'epub') return (await epubRef.current?.search(query)) ?? [];
    if (book.format === 'pdf') return (await pdfRef.current?.search(query)) ?? [];
    return (await txtRef.current?.search(query)) ?? [];
  };

  const handleSelectSearchMatch = (match: SearchMatch) => {
    if (!book) return;
    dismissSelectionDraft();
    const requestKey = `search-${match.id}-${++navCounterRef.current}`;
    if (book.format === 'epub' && match.cfi) {
      epubRef.current?.goToCfiOrTarget(match.cfi, { kind: 'search' });
    } else if (book.format === 'pdf' && match.page) {
      pdfRef.current?.navigateToTarget({
        requestKey,
        kind: 'search',
        page: match.page,
      });
    } else if (book.format === 'txt' && match.chapterIndex !== undefined) {
      txtRef.current?.navigateToTarget({
        requestKey,
        kind: 'search',
        chapterIndex: match.chapterIndex,
        charOffset: match.charOffset,
      });
    }
    if (window.innerWidth < 1024) setSidebarOpen(false);
  };

  const openSidebarTab = (tab: SidebarTab) => {
    if (sidebarOpen && sidebarTab === tab) {
      setSidebarOpen(false);
    } else {
      setSettingsOpen(false);
      setSidebarTab(tab);
      setSidebarOpen(true);
    }
  };

  const tokens = readingThemeTokens;
  const activeLocation = liveLocation ?? book?.progress;
  const isCurrentPositionBookmarked = Boolean(
    book &&
      activeLocation &&
      findDuplicateBookmark(
        bookBookmarks,
        { bookId: book.id, location: activeLocation },
        book.format
      )
  );

  if (libraryLoading) {
    return (
      <div
        style={{ backgroundColor: tokens.background, color: tokens.primaryText }}
        className="h-dvh flex items-center justify-center text-sm"
      >
        Opening reading room…
      </div>
    );
  }

  if (!book || bufferError) {
    return (
      <div
        style={{ backgroundColor: tokens.background, color: tokens.primaryText }}
        className="h-dvh flex items-center justify-center p-6 text-center"
      >
        <div className="max-w-md space-y-3">
          <h1 className="font-editorial text-2xl font-semibold">
            {bufferError ? 'Could not load book' : 'Book not found'}
          </h1>
          <p className="text-sm opacity-75">
            {bufferError ?? 'This title is not present in your local library.'}
          </p>
          <button
            type="button"
            onClick={() => navigate({ name: 'library' })}
            style={{
              backgroundColor: tokens.primaryText,
              color: tokens.background,
            }}
            className="rounded-xl px-5 py-2.5 text-sm font-medium"
          >
            Return to Library
          </button>
        </div>
      </div>
    );
  }

  const topShown = ui.topVisible;
  const bottomShown = ui.bottomVisible;
  const panelTopOffsetPx = topShown ? toolbarHeights.top + 12 : 0;
  const panelBottomOffsetPx = bottomShown ? toolbarHeights.bottom + 12 : 0;

  const handleRootPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    const bounds = rootRef.current?.getBoundingClientRect();
    if (!bounds) return;
    handlePointerEdgeMove(e.clientY, bounds, e.pointerType, e.clientX);
  };

  return (
    <div
      ref={rootRef}
      data-immersive={ui.immersive ? 'true' : 'false'}
      data-auto-hide={settings.reader.autoHideToolbar ? 'true' : 'false'}
      data-native-fullscreen={isNativeFullscreen ? 'true' : 'false'}
      data-browser-fullscreen={isBrowserFullscreen ? 'true' : 'false'}
      onPointerMove={handleRootPointerMove}
      style={{
        backgroundColor: tokens.background,
        color: tokens.primaryText,
      }}
      className="reader-shell w-full select-none relative"
    >
      {/* Screen-reader / keyboard reveal skip button when controls are hidden */}
      {(ui.immersive || settings.reader.autoHideToolbar) &&
        (!ui.topVisible || !ui.bottomVisible) && (
        <button
          type="button"
          onClick={showBoth}
          aria-label="Reveal reading toolbars (T)"
          style={{
            backgroundColor: tokens.toolbarBg,
            color: tokens.primaryText,
            borderColor: tokens.borderColor,
          }}
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-1/2 focus:-translate-x-1/2 focus:z-50 rounded-full border px-4 py-1.5 text-xs font-medium shadow-lg"
        >
          Reveal Reading Controls (T)
        </button>
      )}
      {/* Top Reader Toolbar */}
      <header
        ref={headerRef}
        data-reader-toolbar="top"
        data-visible={topShown ? 'true' : 'false'}
        aria-hidden={!topShown}
        inert={!topShown}
        onMouseEnter={() => setToolbarHovered('top', true)}
        onMouseLeave={() => setToolbarHovered('top', false)}
        onPointerDown={() => resetIdleTimer()}
        onFocusCapture={() => resetIdleTimer()}
        style={{
          backgroundColor: tokens.toolbarBg,
          borderColor: tokens.borderColor,
        }}
        className={`reader-header pt-safe px-safe border-b transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none absolute top-0 inset-x-0 z-30 ${
          topShown
            ? 'translate-y-0 opacity-100 pointer-events-auto'
            : '-translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div className="h-12 min-[420px]:h-14 [@media(max-height:450px)]:h-11 px-2 sm:px-5 flex items-center justify-between gap-1 sm:gap-2 min-w-0">
          <div className="flex items-center gap-0.5 sm:gap-2 min-w-0 flex-1">
            <button
              type="button"
              onClick={() => navigate({ name: 'book', bookId: book.id })}
              aria-label="Back to book details"
              className="inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 sm:w-auto sm:px-2.5 items-center justify-center gap-1.5 rounded-xl hover:bg-black/10 transition-colors shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
              <span className="hidden md:inline text-xs font-medium">
                Library
              </span>
            </button>

            <button
              type="button"
              data-reader-panel-trigger
              onClick={() => openSidebarTab('toc')}
              aria-label="Table of contents"
              aria-expanded={sidebarOpen && sidebarTab === 'toc'}
              style={{
                backgroundColor:
                  sidebarOpen && sidebarTab === 'toc'
                    ? tokens.surfaceElevated
                    : 'transparent',
              }}
              className="inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 items-center justify-center rounded-xl hover:bg-black/10 transition-colors shrink-0"
            >
              <ListTree className="h-4 w-4" />
            </button>

            <div className="min-w-0 flex-1 pl-0.5 sm:pl-1">
              <p className="font-editorial text-sm font-semibold truncate">
                {book.title}
              </p>
              <p
                style={{ color: tokens.secondaryText }}
                className="text-[11px] truncate hidden sm:block"
              >
                {book.author}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
            <button
              type="button"
              data-reader-panel-trigger
              onClick={() => openSidebarTab('search')}
              aria-label="Search inside book"
              aria-expanded={sidebarOpen && sidebarTab === 'search'}
              style={{
                backgroundColor:
                  sidebarOpen && sidebarTab === 'search'
                    ? tokens.surfaceElevated
                    : 'transparent',
              }}
              className="hidden min-[430px]:inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 items-center justify-center rounded-xl hover:bg-black/10 transition-colors"
            >
              <Search className="h-4 w-4" />
            </button>

            <button
              type="button"
              data-reader-panel-trigger
              onClick={() => openSidebarTab('annotations')}
              aria-label="Notes and highlights"
              aria-expanded={sidebarOpen && sidebarTab === 'annotations'}
              style={{
                backgroundColor:
                  sidebarOpen && sidebarTab === 'annotations'
                    ? tokens.surfaceElevated
                    : 'transparent',
              }}
              className="hidden min-[350px]:inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 items-center justify-center rounded-xl hover:bg-black/10 transition-colors"
            >
              <Highlighter className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => void handleAddBookmark()}
              aria-label="Bookmark current location"
              aria-pressed={isCurrentPositionBookmarked}
              style={{
                color: isCurrentPositionBookmarked
                  ? tokens.accentColor
                  : undefined,
              }}
              className="inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 items-center justify-center rounded-xl hover:bg-black/10 transition-colors"
            >
              <BookmarkIcon
                className={`h-4 w-4 ${
                  isCurrentPositionBookmarked ? 'fill-current' : ''
                }`}
              />
            </button>

            <button
              type="button"
              onClick={() =>
                setSettingsOpen((o) => {
                  const next = !o;
                  if (next) setSidebarOpen(false);
                  return next;
                })
              }
              aria-label="Reading theme and typography settings"
              style={{
                backgroundColor: settingsOpen
                  ? tokens.surfaceElevated
                  : 'transparent',
              }}
              className="inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 sm:w-auto sm:px-2.5 items-center justify-center gap-1 rounded-xl hover:bg-black/10 transition-colors"
            >
              <Type className="h-4 w-4" />
              <span className="hidden sm:inline text-xs font-medium">Aa</span>
            </button>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={
                ui.immersive || isNativeFullscreen
                  ? 'Exit immersive fullscreen'
                  : 'Fullscreen mode'
              }
              title={
                ui.immersive || isNativeFullscreen
                  ? 'Exit immersive mode (T toggles toolbars)'
                  : 'Immersive fullscreen mode (T toggles toolbars)'
              }
              className="inline-flex h-9 w-9 min-[420px]:h-10 min-[420px]:w-10 items-center justify-center rounded-xl hover:bg-black/10 transition-colors"
            >
              {ui.immersive || isNativeFullscreen ? (
                <Minimize2 className="h-4 w-4" />
              ) : (
                <Maximize2 className="h-4 w-4" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Reader Workspace */}
      <div className="reader-workspace">
        {/* Reading Column Stage */}
        <div
          data-reader-stage
          className="reader-main-content row-start-1 col-start-1 h-full relative flex items-center px-safe pt-safe pb-safe"
        >
          {/* Desktop Side Page Turn Buttons */}
          <button
            type="button"
            data-reader-control
            onClick={handlePrev}
            aria-label="Previous page"
            style={{ color: tokens.secondaryText }}
            className={`hidden md:flex absolute left-2 z-10 h-12 w-10 items-center justify-center rounded-xl hover:opacity-100 hover:bg-black/10 focus-visible:opacity-100 transition-all motion-reduce:transition-none ${
              topShown || bottomShown ? 'opacity-35' : 'opacity-0'
            }`}
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="flex-1 h-full min-w-0 md:px-10">
            {!buffer ? (
              <div className="h-full flex items-center justify-center text-xs uppercase tracking-widest opacity-60">
                Loading book…
              </div>
            ) : book.format === 'epub' ? (
              <EpubReaderView
                key={book.id}
                ref={epubRef}
                bookRecord={book}
                buffer={buffer}
                readerSettings={settings.reader}
                tokens={tokens}
                highlights={bookHighlights}
                initialJump={initialJump}
                onTocLoaded={setToc}
                onLocationChange={handleLocationChange}
                onCacheLocations={handleEpubCacheLocations}
                onSelectText={handleEpubSelectText}
                onClickHighlight={handleReaderClickHighlight}
                onTapToggleChrome={onReaderSurfaceTap}
                onSurfaceClick={handleReaderSurfaceClick}
                onBeforeKeyTurn={dismissSelectionDraft}
                onContentPointerDown={handleContentPointerDown}
                onContentPointerEnd={scheduleDismissTapReset}
                onPointerEdgeMove={handleReaderPointerEdgeMove}
                onSelectionActivityChange={setIframeSelectionActive}
                onScrollActivity={handleScrollActivity}
                onShortcutKey={handleReaderShortcutKey}
              />
            ) : book.format === 'pdf' ? (
              <PdfReaderView
                key={book.id}
                ref={pdfRef}
                bookRecord={book}
                buffer={buffer}
                readerSettings={settings.reader}
                tokens={tokens}
                highlights={bookHighlights}
                initialJump={initialJump}
                onTocLoaded={setToc}
                onLocationChange={handleLocationChange}
                onSelectText={handlePdfSelectText}
                onClickHighlight={handleReaderClickHighlight}
                onTapToggleChrome={onReaderSurfaceTap}
                onScrollActivity={handleScrollActivity}
              />
            ) : (
              <TxtReaderView
                key={book.id}
                ref={txtRef}
                bookRecord={book}
                buffer={buffer}
                readerSettings={settings.reader}
                tokens={tokens}
                highlights={bookHighlights}
                initialJump={initialJump}
                onTocLoaded={setToc}
                onLocationChange={handleLocationChange}
                onSelectText={handleTxtSelectText}
                onClickHighlight={handleReaderClickHighlight}
                onTapToggleChrome={onReaderSurfaceTap}
                onScrollActivity={handleScrollActivity}
              />
            )}
          </div>

          <button
            type="button"
            data-reader-control
            onClick={handleNext}
            aria-label="Next page"
            style={{ color: tokens.secondaryText }}
            className={`hidden md:flex absolute right-2 z-10 h-12 w-10 items-center justify-center rounded-xl hover:opacity-100 hover:bg-black/10 focus-visible:opacity-100 transition-all motion-reduce:transition-none ${
              topShown || bottomShown ? 'opacity-35' : 'opacity-0'
            }`}
          >
            <ChevronRight className="h-6 w-6" />
          </button>
        </div>

        {/* Floating Reader Panel Overlay */}
        <ReaderSidebar
          open={sidebarOpen}
          activeTab={sidebarTab}
          onTabChange={setSidebarTab}
          onClose={() => setSidebarOpen(false)}
          tokens={tokens}
          toc={toc}
          activeTocHrefOrIndex={activeHrefOrIndex}
          onSelectToc={handleSelectToc}
          bookmarks={bookBookmarks}
          onAddBookmark={() => void handleAddBookmark()}
          onSelectBookmark={handleSelectBookmark}
          onDeleteBookmark={(id) => void removeBookmark(id)}
          highlights={bookHighlights}
          onSelectHighlight={handleSelectHighlight}
          onDeleteHighlight={(id) => void removeHighlight(id)}
          bookNotes={book.personalNotes}
          notesDraft={notesDraftByBook[book.id] ?? book.personalNotes}
          onNotesDraftChange={(nextDraft) =>
            setNotesDraftByBook((prev) => ({ ...prev, [book.id]: nextDraft }))
          }
          onSaveBookNotes={(notes) => {
            setNotesDraftByBook((prev) => {
              const copy = { ...prev };
              delete copy[book.id];
              return copy;
            });
            void updateBookNotes(book.id, notes);
          }}
          onSearch={handleSearch}
          onSelectSearchMatch={handleSelectSearchMatch}
          topOffsetPx={panelTopOffsetPx}
          bottomOffsetPx={panelBottomOffsetPx}
        />
      </div>

      {/* Bottom Reading Progress Bar & Mobile Page Turn Controls */}
      <footer
        ref={footerRef}
        data-reader-toolbar="bottom"
        data-visible={bottomShown ? 'true' : 'false'}
        aria-hidden={!bottomShown}
        inert={!bottomShown}
        onMouseEnter={() => setToolbarHovered('bottom', true)}
        onMouseLeave={() => setToolbarHovered('bottom', false)}
        onPointerDown={() => resetIdleTimer()}
        onFocusCapture={() => resetIdleTimer()}
        style={{
          backgroundColor: tokens.toolbarBg,
          borderColor: tokens.borderColor,
          color: tokens.secondaryText,
        }}
        className={`reader-footer pb-safe px-safe border-t transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none absolute bottom-0 inset-x-0 z-30 ${
          bottomShown
            ? 'translate-y-0 opacity-100 pointer-events-auto'
            : 'translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div
          className="h-0.5 w-full bg-black/10"
          role="progressbar"
          aria-valuenow={activeLocation?.percentage ?? 0}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full transition-all duration-200"
            style={{
              width: `${activeLocation?.percentage ?? 0}%`,
              backgroundColor: tokens.accentColor,
            }}
          />
        </div>

        <div className="px-2 sm:px-5 h-11 [@media(max-height:450px)]:h-10 flex items-center justify-between gap-2 sm:gap-3 text-xs min-w-0">
          <button
            type="button"
            onClick={handlePrev}
            aria-label="Previous page"
            className="inline-flex items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 font-medium hover:bg-black/10 min-h-[44px] min-w-[44px] [@media(max-height:450px)]:min-h-[38px] shrink-0"
            style={{ color: tokens.primaryText }}
          >
            <ChevronLeft className="h-4 w-4" />
            <span className="hidden sm:inline">Prev</span>
          </button>

          <div
            className="min-w-0 flex-1 flex items-center justify-center gap-1.5 overflow-hidden"
            aria-live={
              settings.accessibility.announcePageChanges ? 'polite' : 'off'
            }
          >
            <span className="truncate min-w-0">
              {activeLocation?.label || 'Opening'}
            </span>
            <span className="opacity-50 shrink-0">·</span>
            <span className="tabular-nums font-medium shrink-0">
              {activeLocation?.percentage ?? 0}%
            </span>
          </div>

          <button
            type="button"
            onClick={handleNext}
            aria-label="Next page"
            className="inline-flex items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 font-medium hover:bg-black/10 min-h-[44px] min-w-[44px] [@media(max-height:450px)]:min-h-[38px] shrink-0"
            style={{ color: tokens.primaryText }}
          >
            <span className="hidden sm:inline">Next</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </footer>

      {/* Floating Bookmark Status Toast */}
      {bookmarkToast && (
        <div
          key={bookmarkToast.id}
          role="status"
          aria-live="polite"
          data-bookmark-toast="true"
          data-toast-tone={bookmarkToast.tone}
          style={{
            top: topShown
              ? `${toolbarHeights.top + 12}px`
              : 'max(16px, env(safe-area-inset-top, 0px))',
            backgroundColor: tokens.toolbarBg,
            color: tokens.primaryText,
            borderColor:
              bookmarkToast.tone === 'duplicate'
                ? tokens.accentColor
                : tokens.borderColor,
          }}
          className="fixed left-1/2 -translate-x-1/2 z-50 pointer-events-none max-w-[calc(100vw-24px)] inline-flex items-center gap-2 rounded-full border px-4 py-2 text-xs font-medium shadow-xl transition-[opacity,transform] duration-200 motion-reduce:transition-none"
        >
          {bookmarkToast.tone === 'duplicate' ? (
            <Info
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: tokens.accentColor }}
            />
          ) : (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: tokens.accentColor }}
            />
          )}
          <span className="truncate">{bookmarkToast.message}</span>
        </div>
      )}

      {/* Floating Highlight & Margin Note Popover */}
      <HighlightPopover
        ref={highlightPopoverRef}
        draft={selectionDraft}
        tokens={tokens}
        onSave={(color, note) => void handleSaveHighlight(color, note)}
        onDelete={(id) => void handleDeleteHighlight(id)}
        onClose={dismissSelectionDraft}
      />

      {/* Reader Theme & Typography Settings Sheet */}
      <ReaderSettingsPanel
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        format={book.format}
        tokens={tokens}
      />
    </div>
  );
};
