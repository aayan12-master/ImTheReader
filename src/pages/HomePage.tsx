import React, { useMemo } from 'react';
import {
  ArrowRight,
  BookOpen,
  Highlighter,
  Plus,
} from 'lucide-react';
import { useLibrary } from '../context/LibraryContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { BookCover } from '../components/layout/BookCover';
import {
  formatDurationMinutes,
  formatRelativeTime,
  getLocalDateKey,
  getTimeGreeting,
} from '../utils/format';

interface HomePageProps {
  onOpenImport: () => void;
}

const HOME_HEADER_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});

export const HomePage: React.FC<HomePageProps> = ({ onOpenImport }) => {
  const { books, highlights, sessions, isLoading } = useLibrary();
  const { settings, readingThemeTokens } = useTheme();
  const { navigate } = useRouter();

  const todayKey = getLocalDateKey();

  const todaySeconds = useMemo(
    () =>
      sessions
        .filter((s) => s.dateKey === todayKey)
        .reduce((sum, s) => sum + s.seconds, 0),
    [sessions, todayKey]
  );

  const totalSeconds = useMemo(
    () => sessions.reduce((sum, s) => sum + s.seconds, 0),
    [sessions]
  );

  const completedCount = useMemo(
    () => books.filter((b) => b.status === 'completed').length,
    [books]
  );

  const continueBook = useMemo(() => {
    const active = books.filter((b) => b.status === 'currently_reading');
    const pool = active.length > 0 ? active : books;
    if (pool.length === 0) return null;
    return [...pool].sort(
      (a, b) =>
        (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt)
    )[0];
  }, [books]);

  const recentlyOpened = useMemo(
    () =>
      [...books]
        .filter((b) => b.id !== continueBook?.id && b.lastOpenedAt)
        .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))
        .slice(0, 4),
    [books, continueBook]
  );

  const currentlyReading = useMemo(
    () =>
      books
        .filter(
          (b) => b.status === 'currently_reading' && b.id !== continueBook?.id
        )
        .sort(
          (a, b) =>
            (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt)
        ),
    [books, continueBook]
  );

  const recentlyAdded = useMemo(
    () =>
      [...books]
        .sort((a, b) => b.addedAt - a.addedAt)
        .slice(0, 5),
    [books]
  );

  const homeShelfBooks = useMemo(() => {
    const seen = new Set<string>();
    const combined = [];
    for (const b of [...currentlyReading, ...recentlyOpened]) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      combined.push(b);
      if (combined.length >= 3) break;
    }
    return combined;
  }, [currentlyReading, recentlyOpened]);

  const todayMinutes = Math.round(todaySeconds / 60);
  const dailyGoal = Math.max(5, settings.goals.dailyMinutes);
  const goalPct = Math.min(100, Math.round((todayMinutes / dailyGoal) * 100));

  if (isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-10 w-64 rounded-lg bg-[var(--site-elevated)]" />
        <div className="h-64 rounded-2xl bg-[var(--site-elevated)]" />
      </div>
    );
  }

  return (
    <div className="page-container space-y-6 sm:space-y-10">
      {/* Calm Personalized Welcome */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 sm:gap-4 border-b border-[var(--site-border)] pb-4 sm:pb-6">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] sm:text-xs font-medium uppercase tracking-[0.16em] text-[var(--site-muted)]">
            {HOME_HEADER_DATE_FORMATTER.format(new Date())}
          </p>
          <h1 className="mt-1 sm:mt-1.5 font-editorial text-2xl min-[375px]:text-3xl sm:text-4xl font-semibold tracking-tight break-words [overflow-wrap:anywhere]">
            {getTimeGreeting()}, {settings.readerName || 'Reader'}
          </h1>
          <p className="mt-1 sm:mt-1.5 text-sm text-[var(--site-charcoal)] max-w-xl">
            {books.length === 0
              ? 'Your quiet reading table is ready. Import an EPUB or TXT book to begin.'
              : `You have ${books.length} ${
                  books.length === 1 ? 'volume' : 'volumes'
                } on your shelf and ${highlights.length} saved ${
                  highlights.length === 1 ? 'passage' : 'passages'
                }.`}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onOpenImport}
            className="hidden sm:inline-flex items-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 text-sm font-medium hover:opacity-90 transition-opacity"
          >
            <Plus className="h-4 w-4" />
            <span>Import Book</span>
          </button>
        </div>
      </header>

      {/* Primary Focus: Continue Reading + Quiet Daily Goal Panel */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch min-w-0">
        <div className="xl:col-span-8 min-w-0">
          {continueBook ? (
            <div className="h-full rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-7 shadow-[var(--site-shadow)] grid grid-cols-[80px_minmax(0,1fr)] min-[390px]:grid-cols-[96px_minmax(0,1fr)] sm:grid-cols-[176px_minmax(0,1fr)] gap-x-3.5 gap-y-3 sm:gap-x-6 sm:gap-y-4 items-center min-w-0">
              <button
                type="button"
                onClick={() =>
                  navigate({ name: 'book', bookId: continueBook.id })
                }
                className="group col-start-1 row-start-1 sm:row-span-2 shrink-0 text-left"
              >
                <BookCover
                  title={continueBook.title}
                  author={continueBook.author}
                  coverDataUrl={continueBook.coverDataUrl}
                  format={continueBook.format}
                  size="lg"
                  className="!w-20 min-[390px]:!w-24 sm:!w-44"
                  progressPercent={continueBook.progress.percentage}
                />
              </button>

              <div className="col-start-2 row-start-1 min-w-0 self-center sm:self-end">
                <div className="flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-medium uppercase tracking-widest text-[var(--site-terracotta-strong)]">
                  <BookOpen className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {continueBook.progress.percentage > 0
                      ? 'Continue Reading'
                      : 'Ready on Your Desk'}
                  </span>
                </div>
                <h2 className="mt-1 sm:mt-2 font-editorial text-lg min-[375px]:text-xl sm:text-[28px] font-semibold leading-tight tracking-tight break-words [overflow-wrap:anywhere]">
                  <button
                    type="button"
                    onClick={() =>
                      navigate({ name: 'book', bookId: continueBook.id })
                    }
                    className="text-left hover:text-[var(--site-terracotta-strong)] transition-colors break-words [overflow-wrap:anywhere] max-w-full"
                  >
                    {continueBook.title}
                  </button>
                </h2>
                <p className="mt-0.5 sm:mt-1 text-xs sm:text-sm text-[var(--site-charcoal)] truncate">
                  {continueBook.author}
                </p>
              </div>

              <div className="col-span-2 sm:col-span-1 sm:col-start-2 sm:row-start-2 min-w-0 sm:self-start space-y-3 sm:space-y-4">
                {continueBook.description && (
                  <p className="text-xs sm:text-sm text-[var(--site-muted)] line-clamp-2 leading-relaxed break-words [overflow-wrap:anywhere]">
                    {continueBook.description}
                  </p>
                )}

                <div>
                  <div className="flex items-center justify-between text-xs text-[var(--site-charcoal)] mb-1.5">
                    <span className="truncate pr-3">
                      {continueBook.progress.label || 'Opening page'}
                    </span>
                    <span className="font-medium tabular-nums shrink-0">
                      {continueBook.progress.percentage}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-[var(--site-elevated)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[var(--site-terracotta)] transition-all duration-300"
                      style={{
                        width: `${continueBook.progress.percentage}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      navigate({ name: 'reader', bookId: continueBook.id })
                    }
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 sm:px-5 py-2.5 min-h-[44px] text-sm font-medium hover:opacity-90 transition-opacity"
                  >
                    <span>
                      {continueBook.progress.percentage > 0
                        ? 'Continue Reading'
                        : 'Start Reading'}
                    </span>
                    <ArrowRight className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      navigate({ name: 'book', bookId: continueBook.id })
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--site-border-strong)] px-4 py-2.5 min-h-[44px] text-sm font-medium hover:bg-[var(--site-hover)] transition-colors"
                  >
                    Details
                  </button>
                  {continueBook.lastOpenedAt && (
                    <span className="text-xs text-[var(--site-muted)] sm:ml-auto w-full sm:w-auto">
                      Opened{' '}
                      {(() => {
                        const rel = formatRelativeTime(continueBook.lastOpenedAt);
                        return rel.charAt(0).toLowerCase() + rel.slice(1);
                      })()}
                    </span>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="h-full rounded-2xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-surface)] p-8 text-center flex flex-col items-center justify-center">
              <BookOpen className="h-9 w-9 text-[var(--site-terracotta-strong)]" />
              <h2 className="mt-3 font-editorial text-2xl font-semibold">
                Begin your private library
              </h2>
              <p className="mt-2 text-sm text-[var(--site-charcoal)] max-w-md">
                Import an EPUB or TXT book from your device to create your
                personal reading library.
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  onClick={onOpenImport}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 text-sm font-medium hover:opacity-90 transition-opacity"
                >
                  <Plus className="h-4 w-4" />
                  <span>Import a Book</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Quiet Reading Goal & Stats Summary */}
        <aside className="xl:col-span-4 min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 shadow-[var(--site-shadow)] flex flex-col justify-between gap-5">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium uppercase tracking-widest text-[var(--site-muted)]">
                Daily Reading Goal
              </span>
              <button
                type="button"
                onClick={() => navigate({ name: 'stats' })}
                className="text-xs font-medium text-[var(--site-terracotta-strong)] hover:underline inline-flex items-center min-h-[36px] sm:min-h-0"
              >
                Statistics
              </button>
            </div>

            <div className="mt-4 flex items-baseline justify-between">
              <div>
                <span className="font-editorial text-3xl font-semibold tabular-nums">
                  {todayMinutes}
                </span>
                <span className="ml-1.5 text-sm text-[var(--site-charcoal)]">
                  / {dailyGoal} min today
                </span>
              </div>
              <span className="text-xs font-medium tabular-nums text-[var(--site-muted)]">
                {goalPct}%
              </span>
            </div>

            <div className="mt-2.5 h-2 w-full rounded-full bg-[var(--site-elevated)] overflow-hidden">
              <div
                className="h-full rounded-full bg-[var(--site-terracotta)] transition-all duration-300"
                style={{ width: `${goalPct}%` }}
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 sm:gap-3 border-t border-[var(--site-border)] pt-4 min-w-0">
            <div className="min-w-0">
              <p className="text-[11px] text-[var(--site-muted)] truncate">Completed</p>
              <p className="mt-0.5 font-editorial text-base min-[360px]:text-lg sm:text-xl font-semibold tabular-nums truncate">
                {completedCount}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-[var(--site-muted)] truncate">Total Time</p>
              <p className="mt-0.5 font-editorial text-base min-[360px]:text-lg sm:text-xl font-semibold tabular-nums truncate">
                {totalSeconds > 0 ? formatDurationMinutes(totalSeconds) : '0m'}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-[var(--site-muted)] truncate">Highlights</p>
              <p className="mt-0.5 font-editorial text-base min-[360px]:text-lg sm:text-xl font-semibold tabular-nums truncate">
                {highlights.length}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] px-3.5 py-2.5 text-xs min-w-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className="h-4 w-4 shrink-0 rounded-full border border-black/15"
                style={{ backgroundColor: readingThemeTokens.background }}
              />
              <span className="truncate">
                Page theme:{' '}
                <strong className="font-medium">
                  {readingThemeTokens.name}
                </strong>
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigate({ name: 'settings' })}
              className="text-[var(--site-terracotta-strong)] font-medium hover:underline inline-flex items-center min-h-[36px] sm:min-h-0"
            >
              Adjust
            </button>
          </div>
        </aside>
      </section>

      {/* Currently Reading & Recently Opened */}
      {(currentlyReading.length > 0 || recentlyOpened.length > 0) && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-editorial text-xl font-semibold tracking-tight">
              {currentlyReading.length > 0
                ? 'Currently Reading & Recent'
                : 'Recently Opened'}
            </h2>
            <button
              type="button"
              onClick={() => navigate({ name: 'library' })}
              className="text-xs font-medium text-[var(--site-charcoal)] hover:text-[var(--site-ink)] inline-flex items-center gap-1"
            >
              View library <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 min-w-0">
            {homeShelfBooks.map((book) => (
                <div
                  key={book.id}
                  onClick={() => navigate({ name: 'book', bookId: book.id })}
                  className="min-w-0 group cursor-pointer rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 flex gap-4 items-center hover:border-[var(--site-border-strong)] transition-colors"
                >
                  <BookCover
                    title={book.title}
                    author={book.author}
                    coverDataUrl={book.coverDataUrl}
                    format={book.format}
                    size="sm"
                    className="shrink-0"
                    progressPercent={book.progress.percentage}
                  />
                  <div className="min-w-0 flex-1">
                    <h3 className="font-editorial text-base font-semibold truncate group-hover:text-[var(--site-terracotta-strong)] transition-colors">
                      {book.title}
                    </h3>
                    <p className="text-xs text-[var(--site-charcoal)] truncate">
                      {book.author}
                    </p>
                    <div className="mt-2.5 flex items-center justify-between text-[11px] text-[var(--site-muted)]">
                      <span>{book.progress.percentage}% read</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate({ name: 'reader', bookId: book.id });
                        }}
                        className="font-medium text-[var(--site-terracotta-strong)] hover:underline"
                      >
                        Resume
                      </button>
                    </div>
                  </div>
                </div>
              ))}
          </div>
        </section>
      )}

      {/* Recently Added */}
      {recentlyAdded.length > 0 && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-editorial text-xl font-semibold tracking-tight">
              Recently Added
            </h2>
            <button
              type="button"
              onClick={() => navigate({ name: 'library' })}
              className="text-xs font-medium text-[var(--site-charcoal)] hover:text-[var(--site-ink)] inline-flex items-center gap-1"
            >
              All {books.length} books <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="book-grid">
            {recentlyAdded.map((book) => (
              <button
                key={book.id}
                type="button"
                onClick={() => navigate({ name: 'book', bookId: book.id })}
                className="group text-left min-w-0 w-full"
              >
                <BookCover
                  title={book.title}
                  author={book.author}
                  coverDataUrl={book.coverDataUrl}
                  format={book.format}
                  progressPercent={book.progress.percentage}
                />
                <h3 className="mt-2.5 font-editorial text-sm font-semibold leading-snug line-clamp-2 break-words [overflow-wrap:anywhere] group-hover:text-[var(--site-terracotta-strong)] transition-colors">
                  {book.title}
                </h3>
                <p className="mt-0.5 text-xs text-[var(--site-charcoal)] truncate">
                  {book.author}
                </p>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Quick shortcut to Notes if user has notes */}
      {highlights.length > 0 && (
        <section className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 min-w-0">
          <div className="flex items-start gap-3 min-w-0 flex-1 w-full">
            <div className="shrink-0 rounded-xl bg-[var(--site-elevated)] p-2.5 text-[var(--site-terracotta-strong)]">
              <Highlighter className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="font-editorial text-base font-semibold">
                Recent Passage
              </h3>
              <p className="mt-0.5 text-sm italic text-[var(--site-charcoal)] line-clamp-1 break-words [overflow-wrap:anywhere]">
                “{highlights[0].quote}”
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => navigate({ name: 'notes' })}
            className="shrink-0 w-full sm:w-auto inline-flex items-center justify-center rounded-xl border border-[var(--site-border-strong)] px-4 py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium hover:bg-[var(--site-hover)] transition-colors"
          >
            Open Notes & Highlights
          </button>
        </section>
      )}
    </div>
  );
};
