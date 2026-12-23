import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bookmark as BookmarkIcon,
  BookOpen,
  Check,
  Clock,
  Heart,
  Highlighter,
  Trash2,
} from 'lucide-react';
import type { ReadingStatus } from '../types';
import { useLibrary } from '../context/LibraryContext';
import { useSync } from '../context/SyncContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { SYNC_MAX_NOTE_BYTES } from '../types/sync';
import { BookCover } from '../components/layout/BookCover';
import { READING_THEMES } from '../themes/readingThemes';
import { resolveHighlightVisuals } from '../books/highlightStyles';
import {
  formatBytes,
  formatDurationMinutes,
  formatShortDate,
} from '../utils/format';

interface BookDetailsPageProps {
  bookId: string;
}

const STATUS_OPTIONS: Array<{ value: ReadingStatus; label: string }> = [
  { value: 'want_to_read', label: 'Want to Read' },
  { value: 'currently_reading', label: 'Currently Reading' },
  { value: 'completed', label: 'Completed' },
];

export const BookDetailsPage: React.FC<BookDetailsPageProps> = ({
  bookId,
}) => {
  const {
    books,
    bookmarks,
    highlights,
    setBookStatus,
    toggleFavorite,
    updateBookNotes,
    removeBook,
  } = useLibrary();
  const { navigate, goBack } = useRouter();
  const { statusSnapshot } = useSync();
  const { resolvedSiteTheme } = useTheme();
  const siteTokens =
    READING_THEMES[resolvedSiteTheme === 'dark' ? 'dark' : 'paper'];

  const libraryBook = useMemo(
    () => books.find((b) => b.id === bookId),
    [books, bookId]
  );

  const [notesDraft, setNotesDraft] = useState(libraryBook?.personalNotes ?? '');
  const [notesSavedAt, setNotesSavedAt] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isNotesOverSyncCap = useMemo(
    () => new TextEncoder().encode(notesDraft).byteLength > SYNC_MAX_NOTE_BYTES * 4,
    [notesDraft]
  );
  const syncActiveForNotes =
    statusSnapshot.enabled && statusSnapshot.paired && isNotesOverSyncCap;

  useEffect(() => {
    setNotesDraft(libraryBook?.personalNotes ?? '');
  }, [libraryBook?.id, libraryBook?.personalNotes]);

  const bookBookmarks = useMemo(
    () =>
      libraryBook
        ? bookmarks
            .filter((bm) => bm.bookId === libraryBook.id)
            .sort((a, b) => b.createdAt - a.createdAt)
        : [],
    [bookmarks, libraryBook]
  );

  const bookHighlights = useMemo(
    () =>
      libraryBook
        ? highlights
            .filter((hl) => hl.bookId === libraryBook.id)
            .sort((a, b) => b.createdAt - a.createdAt)
        : [],
    [highlights, libraryBook]
  );

  if (!libraryBook) {
    return (
      <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-10 text-center">
        <h1 className="font-editorial text-2xl font-semibold">
          Book not found
        </h1>
        <p className="mt-2 text-sm text-[var(--site-charcoal)]">
          This book may have been removed from your local library.
        </p>
        <button
          type="button"
          onClick={() => navigate({ name: 'library' })}
          className="mt-5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 text-sm font-medium"
        >
          Back to Library
        </button>
      </div>
    );
  }

  const {
    title,
    subtitle,
    author,
    description,
    categories,
    format,
    coverDataUrl,
  } = libraryBook;

  const handleSaveNotes = async () => {
    if (!libraryBook) return;
    await updateBookNotes(libraryBook.id, notesDraft);
    setNotesSavedAt(Date.now());
  };

  const handleDelete = async () => {
    if (!libraryBook) return;
    await removeBook(libraryBook.id);
    navigate({ name: 'library' });
  };

  return (
    <div className="page-container space-y-10">
      <button
        type="button"
        onClick={goBack}
        className="inline-flex items-center gap-2 text-sm font-medium text-[var(--site-charcoal)] hover:text-[var(--site-ink)] transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        <span>Back</span>
      </button>

      {/* Main Details Split */}
      <section className="grid grid-cols-1 md:grid-cols-12 gap-6 sm:gap-8 lg:gap-12 items-start min-w-0">
        <div className="md:col-span-4 lg:col-span-4 flex justify-center md:justify-start min-w-0">
          <BookCover
            title={title}
            author={author}
            coverDataUrl={coverDataUrl}
            format={format}
            size="xl"
            className="!w-36 sm:!w-48 md:!w-64"
            progressPercent={libraryBook?.progress.percentage}
          />
        </div>

        <div className="md:col-span-8 lg:col-span-8 space-y-6 min-w-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {categories
                .filter((cat) => cat.trim().toLowerCase() !== format.toLowerCase())
                .map((cat) => (
                  <span
                    key={cat}
                    className="rounded-full border border-[var(--site-border)] bg-[var(--site-surface)] px-3 py-1 text-xs font-medium text-[var(--site-charcoal)]"
                  >
                    {cat}
                  </span>
                ))}
              <span className="rounded-full bg-[var(--site-elevated)] px-3 py-1 text-xs font-semibold uppercase tracking-wider">
                {format}
              </span>
            </div>

            <h1 className="mt-3 font-editorial text-2xl sm:text-4xl font-semibold tracking-tight leading-tight break-words [overflow-wrap:anywhere]">
              {title}
            </h1>
            {subtitle && (
              <p className="mt-1 font-editorial text-lg text-[var(--site-charcoal)] break-words [overflow-wrap:anywhere]">
                {subtitle}
              </p>
            )}
            <p className="mt-2 text-base font-medium text-[var(--site-charcoal)] break-words [overflow-wrap:anywhere]">
              by {author}
            </p>
          </div>

          {description && (
            <p className="text-sm sm:text-base leading-relaxed text-[var(--site-charcoal)] max-w-2xl break-words [overflow-wrap:anywhere]">
              {description}
            </p>
          )}

          {/* Progress Bar */}
          <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-5 max-w-xl">
            <div className="flex items-center justify-between gap-3 text-xs text-[var(--site-charcoal)] mb-2 min-w-0">
              <span className="truncate min-w-0">
                {libraryBook.progress.label || 'Ready to begin'}
              </span>
              <span className="font-semibold tabular-nums shrink-0 whitespace-nowrap">
                {libraryBook.progress.percentage}% complete
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-[var(--site-elevated)] overflow-hidden">
              <div
                className="h-full bg-[var(--site-terracotta)] transition-all duration-300"
                style={{ width: `${libraryBook.progress.percentage}%` }}
              />
            </div>
          </div>

          {/* Action Row */}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() =>
                navigate({ name: 'reader', bookId: libraryBook.id })
              }
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 sm:px-6 py-3 min-h-[44px] text-sm font-medium hover:opacity-90 transition-opacity"
            >
              <BookOpen className="h-4 w-4" />
              <span>
                {libraryBook.progress.percentage > 0
                  ? 'Continue Reading'
                  : 'Start Reading'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => void toggleFavorite(libraryBook.id)}
              className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 min-h-[44px] text-sm font-medium transition-colors ${
                libraryBook.isFavorite
                  ? 'border-[var(--site-orange)]/40 bg-[var(--site-orange)]/10 text-[var(--site-orange)]'
                  : 'border-[var(--site-border-strong)] bg-[var(--site-surface)] hover:bg-[var(--site-hover)]'
              }`}
            >
              <Heart
                className={`h-4 w-4 ${
                  libraryBook.isFavorite ? 'fill-current' : ''
                }`}
              />
              <span>{libraryBook.isFavorite ? 'Favorited' : 'Favorite'}</span>
            </button>

            <select
              aria-label="Reading status"
              value={libraryBook.status}
              onChange={(e) =>
                void setBookStatus(
                  libraryBook.id,
                  e.target.value as ReadingStatus
                )
              }
              className="w-full sm:w-auto max-w-full min-w-0 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-4 py-2.5 text-base sm:text-sm font-medium"
            >
              {STATUS_OPTIONS.map((opt) => (
                <option
                  key={opt.value}
                  value={opt.value}
                  className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                >
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* Metadata Strip */}
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-t border-[var(--site-border)] pt-5 text-xs">
            {libraryBook.pageCount && (
              <div>
                <dt className="text-[var(--site-muted)]">Length</dt>
                <dd className="mt-1 font-medium text-sm">
                  {libraryBook.pageCount} pages
                </dd>
              </div>
            )}
            {libraryBook.chapterCount && (
              <div>
                <dt className="text-[var(--site-muted)]">Chapters</dt>
                <dd className="mt-1 font-medium text-sm">
                  {libraryBook.chapterCount} sections
                </dd>
              </div>
            )}
            {libraryBook.estimatedMinutes && (
              <div>
                <dt className="text-[var(--site-muted)]">Est. Read</dt>
                <dd className="mt-1 font-medium text-sm inline-flex items-center gap-1">
                  <Clock className="h-3.5 w-3.5 text-[var(--site-muted)]" />
                  {libraryBook.estimatedMinutes}m
                </dd>
              </div>
            )}
            <div>
              <dt className="text-[var(--site-muted)]">Time Spent</dt>
              <dd className="mt-1 font-medium text-sm">
                {libraryBook.readingSeconds > 0
                  ? formatDurationMinutes(libraryBook.readingSeconds)
                  : 'Just added'}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--site-muted)]">File Size</dt>
              <dd className="mt-1 font-medium text-sm">
                {formatBytes(libraryBook.fileSize)}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--site-muted)]">Added</dt>
              <dd className="mt-1 font-medium text-sm">
                {formatShortDate(libraryBook.addedAt)}
              </dd>
            </div>
          </dl>
        </div>
      </section>

      {/* Personal Notes, Bookmarks & Highlights */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 border-t border-[var(--site-border)] pt-8 min-w-0">
          {/* Personal Notes */}
          <div className="lg:col-span-6 min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-editorial text-lg font-semibold">
                Personal Notes
              </h2>
              {notesSavedAt && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                  <Check className="h-3.5 w-3.5" />{' '}
                  {syncActiveForNotes ? 'Saved locally' : 'Saved'}
                </span>
              )}
            </div>
            <textarea
              value={notesDraft}
              onChange={(e) => {
                setNotesDraft(e.target.value);
                setNotesSavedAt(null);
              }}
              rows={5}
              placeholder="Write your reflections, themes, or reading questions for this book..."
              className="w-full rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-3.5 text-base sm:text-sm leading-relaxed placeholder:text-[var(--site-muted)]"
            />
            {syncActiveForNotes && (
              <p
                role="status"
                data-testid="notes-sync-limit-warning"
                className="text-xs text-[var(--site-charcoal)]"
              >
                This note exceeds the 64 KB sync limit. It is saved safely on
                this device, but will not sync to other devices.
              </p>
            )}
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handleSaveNotes()}
                className="rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 text-xs font-medium hover:opacity-90"
              >
                Save Notes
              </button>
            </div>
          </div>

          {/* Bookmarks & Highlights */}
          <div className="lg:col-span-6 min-w-0 space-y-4">
            <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6 min-w-0">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-editorial text-lg font-semibold inline-flex items-center gap-2">
                  <Highlighter className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
                  Highlights ({bookHighlights.length})
                </h2>
              </div>
              {bookHighlights.length === 0 ? (
                <p className="text-xs text-[var(--site-muted)]">
                  Select any passage while reading to save a highlight or margin
                  note.
                </p>
              ) : (
                <div className="space-y-2.5 max-h-52 overflow-y-auto calm-scroll">
                  {bookHighlights.map((hl) => {
                    const vis = resolveHighlightVisuals(hl, siteTokens);
                    return (
                      <button
                        key={hl.id}
                        type="button"
                        onClick={() =>
                          navigate({
                            name: 'reader',
                            bookId: libraryBook.id,
                            jump: {
                              cfi: hl.cfiRange,
                              chapter: hl.chapterIndex,
                              offset: hl.startOffset,
                              highlightId: hl.id,
                            },
                          })
                        }
                        style={{ borderLeftColor: vis.border }}
                        className="w-full min-w-0 text-left rounded-xl border border-[var(--site-border)] border-l-[3px] bg-[var(--site-bg)] p-3 hover:border-[var(--site-terracotta)] transition-colors space-y-1"
                      >
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--site-charcoal)]">
                          <span
                            aria-hidden="true"
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{ backgroundColor: vis.swatch }}
                          />
                          <span className="truncate">{vis.label}</span>
                        </div>
                        <p className="font-editorial text-sm italic line-clamp-2 break-words [overflow-wrap:anywhere]">
                          “{hl.quote}”
                        </p>
                        {hl.note && (
                          <p className="text-xs text-[var(--site-charcoal)] line-clamp-1 break-words [overflow-wrap:anywhere]">
                            Note: {hl.note}
                          </p>
                        )}
                        <p className="text-[11px] text-[var(--site-muted)] truncate">
                          {hl.locationLabel}
                        </p>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 sm:p-6">
              <h2 className="font-editorial text-lg font-semibold inline-flex items-center gap-2 mb-3">
                <BookmarkIcon className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
                Bookmarks ({bookBookmarks.length})
              </h2>
              {bookBookmarks.length === 0 ? (
                <p className="text-xs text-[var(--site-muted)]">
                  No bookmarks saved for this book yet.
                </p>
              ) : (
                <div className="space-y-2">
                  {bookBookmarks.map((bm) => (
                    <button
                      key={bm.id}
                      type="button"
                      onClick={() =>
                        navigate({
                          name: 'reader',
                          bookId: libraryBook.id,
                          jump: {
                            cfi: bm.location.cfi,
                            page: bm.location.page,
                            chapter: bm.location.chapterIndex,
                            offset: bm.location.charOffset,
                            paragraph: bm.location.paragraphIndex,
                            ratio: bm.location.scrollRatio,
                            bookmarkId: bm.id,
                          },
                        })
                      }
                      className="w-full flex items-center justify-between rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] px-3.5 py-2.5 text-left text-xs hover:border-[var(--site-terracotta)] transition-colors"
                    >
                      <span className="font-medium truncate pr-2">
                        {bm.title}
                      </span>
                      <span className="text-[var(--site-muted)] shrink-0">
                        {bm.location.percentage}%
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Remove Book */}
          <div className="lg:col-span-12 min-w-0 flex justify-end pt-2">
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 text-xs font-medium text-[var(--site-muted)] hover:text-[var(--site-orange)] transition-colors"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove from library
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-3 max-w-full rounded-xl border border-[var(--site-orange)]/35 bg-[var(--site-orange)]/10 px-4 py-2.5 text-xs">
                <span>
                  Delete this book and all its highlights locally?
                </span>
                <button
                  type="button"
                  onClick={() => void handleDelete()}
                  className="rounded-lg bg-[var(--site-orange)] px-3 py-1 font-medium text-white"
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-2 py-1 font-medium"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </section>
    </div>
  );
};
