import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  Check,
  Download,
  Edit3,
  FileText,
  Highlighter,
  Layers,
  Search,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import type { Highlight, HighlightColorId } from '../types';
import { useLibrary } from '../context/LibraryContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { BookCover } from '../components/layout/BookCover';
import { getBookFileBuffer } from '../storage/db';
import { READING_THEMES } from '../themes/readingThemes';
import {
  classifySelectionKind,
  isStyleCompatibleWithSelection,
  nearestLegacyColorId,
  resolveCustomColorVisuals,
  resolveHighlightVisuals,
} from '../books/highlightStyles';
import {
  computeBookAnnotationSummaries,
  selectDefaultNotesBookId,
  sortHighlightsList,
  type NotesSortOrder,
  type NotesViewTab,
} from '../books/notesOrganization';
import { formatShortDate } from '../utils/format';

const HIGHLIGHT_COLORS: HighlightColorId[] = [
  'amber',
  'terracotta',
  'sage',
  'periwinkle',
  'rose',
];

export const NotesPage: React.FC = () => {
  const { books, highlights, isLoading, updateHighlight, removeHighlight } =
    useLibrary();
  const { settings, resolvedSiteTheme } = useTheme();
  const siteTokens =
    READING_THEMES[resolvedSiteTheme === 'dark' ? 'dark' : 'paper'];
  const siteHighlightColors = siteTokens.highlightColors;
  const { navigate } = useRouter();

  const [query, setQuery] = useState('');
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const [viewTab, setViewTab] = useState<NotesViewTab>('all');
  const [sortOrder, setSortOrder] = useState<NotesSortOrder>('newest');
  const [selectedFilterKey, setSelectedFilterKey] = useState<string>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [colorDraft, setColorDraft] = useState<HighlightColorId>('terracotta');
  const [styleDraft, setStyleDraft] = useState<{
    styleId?: string;
    purposeLabel?: string;
    customColor?: string;
    keepSnapshot: boolean;
  }>({ keepSnapshot: true });
  const [navNotice, setNavNotice] = useState<string | null>(null);

  const userPickedBookRef = useRef(false);

  const bookMap = useMemo(
    () => new Map(books.map((b) => [b.id, b])),
    [books]
  );

  const summaries = useMemo(
    () => computeBookAnnotationSummaries(books, highlights),
    [books, highlights]
  );

  const summaryMap = useMemo(
    () => new Map(summaries.map((s) => [s.book.id, s])),
    [summaries]
  );

  const orderedSummaries = useMemo(
    () =>
      [...summaries].sort((a, b) => {
        if ((b.totalCount > 0) !== (a.totalCount > 0)) {
          return b.totalCount > 0 ? 1 : -1;
        }
        return (
          (b.book.lastOpenedAt ?? b.book.addedAt) -
          (a.book.lastOpenedAt ?? a.book.addedAt)
        );
      }),
    [summaries]
  );

  const hasAnyLibraryAnnotations = useMemo(
    () => summaries.some((s) => s.totalCount > 0),
    [summaries]
  );

  useEffect(() => {
    if (isLoading) return;
    if (selectedBookId === 'all') return;
    if (
      userPickedBookRef.current &&
      selectedBookId &&
      bookMap.has(selectedBookId)
    ) {
      return;
    }
    const nextDefault = selectDefaultNotesBookId(books, highlights);
    setSelectedBookId(nextDefault);
  }, [isLoading, books, highlights, selectedBookId, bookMap]);

  const handleSelectBook = (bookId: string) => {
    userPickedBookRef.current = true;
    setSelectedBookId(bookId);
    setEditingId(null);
    setNavNotice(null);
  };

  const activeBook =
    selectedBookId && selectedBookId !== 'all'
      ? bookMap.get(selectedBookId) ?? null
      : null;
  const activeSummary = activeBook ? summaryMap.get(activeBook.id) ?? null : null;
  const isAllBooksMode = selectedBookId === 'all';

  const scopedHighlights = useMemo(() => {
    if (!selectedBookId) return [];
    const base =
      selectedBookId === 'all'
        ? highlights
        : highlights.filter((hl) => hl.bookId === selectedBookId);
    return sortHighlightsList(base, sortOrder);
  }, [highlights, selectedBookId, sortOrder]);

  const scopedPersonalNoteBooks = useMemo(() => {
    if (!selectedBookId) return [];
    if (selectedBookId === 'all') {
      return books.filter((b) => b.personalNotes && b.personalNotes.trim().length > 0);
    }
    const target = bookMap.get(selectedBookId);
    if (!target || !target.personalNotes.trim()) return [];
    return [target];
  }, [books, bookMap, selectedBookId]);

  // Scoped tab counts before search/color sub-filtering so users see clear tab totals
  const scopedTabCounts = useMemo(() => {
    const hCount = scopedHighlights.length;
    const marginCount = scopedHighlights.filter(
      (h) => h.note.trim().length > 0
    ).length;
    const reflectionCount = scopedPersonalNoteBooks.length;
    return {
      all: hCount + reflectionCount,
      notes: marginCount + reflectionCount,
      highlights: hCount,
    };
  }, [scopedHighlights, scopedPersonalNoteBooks]);

  const styleFilterOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; swatch: string }>();
    for (const hl of scopedHighlights) {
      const vis = resolveHighlightVisuals(hl, siteTokens);
      const key = hl.purposeLabel?.trim() || hl.color;
      if (!map.has(key)) {
        map.set(key, { key, label: vis.label, swatch: vis.swatch });
      }
    }
    return Array.from(map.values());
  }, [scopedHighlights, siteTokens]);

  const filteredHighlights = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedHighlights.filter((hl) => {
      if (viewTab === 'notes' && hl.note.trim().length === 0) return false;
      const filterKey = hl.purposeLabel?.trim() || hl.color;
      if (selectedFilterKey !== 'all' && filterKey !== selectedFilterKey) {
        return false;
      }
      if (q) {
        const b = bookMap.get(hl.bookId);
        const vis = resolveHighlightVisuals(hl, siteTokens);
        const haystack = isAllBooksMode
          ? `${hl.quote} ${hl.note} ${vis.label} ${hl.locationLabel} ${b?.title ?? ''} ${
              b?.author ?? ''
            }`.toLowerCase()
          : `${hl.quote} ${hl.note} ${vis.label} ${hl.locationLabel}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    scopedHighlights,
    viewTab,
    selectedFilterKey,
    query,
    bookMap,
    isAllBooksMode,
    siteTokens,
  ]);

  const filteredBookNotes = useMemo(() => {
    if (viewTab === 'highlights') return [];
    if (selectedFilterKey !== 'all') return [];
    const q = query.trim().toLowerCase();
    return scopedPersonalNoteBooks.filter((b) => {
      if (!q) return true;
      const haystack = isAllBooksMode
        ? `${b.title} ${b.author} ${b.personalNotes}`.toLowerCase()
        : b.personalNotes.toLowerCase();
      return haystack.includes(q);
    });
  }, [
    scopedPersonalNoteBooks,
    viewTab,
    selectedFilterKey,
    query,
    isAllBooksMode,
  ]);

  const startEdit = (hl: Highlight) => {
    setEditingId(hl.id);
    setNoteDraft(hl.note);
    setColorDraft(hl.color);
    setStyleDraft({
      styleId: hl.styleId,
      purposeLabel: hl.purposeLabel,
      customColor: hl.customColor,
      keepSnapshot: true,
    });
  };

  const saveEdit = async (hl: Highlight) => {
    await updateHighlight({
      ...hl,
      note: noteDraft.trim(),
      color: colorDraft,
      styleId: styleDraft.styleId,
      purposeLabel: styleDraft.purposeLabel,
      customColor: styleDraft.customColor,
      updatedAt: Date.now(),
    });
    setEditingId(null);
  };

  const jumpToHighlight = async (hl: Highlight) => {
    setNavNotice(null);
    const book = bookMap.get(hl.bookId);
    if (!book) {
      setNavNotice(
        'This book is no longer in your local library, so the passage cannot be opened.'
      );
      return;
    }
    if (book.format !== 'epub' && book.format !== 'txt') {
      setNavNotice(
        `"${book.title}" is an unsupported legacy format and cannot be opened in the reader, though your saved notes remain accessible here.`
      );
      return;
    }
    try {
      const buffer = await getBookFileBuffer(book.id);
      if (!buffer) {
        setNavNotice(
          `The original file for "${book.title}" is unavailable on this device. Re-import the ${book.format.toUpperCase()} file to jump directly to this passage.`
        );
        return;
      }
    } catch {
      setNavNotice(
        `Unable to verify the local file for "${book.title}". Try again or re-open it from your Library.`
      );
      return;
    }

    navigate({
      name: 'reader',
      bookId: hl.bookId,
      jump: {
        cfi: hl.cfiRange,
        chapter: hl.chapterIndex,
        offset: hl.startOffset,
        highlightId: hl.id,
      },
    });
  };

  const openBookSafely = async (bookId: string) => {
    setNavNotice(null);
    const book = bookMap.get(bookId);
    if (!book) {
      setNavNotice('This book could not be found in your local library.');
      return;
    }
    if (book.format !== 'epub' && book.format !== 'txt') {
      setNavNotice(
        `"${book.title}" uses a legacy format that is no longer supported in the reader.`
      );
      return;
    }
    const buffer = await getBookFileBuffer(book.id).catch(() => undefined);
    if (!buffer) {
      setNavNotice(
        `The local file for "${book.title}" is unavailable on this device.`
      );
      return;
    }
    navigate({ name: 'reader', bookId: book.id });
  };

  const exportMarkdown = () => {
    const targetBooks = activeBook ? [activeBook] : books;
    const lines: string[] = [
      activeBook
        ? `# ImTheReader — ${activeBook.title}`
        : '# ImTheReader — Notes & Highlights',
      `Exported on ${new Date().toLocaleDateString()}`,
      '',
    ];

    targetBooks.forEach((book) => {
      const bHighlights = sortHighlightsList(
        highlights.filter((h) => h.bookId === book.id),
        sortOrder
      );
      if (bHighlights.length === 0 && !book.personalNotes.trim()) return;
      lines.push(`## ${book.title} — ${book.author}`);
      lines.push('');
      if (book.personalNotes.trim()) {
        lines.push('### Book Reflection');
        lines.push(book.personalNotes.trim());
        lines.push('');
      }
      if (bHighlights.length > 0) {
        lines.push('### Highlights');
        bHighlights.forEach((h) => {
          const pct = h.percentage ? ` (${h.percentage}%)` : '';
          const vis = resolveHighlightVisuals(h, siteTokens);
          lines.push(`> "${h.quote}"`);
          lines.push(`— *${h.locationLabel}${pct}* · ${vis.label}`);
          if (h.note) lines.push(`Note: ${h.note}`);
          lines.push('');
        });
      }
    });

    const blob = new Blob([lines.join('\n')], {
      type: 'text/markdown;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug = activeBook
      ? activeBook.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 40) || 'book'
      : 'all-books';
    a.download = `imthereader-notes-${slug}-${new Date()
      .toISOString()
      .slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (isLoading) {
    return (
      <div className="page-container space-y-6 animate-pulse">
        <div className="h-10 w-60 rounded-xl bg-[var(--site-elevated)]" />
        <div className="h-28 rounded-2xl bg-[var(--site-elevated)]" />
      </div>
    );
  }

  return (
    <div className="page-container space-y-6 sm:space-y-8">
      <header className="border-b border-[var(--site-border)] pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="font-editorial text-2xl sm:text-3xl font-semibold tracking-tight">
            Notes & Highlights
          </h1>
          <p className="mt-1 text-sm text-[var(--site-charcoal)]">
            Browse your saved passages and reading reflections book by book.
            Click any passage to jump straight back to its exact spot.
          </p>
        </div>

        {hasAnyLibraryAnnotations && selectedBookId && (
          <button
            type="button"
            onClick={exportMarkdown}
            className="w-full sm:w-auto justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-sm font-medium hover:bg-[var(--site-hover)] shrink-0"
          >
            <Download className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
            <span>Export Markdown</span>
          </button>
        )}
      </header>

      {/* Inline availability notice (e.g. missing binary or deleted book) */}
      {navNotice && (
        <div
          role="alert"
          data-testid="notes-unavailable-notice"
          className="rounded-2xl border border-[var(--site-orange)]/40 bg-[var(--site-surface)] px-4 py-3 text-sm flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertCircle className="h-4 w-4 text-[var(--site-orange)] shrink-0 mt-0.5" />
            <p className="text-[var(--site-ink)] leading-relaxed break-words [overflow-wrap:anywhere]">
              {navNotice}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setNavNotice(null)}
            aria-label="Dismiss notice"
            className="p-1.5 rounded-lg text-[var(--site-muted)] hover:text-[var(--site-ink)] shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Book-Specific Selector */}
      {books.length > 0 && hasAnyLibraryAnnotations && (
        <section
          aria-label="Book selector"
          data-testid="notes-book-selector"
          className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-5 shadow-[var(--site-shadow)] space-y-4"
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 min-w-0">
            {activeBook && activeSummary ? (
              <div className="flex items-center gap-3.5 sm:gap-4 min-w-0 flex-1">
                <BookCover
                  title={activeBook.title}
                  author={activeBook.author}
                  coverDataUrl={activeBook.coverDataUrl}
                  format={activeBook.format}
                  size="xs"
                  className="!w-12 sm:!w-14 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--site-terracotta-strong)]">
                    Focused Book
                  </p>
                  <h2
                    data-testid="selected-book-title"
                    className="font-editorial text-lg sm:text-xl font-semibold leading-snug break-words [overflow-wrap:anywhere]"
                  >
                    {activeBook.title}
                  </h2>
                  <p className="text-xs sm:text-sm text-[var(--site-charcoal)] truncate">
                    {activeBook.author}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--site-elevated)] px-2.5 py-0.5 font-medium text-[var(--site-ink)]">
                      <Highlighter className="h-3 w-3 text-[var(--site-terracotta-strong)]" />
                      {activeSummary.highlightsCount}{' '}
                      {activeSummary.highlightsCount === 1
                        ? 'Highlight'
                        : 'Highlights'}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--site-elevated)] px-2.5 py-0.5 font-medium text-[var(--site-ink)]">
                      <StickyNote className="h-3 w-3 text-[var(--site-terracotta-strong)]" />
                      {activeSummary.notesCount}{' '}
                      {activeSummary.notesCount === 1 ? 'Note' : 'Notes'}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--site-elevated)] text-[var(--site-terracotta-strong)] shrink-0">
                  <Layers className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--site-terracotta-strong)]">
                    Combined View
                  </p>
                  <h2
                    data-testid="selected-book-title"
                    className="font-editorial text-lg sm:text-xl font-semibold"
                  >
                    All Books ({books.length})
                  </h2>
                  <p className="text-xs sm:text-sm text-[var(--site-charcoal)]">
                    {scopedTabCounts.highlights} highlights and{' '}
                    {scopedTabCounts.notes} notes across your library
                  </p>
                </div>
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
              <label className="sr-only" htmlFor="notes-book-select">
                Select book
              </label>
              <select
                id="notes-book-select"
                aria-label="Filter by book"
                value={selectedBookId ?? ''}
                onChange={(e) => handleSelectBook(e.target.value)}
                className="min-w-0 min-h-[44px] w-full sm:w-[240px] truncate rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3.5 py-2 text-base sm:text-sm font-medium"
              >
                {orderedSummaries.map((s) => (
                  <option
                    key={s.book.id}
                    value={s.book.id}
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    {s.book.title} ({s.highlightsCount}{' '}
                    {s.highlightsCount === 1 ? 'highlight' : 'highlights'} ·{' '}
                    {s.notesCount} {s.notesCount === 1 ? 'note' : 'notes'})
                  </option>
                ))}
                <option
                  value="all"
                  className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                >
                  All Books ({highlights.length} highlights)
                </option>
              </select>

              {activeBook && (
                <button
                  type="button"
                  onClick={() => void openBookSafely(activeBook.id)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3.5 py-2 min-h-[44px] text-xs font-medium hover:bg-[var(--site-hover)] shrink-0"
                >
                  <BookOpen className="h-3.5 w-3.5 text-[var(--site-terracotta-strong)]" />
                  <span>Open Book</span>
                </button>
              )}
            </div>
          </div>

          {/* Quick switcher pills when multiple books exist */}
          {orderedSummaries.length > 1 && (
            <div
              className="flex flex-wrap items-center gap-2 pt-3 border-t border-[var(--site-border)] min-w-0"
              role="group"
              aria-label="Switch book"
            >
              {orderedSummaries.slice(0, 8).map((s) => {
                const selected = selectedBookId === s.book.id;
                return (
                  <button
                    key={s.book.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => handleSelectBook(s.book.id)}
                    className={`inline-flex items-center gap-2 rounded-xl border px-3 py-2 min-h-[44px] max-w-full sm:max-w-[240px] min-w-0 text-left text-xs transition-colors ${
                      selected
                        ? 'bg-[var(--site-ink)] text-[var(--site-surface)] border-[var(--site-ink)]'
                        : 'bg-[var(--site-bg)] text-[var(--site-ink)] border-[var(--site-border-strong)] hover:bg-[var(--site-hover)]'
                    }`}
                  >
                    <span className="truncate font-medium min-w-0">{s.book.title}</span>
                    <span
                      className={`tabular-nums rounded-full px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${
                        selected
                          ? 'bg-[var(--site-surface)]/20 text-[var(--site-surface)]'
                          : 'bg-[var(--site-elevated)] text-[var(--site-charcoal)]'
                      }`}
                    >
                      {s.totalCount}
                    </span>
                  </button>
                );
              })}

              <button
                type="button"
                aria-pressed={isAllBooksMode}
                onClick={() => handleSelectBook('all')}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 min-h-[44px] max-w-full text-xs font-medium transition-colors ${
                  isAllBooksMode
                    ? 'bg-[var(--site-ink)] text-[var(--site-surface)] border-[var(--site-ink)]'
                    : 'bg-[var(--site-bg)] text-[var(--site-charcoal)] border-[var(--site-border)] hover:bg-[var(--site-hover)]'
                }`}
              >
                <Layers className="h-3.5 w-3.5 shrink-0" />
                <span>All Books</span>
              </button>
            </div>
          )}
        </section>
      )}

      {/* Library-wide Empty State (no annotations in any book) */}
      {!hasAnyLibraryAnnotations || !selectedBookId ? (
        <div
          data-testid="notes-empty-library"
          className="rounded-2xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-surface)] p-10 sm:p-12 text-center"
        >
          <Highlighter className="mx-auto h-8 w-8 text-[var(--site-terracotta-strong)]" />
          <h2 className="mt-3 font-editorial text-xl font-semibold">
            No saved notes or highlights yet
          </h2>
          <p className="mt-1.5 text-sm text-[var(--site-charcoal)] max-w-md mx-auto">
            Open any book in your library and select a passage to highlight it,
            attach margin thoughts, or write book reflections.
          </p>
          <button
            type="button"
            onClick={() => navigate({ name: 'library' })}
            className="mt-5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 min-h-[44px] text-sm font-medium"
          >
            Go to Library
          </button>
        </div>
      ) : (
        <>
          {/* Section Tabs (All / Notes / Highlights) & Scoped Filters */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] p-1 max-w-full"
                role="group"
                aria-label="Annotation categories"
              >
                {(
                  [
                    ['all', 'All', scopedTabCounts.all],
                    ['notes', 'Notes', scopedTabCounts.notes],
                    ['highlights', 'Highlights', scopedTabCounts.highlights],
                  ] as const
                ).map(([tabId, label, count]) => {
                  const active = viewTab === tabId;
                  return (
                    <button
                      key={tabId}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setViewTab(tabId)}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 min-h-[40px] sm:min-h-[36px] text-xs font-medium transition-colors shrink-0 ${
                        active
                          ? 'bg-[var(--site-elevated)] text-[var(--site-ink)] font-semibold'
                          : 'text-[var(--site-charcoal)] hover:text-[var(--site-ink)]'
                      }`}
                    >
                      <span>{label}</span>
                      <span className="tabular-nums text-[11px] opacity-80">
                        ({count})
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                <label
                  htmlFor="notes-sort-select"
                  className="text-xs font-medium text-[var(--site-charcoal)]"
                >
                  Sort
                </label>
                <select
                  id="notes-sort-select"
                  aria-label="Sort annotations"
                  value={sortOrder}
                  onChange={(e) =>
                    setSortOrder(e.target.value as NotesSortOrder)
                  }
                  className="min-h-[44px] sm:min-h-[38px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-1.5 text-sm sm:text-xs font-medium"
                >
                  <option value="newest">Newest first</option>
                  <option value="oldest">Oldest first</option>
                  <option value="location">Reading location</option>
                </select>
              </div>
            </div>

            <div className="notes-toolbar">
              <div className="relative notes-search">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--site-muted)]" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={
                    activeBook
                      ? `Search quotes & notes in ${activeBook.title}...`
                      : 'Search saved quotes, notes, or book titles...'
                  }
                  aria-label="Search saved notes and highlights"
                  className="w-full min-w-0 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] pl-10 pr-9 py-2.5 text-base sm:text-sm"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-[var(--site-muted)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              {viewTab !== 'notes' && styleFilterOptions.length > 0 && (
                <div
                  className="flex flex-wrap items-center justify-start gap-1.5 sm:gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-2.5 py-1.5 min-w-0 max-w-full"
                  role="group"
                  aria-label="Filter by highlight style"
                >
                  <button
                    type="button"
                    aria-pressed={selectedFilterKey === 'all'}
                    onClick={() => setSelectedFilterKey('all')}
                    className={`rounded-lg px-2.5 py-1.5 min-h-[36px] text-xs font-medium ${
                      selectedFilterKey === 'all'
                        ? 'bg-[var(--site-elevated)] text-[var(--site-ink)]'
                        : 'text-[var(--site-muted)]'
                    }`}
                  >
                    All styles
                  </button>
                  {styleFilterOptions.map((opt) => {
                    const active = selectedFilterKey === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        aria-label={`Filter ${opt.label}`}
                        aria-pressed={active}
                        onClick={() =>
                          setSelectedFilterKey(active ? 'all' : opt.key)
                        }
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 min-h-[36px] text-xs font-medium max-w-full ${
                          active
                            ? 'border-[var(--site-ink)] bg-[var(--site-elevated)] text-[var(--site-ink)]'
                            : 'border-[var(--site-border)] text-[var(--site-charcoal)] hover:bg-[var(--site-hover)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: opt.swatch }}
                          className="h-3 w-3 rounded-full shrink-0 border border-black/15"
                        />
                        <span className="truncate">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Filtered Content or Contextual Empty State */}
          {filteredHighlights.length === 0 && filteredBookNotes.length === 0 ? (
            <div
              data-testid="notes-empty-book"
              className="rounded-2xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-surface)] p-10 text-center"
            >
              <Highlighter className="mx-auto h-8 w-8 text-[var(--site-terracotta-strong)]" />
              <h3 className="mt-3 font-editorial text-lg font-semibold">
                {scopedTabCounts[viewTab] === 0
                  ? activeBook
                    ? viewTab === 'notes'
                      ? `No written notes in "${activeBook.title}" yet`
                      : viewTab === 'highlights'
                      ? `No highlights in "${activeBook.title}" yet`
                      : `No annotations in "${activeBook.title}" yet`
                    : 'No annotations match this category'
                  : 'No matching annotations'}
              </h3>
              <p className="mt-1.5 text-sm text-[var(--site-charcoal)] max-w-md mx-auto">
                {scopedTabCounts[viewTab] === 0
                  ? 'Select any passage while reading or jot down a reflection to build your notes for this book.'
                  : 'Try clearing your search terms or color filter.'}
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-2.5">
                {scopedTabCounts[viewTab] > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      setSelectedFilterKey('all');
                    }}
                    className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-4 py-2.5 min-h-[44px] text-sm font-medium"
                  >
                    Clear filters
                  </button>
                )}
                {activeBook && (
                  <button
                    type="button"
                    onClick={() => void openBookSafely(activeBook.id)}
                    className="rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 min-h-[44px] text-sm font-medium"
                  >
                    Open Book to Highlight
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-8">
              {/* Book Reflections (Notes) */}
              {filteredBookNotes.length > 0 && (
                <section className="space-y-4">
                  <h2 className="font-editorial text-xl font-semibold flex items-center gap-2">
                    <FileText className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
                    <span>
                      Book{' '}
                      {filteredBookNotes.length === 1
                        ? 'Reflection'
                        : `Reflections (${filteredBookNotes.length})`}
                    </span>
                  </h2>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 min-w-0">
                    {filteredBookNotes.map((book) => (
                      <article
                        key={book.id}
                        data-testid={`book-reflection-${book.id}`}
                        className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
                          {isAllBooksMode ? (
                            <button
                              type="button"
                              onClick={() =>
                                navigate({ name: 'book', bookId: book.id })
                              }
                              className="min-w-0 font-editorial text-base font-semibold hover:text-[var(--site-terracotta-strong)] text-left break-words [overflow-wrap:anywhere]"
                            >
                              {book.title}
                            </button>
                          ) : (
                            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--site-muted)]">
                              Overall Reflection
                            </span>
                          )}
                          <span className="text-xs text-[var(--site-muted)] min-w-0 max-w-full truncate">
                            {book.progress.label
                              ? `${book.progress.label} · ${book.progress.percentage}%`
                              : `${book.progress.percentage}% read`}
                          </span>
                        </div>
                        <p className="text-sm text-[var(--site-ink)] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                          {book.personalNotes}
                        </p>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {/* Saved Highlights & Margin Notes */}
              {filteredHighlights.length > 0 && (
                <section className="space-y-4">
                  <h2 className="font-editorial text-xl font-semibold">
                    {viewTab === 'notes'
                      ? `Margin Notes (${filteredHighlights.length})`
                      : `Saved Passages (${filteredHighlights.length})`}
                  </h2>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
                    {filteredHighlights.map((hl) => {
                      const book = bookMap.get(hl.bookId);
                      const swatch = resolveHighlightVisuals(hl, siteTokens);
                      const isEditing = editingId === hl.id;
                      const wasEdited = hl.updatedAt > hl.createdAt + 60_000;
                      const selKind = isEditing
                        ? classifySelectionKind(hl.quote)
                        : 'ambiguous';
                      const compatibleEditStyles = isEditing
                        ? settings.highlightStyles.filter((st) =>
                            isStyleCompatibleWithSelection(st.scope, selKind)
                          )
                        : [];

                      return (
                        <article
                          key={hl.id}
                          data-testid={`annotation-card-${hl.id}`}
                          style={{ borderLeftColor: swatch.border }}
                          className="min-w-0 rounded-2xl border border-[var(--site-border)] border-l-4 bg-[var(--site-surface)] p-4 sm:p-5 shadow-[var(--site-shadow)] flex flex-col justify-between gap-3.5 sm:gap-4"
                        >
                          <div className="space-y-3 min-w-0">
                            <div className="flex items-start justify-between gap-2 sm:gap-3 min-w-0">
                              <button
                                type="button"
                                onClick={() => void jumpToHighlight(hl)}
                                className="text-left group min-w-0 flex-1 space-y-1"
                              >
                                {isAllBooksMode && (
                                  <p className="text-xs font-semibold text-[var(--site-terracotta-strong)] flex items-center gap-1 min-w-0 group-hover:underline">
                                    <BookOpen className="h-3.5 w-3.5 shrink-0" />
                                    <span className="truncate">
                                      {book?.title ?? 'Unknown Book'}
                                    </span>
                                  </p>
                                )}
                                <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--site-charcoal)]">
                                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--site-bg)] border border-[var(--site-border)] px-2 py-0.5 font-medium shrink-0">
                                    <span
                                      aria-hidden="true"
                                      className="h-2 w-2 rounded-full shrink-0"
                                      style={{ backgroundColor: swatch.swatch }}
                                    />
                                    <span>{swatch.label}</span>
                                  </span>
                                  <span className="truncate">
                                    {hl.locationLabel || 'Saved passage'}
                                    {Number.isFinite(hl.percentage) &&
                                    hl.percentage > 0
                                      ? ` · ${hl.percentage}%`
                                      : ''}
                                  </span>
                                </div>
                                <p className="text-[11px] text-[var(--site-muted)]">
                                  Saved {formatShortDate(hl.createdAt)}
                                  {wasEdited
                                    ? ` · Updated ${formatShortDate(hl.updatedAt)}`
                                    : ''}
                                </p>
                              </button>

                              <button
                                type="button"
                                onClick={() => void jumpToHighlight(hl)}
                                aria-label="Open passage in book"
                                title="Open passage in book"
                                className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--site-border)] px-2.5 py-1.5 min-h-[40px] sm:min-h-[34px] text-xs font-medium hover:bg-[var(--site-hover)] shrink-0"
                              >
                                <span>Open</span>
                                <ArrowUpRight className="h-3.5 w-3.5" />
                              </button>
                            </div>

                            <button
                              type="button"
                              onClick={() => void jumpToHighlight(hl)}
                              className="block w-full min-w-0 text-left rounded-xl p-3 transition-colors hover:brightness-95"
                              style={{ backgroundColor: swatch.bg }}
                            >
                              <p
                                style={{ color: swatch.text }}
                                className="font-editorial text-[15px] leading-relaxed italic break-words [overflow-wrap:anywhere]"
                              >
                                “{hl.quote}”
                              </p>
                            </button>

                            {isEditing ? (
                              <div className="space-y-3 pt-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {compatibleEditStyles.length > 0
                                    ? compatibleEditStyles.map((st) => {
                                        const cVis = resolveCustomColorVisuals(
                                          st.color,
                                          st.label,
                                          siteTokens
                                        );
                                        const active =
                                          !styleDraft.keepSnapshot &&
                                          styleDraft.styleId === st.id;
                                        return (
                                          <button
                                            key={st.id}
                                            type="button"
                                            aria-pressed={active}
                                            aria-label={st.label}
                                            onClick={() => {
                                              setColorDraft(
                                                nearestLegacyColorId(st.color)
                                              );
                                              setStyleDraft({
                                                styleId: st.id,
                                                purposeLabel: st.label,
                                                customColor: st.color,
                                                keepSnapshot: false,
                                              });
                                            }}
                                            style={{
                                              backgroundColor: active
                                                ? cVis.bg
                                                : 'var(--site-bg)',
                                              borderColor: active
                                                ? cVis.border
                                                : 'var(--site-border)',
                                            }}
                                            className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 min-h-[36px] text-xs font-medium"
                                          >
                                            <span
                                              aria-hidden="true"
                                              className="h-2.5 w-2.5 rounded-full shrink-0"
                                              style={{
                                                backgroundColor: cVis.swatch,
                                              }}
                                            />
                                            <span>{st.label}</span>
                                          </button>
                                        );
                                      })
                                    : HIGHLIGHT_COLORS.map((cid) => {
                                        const cToken = siteHighlightColors[cid];
                                        return (
                                          <button
                                            key={cid}
                                            type="button"
                                            onClick={() => {
                                              setColorDraft(cid);
                                              setStyleDraft({
                                                styleId: undefined,
                                                purposeLabel: cToken.label,
                                                customColor: undefined,
                                                keepSnapshot: false,
                                              });
                                            }}
                                            style={{
                                              backgroundColor: cToken.swatch,
                                              outline:
                                                !styleDraft.keepSnapshot &&
                                                colorDraft === cid
                                                  ? '2px solid var(--site-ink)'
                                                  : 'none',
                                              outlineOffset: '2px',
                                            }}
                                            className="h-7 w-7 sm:h-5 sm:w-5 rounded-full"
                                            aria-label={cToken.label}
                                          />
                                        );
                                      })}
                                </div>
                                <textarea
                                  value={noteDraft}
                                  onChange={(e) => setNoteDraft(e.target.value)}
                                  rows={3}
                                  placeholder="Write your note..."
                                  aria-label="Edit highlight note"
                                  className="w-full rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-2.5 text-base sm:text-sm"
                                />
                                <div className="flex items-center gap-2 justify-end">
                                  <button
                                    type="button"
                                    onClick={() => setEditingId(null)}
                                    className="rounded-lg px-3 py-2 min-h-[40px] sm:min-h-[34px] text-xs font-medium text-[var(--site-charcoal)]"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void saveEdit(hl)}
                                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)] px-3.5 py-2 min-h-[40px] sm:min-h-[34px] text-xs font-medium"
                                  >
                                    <Check className="h-3.5 w-3.5" /> Save
                                  </button>
                                </div>
                              </div>
                            ) : (
                              hl.note && (
                                <p className="text-sm text-[var(--site-charcoal)] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                  {hl.note}
                                </p>
                              )
                            )}
                          </div>

                          {!isEditing && (
                            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--site-border)] pt-3 text-xs text-[var(--site-muted)]">
                              <button
                                type="button"
                                onClick={() => startEdit(hl)}
                                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 min-h-[40px] sm:min-h-[34px] hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)]"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                                <span>{hl.note ? 'Edit note' : 'Add note'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void removeHighlight(hl.id)}
                                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 min-h-[40px] sm:min-h-[34px] hover:bg-[var(--site-orange)]/10 hover:text-[var(--site-orange)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Remove</span>
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
