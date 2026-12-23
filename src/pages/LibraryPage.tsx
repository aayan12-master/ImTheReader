import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  FileWarning,
  Heart,
  LayoutGrid,
  List,
  Plus,
  Search,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import type { BookFormat, ReadingStatus } from '../types';
import { useLibrary } from '../context/LibraryContext';
import { useSync } from '../context/SyncContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { BookCover } from '../components/layout/BookCover';
import { formatRelativeTime } from '../utils/format';

interface LibraryPageProps {
  onOpenImport: (files?: File[]) => void;
}

type StatusFilter = 'all' | ReadingStatus | 'favorites';
type SortKey = 'recent_opened' | 'recent_added' | 'title' | 'author' | 'progress';

const STATUS_LABELS: Record<ReadingStatus, string> = {
  want_to_read: 'Want to Read',
  currently_reading: 'Currently Reading',
  completed: 'Completed',
};

export const LibraryPage: React.FC<LibraryPageProps> = ({ onOpenImport }) => {
  const { books, toggleFavorite, isLoading } = useLibrary();
  const { pendingBooks, refreshSyncState } = useSync();
  const { settings, updateSettings } = useTheme();
  const { navigate } = useRouter();

  useEffect(() => {
    void refreshSyncState();
  }, [books.length, refreshSyncState]);

  const awaitingLocalBooks = useMemo(
    () => pendingBooks.filter((p) => !p.libraryRemoved),
    [pendingBooks]
  );

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [formatFilter, setFormatFilter] = useState<'all' | BookFormat>('all');
  const [sortBy, setSortBy] = useState<SortKey>('recent_opened');

  const categories = useMemo(() => {
    const set = new Set<string>();
    books.forEach((b) => b.categories.forEach((c) => set.add(c)));
    return ['all', ...Array.from(set).sort()];
  }, [books]);

  const searchableBooks = useMemo(
    () =>
      books.map((b) => ({
        book: b,
        haystack: `${b.title} ${b.author} ${b.categories.join(' ')} ${b.description}`.toLowerCase(),
      })),
    [books]
  );

  const filteredBooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return searchableBooks
      .filter(({ book: b, haystack }) => {
        if (statusFilter === 'favorites' && !b.isFavorite) return false;
        if (
          statusFilter !== 'all' &&
          statusFilter !== 'favorites' &&
          b.status !== statusFilter
        ) {
          return false;
        }
        if (categoryFilter !== 'all' && !b.categories.includes(categoryFilter)) {
          return false;
        }
        if (formatFilter !== 'all' && b.format !== formatFilter) {
          return false;
        }
        if (q && !haystack.includes(q)) return false;
        return true;
      })
      .map(({ book }) => book)
      .sort((a, b) => {
        switch (sortBy) {
          case 'recent_opened':
            return (
              (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt)
            );
          case 'recent_added':
            return b.addedAt - a.addedAt;
          case 'title':
            return a.title.localeCompare(b.title);
          case 'author':
            return a.author.localeCompare(b.author);
          case 'progress':
            return b.progress.percentage - a.progress.percentage;
        }
      });
  }, [searchableBooks, query, statusFilter, categoryFilter, formatFilter, sortBy]);

  const resetFilters = () => {
    setQuery('');
    setStatusFilter('all');
    setCategoryFilter('all');
    setFormatFilter('all');
  };

  if (isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-10 w-48 rounded-lg bg-[var(--site-elevated)]" />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-6">
          {[1, 2, 3, 4, 5].map((n) => (
            <div
              key={n}
              className="aspect-[2/3] rounded-xl bg-[var(--site-elevated)]"
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="page-container space-y-7">
      {/* Header */}
      <header className="flex flex-wrap items-start sm:items-end justify-between gap-4 border-b border-[var(--site-border)] pb-5">
        <div className="min-w-0 flex-1">
          <h1 className="font-editorial text-2xl sm:text-3xl font-semibold tracking-tight">
            My Library
          </h1>
          <p className="mt-1 text-sm text-[var(--site-charcoal)]">
            {books.length === 0
              ? 'Your personal shelf is currently empty.'
              : `${books.length} ${
                  books.length === 1 ? 'volume' : 'volumes'
                } stored privately on this device.`}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div
            role="group"
            aria-label="Library view mode"
            className="inline-flex rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] p-1"
          >
            <button
              type="button"
              onClick={() => updateSettings({ libraryView: 'grid' })}
              aria-label="Grid view"
              aria-pressed={settings.libraryView === 'grid'}
              className={`h-9 w-9 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-lg transition-colors ${
                settings.libraryView === 'grid'
                  ? 'bg-[var(--site-elevated)] text-[var(--site-ink)]'
                  : 'text-[var(--site-charcoal)] hover:text-[var(--site-ink)]'
              }`}
            >
              <LayoutGrid className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => updateSettings({ libraryView: 'list' })}
              aria-label="List view"
              aria-pressed={settings.libraryView === 'list'}
              className={`h-9 w-9 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-lg transition-colors ${
                settings.libraryView === 'list'
                  ? 'bg-[var(--site-elevated)] text-[var(--site-ink)]'
                  : 'text-[var(--site-charcoal)] hover:text-[var(--site-ink)]'
              }`}
            >
              <List className="h-4 w-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => onOpenImport()}
            className="hidden sm:inline-flex items-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 text-sm font-medium hover:opacity-90 transition-opacity"
          >
            <Plus className="h-4 w-4" />
            <span>Import Book</span>
          </button>
        </div>
      </header>

      {/* Empty Library State */}
      {awaitingLocalBooks.length > 0 && (
        <section
          aria-label="Synchronized books awaiting local files"
          data-testid="library-pending-books-banner"
          className="rounded-2xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3 min-w-0">
            <FileWarning
              className="h-5 w-5 shrink-0 mt-0.5 text-[var(--site-terracotta-strong)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="text-sm font-semibold">
                {awaitingLocalBooks.length} synchronized{' '}
                {awaitingLocalBooks.length === 1 ? 'book is' : 'books are'}{' '}
                waiting for local files
              </p>
              <p className="mt-0.5 text-xs text-[var(--site-charcoal)] break-words [overflow-wrap:anywhere]">
                Import the matching original EPUB or TXT file to resume:{' '}
                {awaitingLocalBooks
                  .slice(0, 3)
                  .map((pb) => pb.title)
                  .join(', ')}
                {awaitingLocalBooks.length > 3
                  ? ` and ${awaitingLocalBooks.length - 3} more`
                  : ''}
                .
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenImport()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-3.5 py-2 min-h-[40px] text-xs font-medium hover:opacity-90"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Import File</span>
            </button>
            <button
              type="button"
              onClick={() => navigate({ name: 'settings' })}
              className="inline-flex items-center rounded-xl border border-[var(--site-border-strong)] px-3.5 py-2 min-h-[40px] text-xs font-medium hover:bg-[var(--site-hover)]"
            >
              Manage in Settings
            </button>
          </div>
        </section>
      )}

      {books.length === 0 ? (
        <section
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer.files?.length) {
              onOpenImport(Array.from(e.dataTransfer.files));
            }
          }}
          className="rounded-3xl border-2 border-dashed border-[var(--site-border-strong)] bg-[var(--site-surface)] px-6 py-16 text-center"
        >
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--site-elevated)] text-[var(--site-terracotta-strong)]">
            <Upload className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-editorial text-2xl font-semibold">
            Welcome to an open shelf
          </h2>
          <p className="mt-2 text-sm text-[var(--site-charcoal)] max-w-md mx-auto leading-relaxed">
            Drag and drop any <strong>.epub</strong> or{' '}
            <strong>.txt</strong> book directly onto this space, or choose
            files stored on your device.
          </p>

          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => onOpenImport()}
              className="inline-flex items-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 text-sm font-medium hover:opacity-90 transition-opacity"
            >
              <Plus className="h-4 w-4" />
              <span>Import Book Files</span>
            </button>
          </div>
        </section>
      ) : (
        <>
          {/* Search, Filters, and Sort Bar */}
          <section className="space-y-4 min-w-0">
            <div className="flex flex-wrap items-center gap-3 min-w-0">
              <div className="relative flex-[1_1_240px] min-w-0">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--site-muted)]" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search by title, author, or category..."
                  aria-label="Search library"
                  className="w-full min-w-0 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] pl-10 pr-9 py-2.5 text-base sm:text-sm placeholder:text-[var(--site-muted)]"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-[var(--site-muted)] hover:text-[var(--site-ink)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2.5 w-full md:w-auto min-w-0">
                <div className="flex items-center gap-1.5 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 min-h-[44px] text-base sm:text-sm min-w-0 sm:max-w-[200px]">
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-[var(--site-muted)]" />
                  <select
                    aria-label="Filter by category"
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="w-full min-w-0 bg-transparent text-base sm:text-sm focus:outline-none truncate"
                  >
                    {categories.map((cat) => (
                      <option
                        key={cat}
                        value={cat}
                        className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                      >
                        {cat === 'all' ? 'All Categories' : cat}
                      </option>
                    ))}
                  </select>
                </div>

                <select
                  aria-label="Filter by format"
                  value={formatFilter}
                  onChange={(e) =>
                    setFormatFilter(e.target.value as 'all' | BookFormat)
                  }
                  className="w-full sm:w-auto min-w-0 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
                >
                  <option
                    value="all"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    All Formats
                  </option>
                  <option
                    value="epub"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    EPUB
                  </option>
                  <option
                    value="txt"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    TXT
                  </option>
                </select>

                <select
                  aria-label="Sort books"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  className="col-span-2 sm:col-span-1 sm:w-auto min-w-0 max-w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
                >
                  <option
                    value="recent_opened"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Recently Opened
                  </option>
                  <option
                    value="recent_added"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Recently Added
                  </option>
                  <option
                    value="title"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Title (A–Z)
                  </option>
                  <option
                    value="author"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Author (A–Z)
                  </option>
                  <option
                    value="progress"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Progress
                  </option>
                </select>
              </div>
            </div>

            {/* Status Pills */}
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  ['all', 'All Books'],
                  ['currently_reading', 'Currently Reading'],
                  ['want_to_read', 'Want to Read'],
                  ['completed', 'Completed'],
                  ['favorites', 'Favorites'],
                ] as const
              ).map(([key, label]) => {
                const active = statusFilter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStatusFilter(key)}
                    className={`rounded-full px-3 sm:px-3.5 py-2 sm:py-1.5 min-h-[38px] sm:min-h-0 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-[var(--site-ink)] text-[var(--site-surface)]'
                        : 'border border-[var(--site-border)] bg-[var(--site-surface)] text-[var(--site-charcoal)] hover:bg-[var(--site-hover)]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Filtered Empty State */}
          {filteredBooks.length === 0 ? (
            <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-10 text-center">
              <p className="font-editorial text-lg font-semibold">
                No books match your current filter
              </p>
              <p className="mt-1 text-sm text-[var(--site-charcoal)]">
                Try clearing your search query or switching reading status.
              </p>
              <button
                type="button"
                onClick={resetFilters}
                className="mt-4 rounded-xl border border-[var(--site-border-strong)] px-4 py-2 text-sm font-medium hover:bg-[var(--site-hover)]"
              >
                Reset Filters
              </button>
            </div>
          ) : settings.libraryView === 'grid' ? (
            /* Grid View */
            <div className="book-grid">
              {filteredBooks.map((book) => (
                <article key={book.id} className="group flex flex-col min-w-0">
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() =>
                        navigate({ name: 'book', bookId: book.id })
                      }
                      className="block w-full text-left"
                    >
                      <BookCover
                        title={book.title}
                        author={book.author}
                        coverDataUrl={book.coverDataUrl}
                        format={book.format}
                        progressPercent={book.progress.percentage}
                      />
                    </button>

                    <button
                      type="button"
                      onClick={() => void toggleFavorite(book.id)}
                      aria-label={
                        book.isFavorite
                          ? `Remove ${book.title} from favorites`
                          : `Add ${book.title} to favorites`
                      }
                      className={`absolute top-2 right-2 inline-flex min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 sm:p-1.5 items-center justify-center rounded-full backdrop-blur-xs transition-opacity ${
                        book.isFavorite
                          ? 'bg-[var(--site-surface)]/95 text-[var(--site-orange)] opacity-100'
                          : 'bg-black/45 text-white opacity-85 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100'
                      }`}
                    >
                      <Heart
                        className={`h-3.5 w-3.5 ${
                          book.isFavorite ? 'fill-current' : ''
                        }`}
                      />
                    </button>
                  </div>

                  <div className="mt-3 flex-1 flex flex-col justify-between">
                    <div>
                      <button
                        type="button"
                        onClick={() =>
                          navigate({ name: 'book', bookId: book.id })
                        }
                        className="text-left block w-full"
                      >
                        <h3 className="font-editorial text-[15px] font-semibold leading-snug line-clamp-2 break-words [overflow-wrap:anywhere] group-hover:text-[var(--site-terracotta-strong)] transition-colors">
                          {book.title}
                        </h3>
                      </button>
                      <p className="mt-0.5 text-xs text-[var(--site-charcoal)] truncate">
                        {book.author}
                      </p>
                    </div>

                    <div className="mt-2.5 flex items-center justify-between text-[11px] text-[var(--site-muted)]">
                      <span className="uppercase tracking-wider">
                        {book.format} · {book.progress.percentage}%
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          navigate({ name: 'reader', bookId: book.id })
                        }
                        className="font-medium text-[var(--site-terracotta-strong)] hover:underline"
                      >
                        {book.progress.percentage > 0 ? 'Read' : 'Open'}
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            /* List View */
            <div className="divide-y divide-[var(--site-border)] rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] overflow-hidden">
              {filteredBooks.map((book) => (
                <div
                  key={book.id}
                  onClick={() => navigate({ name: 'book', bookId: book.id })}
                  className="cursor-pointer flex flex-wrap sm:flex-nowrap items-center gap-3 sm:gap-5 p-4 hover:bg-[var(--site-hover)] transition-colors min-w-0"
                >
                  <BookCover
                    title={book.title}
                    author={book.author}
                    coverDataUrl={book.coverDataUrl}
                    format={book.format}
                    size="xs"
                    className="shrink-0"
                    progressPercent={book.progress.percentage}
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <h3 className="font-editorial text-base font-semibold truncate max-w-full">
                        {book.title}
                      </h3>
                      <span className="shrink-0 rounded-md bg-[var(--site-elevated)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--site-charcoal)]">
                        {book.format}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--site-charcoal)] mt-0.5 truncate">
                      {book.author} · {STATUS_LABELS[book.status]}
                    </p>
                    {book.description && (
                      <p className="mt-1 text-xs text-[var(--site-muted)] line-clamp-1 break-words [overflow-wrap:anywhere]">
                        {book.description}
                      </p>
                    )}
                    <div className="mt-2 flex items-center gap-3 max-w-sm">
                      <div className="flex-1 h-1.5 rounded-full bg-[var(--site-elevated)] overflow-hidden">
                        <div
                          className="h-full bg-[var(--site-terracotta)]"
                          style={{ width: `${book.progress.percentage}%` }}
                        />
                      </div>
                      <span className="text-[11px] tabular-nums text-[var(--site-muted)]">
                        {book.progress.percentage}%
                      </span>
                    </div>
                  </div>

                  <div className="hidden sm:block text-right text-xs text-[var(--site-muted)] shrink-0">
                    <p>{formatRelativeTime(book.lastOpenedAt ?? book.addedAt)}</p>
                  </div>

                  <div
                    className="w-full sm:w-auto flex items-center justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-[var(--site-border)] shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => void toggleFavorite(book.id)}
                      aria-label={
                        book.isFavorite
                          ? `Remove ${book.title} from favorites`
                          : `Add ${book.title} to favorites`
                      }
                      className={`h-10 w-10 sm:h-9 sm:w-9 inline-flex items-center justify-center rounded-lg hover:bg-[var(--site-bg)] ${
                        book.isFavorite
                          ? 'text-[var(--site-orange)]'
                          : 'text-[var(--site-muted)]'
                      }`}
                    >
                      <Heart
                        className={`h-4 w-4 ${
                          book.isFavorite ? 'fill-current' : ''
                        }`}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        navigate({ name: 'reader', bookId: book.id })
                      }
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2 min-h-[40px] sm:min-h-0 text-xs font-medium hover:opacity-90"
                    >
                      <BookOpen className="h-3.5 w-3.5" />
                      <span>Read</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};
