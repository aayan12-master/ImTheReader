import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Check,
  Download,
  Edit3,
  Highlighter,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { Highlight, HighlightColorId } from '../types';
import { useLibrary } from '../context/LibraryContext';
import { useTheme } from '../context/ThemeContext';
import { useRouter } from '../context/RouterContext';
import { formatShortDate } from '../utils/format';

const HIGHLIGHT_COLORS: HighlightColorId[] = [
  'amber',
  'terracotta',
  'sage',
  'periwinkle',
  'rose',
];

export const NotesPage: React.FC = () => {
  const { books, highlights, updateHighlight, removeHighlight } = useLibrary();
  const { readingThemeTokens } = useTheme();
  const { navigate } = useRouter();

  const [query, setQuery] = useState('');
  const [selectedBookId, setSelectedBookId] = useState<string>('all');
  const [selectedColor, setSelectedColor] = useState<'all' | HighlightColorId>(
    'all'
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [colorDraft, setColorDraft] = useState<HighlightColorId>('terracotta');

  const bookMap = useMemo(() => {
    const map = new Map(books.map((b) => [b.id, b]));
    return map;
  }, [books]);

  const booksWithNotes = useMemo(
    () => books.filter((b) => b.personalNotes && b.personalNotes.trim().length > 0),
    [books]
  );

  const sortedIndexedHighlights = useMemo(
    () =>
      [...highlights]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((hl) => {
          const book = bookMap.get(hl.bookId);
          return {
            hl,
            haystack: `${hl.quote} ${hl.note} ${hl.locationLabel} ${
              book?.title ?? ''
            } ${book?.author ?? ''}`.toLowerCase(),
          };
        }),
    [highlights, bookMap]
  );

  const filteredHighlights = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortedIndexedHighlights
      .filter(({ hl, haystack }) => {
        if (selectedBookId !== 'all' && hl.bookId !== selectedBookId) {
          return false;
        }
        if (selectedColor !== 'all' && hl.color !== selectedColor) {
          return false;
        }
        if (q && !haystack.includes(q)) return false;
        return true;
      })
      .map(({ hl }) => hl);
  }, [sortedIndexedHighlights, selectedBookId, selectedColor, query]);

  const filteredBookNotes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (selectedColor !== 'all') return [];
    return booksWithNotes.filter((b) => {
      if (selectedBookId !== 'all' && b.id !== selectedBookId) return false;
      if (q) {
        return `${b.title} ${b.author} ${b.personalNotes}`
          .toLowerCase()
          .includes(q);
      }
      return true;
    });
  }, [booksWithNotes, selectedBookId, selectedColor, query]);

  const startEdit = (hl: Highlight) => {
    setEditingId(hl.id);
    setNoteDraft(hl.note);
    setColorDraft(hl.color);
  };

  const saveEdit = async (hl: Highlight) => {
    await updateHighlight({
      ...hl,
      note: noteDraft.trim(),
      color: colorDraft,
      updatedAt: Date.now(),
    });
    setEditingId(null);
  };

  const jumpToHighlight = (hl: Highlight) => {
    navigate({
      name: 'reader',
      bookId: hl.bookId,
      jump: {
        cfi: hl.cfiRange,
        page: hl.pageNumber,
        chapter: hl.chapterIndex,
        offset: hl.startOffset,
        highlightId: hl.id,
      },
    });
  };

  const exportMarkdown = () => {
    const lines: string[] = [
      '# ImTheReader — Notes & Highlights',
      `Exported on ${new Date().toLocaleDateString()}`,
      '',
    ];

    books.forEach((book) => {
      const bHighlights = highlights.filter((h) => h.bookId === book.id);
      if (bHighlights.length === 0 && !book.personalNotes.trim()) return;
      lines.push(`## ${book.title} — ${book.author}`);
      lines.push('');
      if (book.personalNotes.trim()) {
        lines.push('### Personal Reflections');
        lines.push(book.personalNotes.trim());
        lines.push('');
      }
      if (bHighlights.length > 0) {
        lines.push('### Highlights');
        bHighlights.forEach((h) => {
          lines.push(`> "${h.quote}"`);
          lines.push(`— *${h.locationLabel}*`);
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
    a.download = `imthereader-notes-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="page-container space-y-8">
      <header className="border-b border-[var(--site-border)] pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="font-editorial text-2xl sm:text-3xl font-semibold tracking-tight">
            Notes & Highlights
          </h1>
          <p className="mt-1 text-sm text-[var(--site-charcoal)]">
            Every saved passage and margin thought across your library. Click
            any highlight to return to its exact place in the book.
          </p>
        </div>

        {(highlights.length > 0 || booksWithNotes.length > 0) && (
          <button
            type="button"
            onClick={exportMarkdown}
            className="w-full sm:w-auto justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] sm:min-h-0 text-sm font-medium hover:bg-[var(--site-hover)] shrink-0"
          >
            <Download className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
            <span>Export Markdown</span>
          </button>
        )}
      </header>

      {/* Filters */}
      <section className="notes-toolbar">
        <div className="relative notes-search">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--site-muted)]" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search saved quotes, notes, or book titles..."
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

        <div className="notes-filters w-full sm:w-auto flex-col sm:flex-row items-stretch sm:items-center">
          <select
            aria-label="Filter by book"
            value={selectedBookId}
            onChange={(e) => setSelectedBookId(e.target.value)}
            className="flex-1 sm:flex-none min-w-0 min-h-[44px] w-full sm:w-auto sm:max-w-[240px] truncate rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3.5 py-2 text-base sm:text-sm"
          >
            <option
              value="all"
              className="bg-[var(--site-surface)] text-[var(--site-ink)]"
            >
              All Books
            </option>
            {books.map((b) => (
              <option
                key={b.id}
                value={b.id}
                className="bg-[var(--site-surface)] text-[var(--site-ink)]"
              >
                {b.title}
              </option>
            ))}
          </select>

          <div
            className="flex flex-wrap items-center justify-between sm:justify-start gap-1.5 sm:gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-2.5 py-1.5 min-w-0 max-w-full"
            role="group"
            aria-label="Filter by highlight color"
          >
            <button
              type="button"
              onClick={() => setSelectedColor('all')}
              className={`rounded-lg px-2.5 py-1.5 min-h-[36px] sm:min-h-0 text-xs font-medium ${
                selectedColor === 'all'
                  ? 'bg-[var(--site-elevated)] text-[var(--site-ink)]'
                  : 'text-[var(--site-muted)]'
              }`}
            >
              All
            </button>
            {HIGHLIGHT_COLORS.map((cid) => {
              const token = readingThemeTokens.highlightColors[cid];
              const active = selectedColor === cid;
              return (
                <button
                  key={cid}
                  type="button"
                  aria-label={`Filter ${token.label}`}
                  onClick={() => setSelectedColor(active ? 'all' : cid)}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 inline-flex items-center justify-center rounded-full"
                >
                  <span
                    style={{
                      backgroundColor: token.swatch,
                      outline: active ? '2px solid var(--site-ink)' : 'none',
                      outlineOffset: '2px',
                    }}
                    className="h-5 w-5 rounded-full transition-transform hover:scale-110"
                  />
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Highlights & Book Notes */}
      {filteredHighlights.length === 0 && filteredBookNotes.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-surface)] p-12 text-center">
          <Highlighter className="mx-auto h-8 w-8 text-[var(--site-terracotta-strong)]" />
          <h2 className="mt-3 font-editorial text-xl font-semibold">
            {highlights.length === 0 && booksWithNotes.length === 0
              ? 'No saved highlights yet'
              : 'No matching highlights or notes'}
          </h2>
          <p className="mt-1.5 text-sm text-[var(--site-charcoal)] max-w-md mx-auto">
            {highlights.length === 0 && booksWithNotes.length === 0
              ? 'Open any book and select a sentence to save a colored highlight and margin reflection.'
              : 'Try adjusting your book filter, color filter, or search words.'}
          </p>
          <button
            type="button"
            onClick={() => navigate({ name: 'library' })}
            className="mt-5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-5 py-2.5 text-sm font-medium"
          >
            Go to Library
          </button>
        </div>
      ) : (
        <div className="space-y-8">
          {filteredHighlights.length > 0 && (
            <section className="space-y-4">
              <h2 className="font-editorial text-xl font-semibold">
                Saved Passages ({filteredHighlights.length})
              </h2>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
                {filteredHighlights.map((hl) => {
                  const book = bookMap.get(hl.bookId);
                  const swatch = readingThemeTokens.highlightColors[hl.color];
                  const isEditing = editingId === hl.id;

                  return (
                    <article
                      key={hl.id}
                      style={{ borderLeftColor: swatch.border }}
                      className="min-w-0 rounded-2xl border border-[var(--site-border)] border-l-4 bg-[var(--site-surface)] p-4 sm:p-5 shadow-[var(--site-shadow)] flex flex-col justify-between gap-3.5 sm:gap-4"
                    >
                      <div className="space-y-3 min-w-0">
                        <div className="flex items-start justify-between gap-2 sm:gap-3 min-w-0">
                          <button
                            type="button"
                            onClick={() => jumpToHighlight(hl)}
                            className="text-left group min-w-0 flex-1"
                          >
                            <p className="text-xs font-semibold text-[var(--site-terracotta-strong)] flex items-center gap-1 min-w-0 group-hover:underline">
                              <BookOpen className="h-3.5 w-3.5 shrink-0" />
                              <span className="truncate">
                                {book?.title ?? 'Unknown Book'}
                              </span>
                            </p>
                            <p className="text-[11px] text-[var(--site-muted)] truncate">
                              {hl.locationLabel} ·{' '}
                              {formatShortDate(hl.createdAt)}
                            </p>
                          </button>

                          <button
                            type="button"
                            onClick={() => jumpToHighlight(hl)}
                            aria-label="Open passage in book"
                            title="Open passage in book"
                            className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--site-border)] px-2.5 py-1.5 min-h-[38px] sm:min-h-0 text-xs font-medium hover:bg-[var(--site-hover)] shrink-0"
                          >
                            <span>Open</span>
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => jumpToHighlight(hl)}
                          className="block w-full min-w-0 text-left rounded-xl p-3 transition-colors hover:bg-[var(--site-bg)]"
                          style={{ backgroundColor: swatch.bg }}
                        >
                          <p className="font-editorial text-[15px] leading-relaxed italic break-words [overflow-wrap:anywhere]">
                            “{hl.quote}”
                          </p>
                        </button>

                        {isEditing ? (
                          <div className="space-y-3 pt-1">
                            <div className="flex flex-wrap items-center gap-2">
                              {HIGHLIGHT_COLORS.map((cid) => {
                                const cToken =
                                  readingThemeTokens.highlightColors[cid];
                                return (
                                  <button
                                    key={cid}
                                    type="button"
                                    onClick={() => setColorDraft(cid)}
                                    style={{
                                      backgroundColor: cToken.swatch,
                                      outline:
                                        colorDraft === cid
                                          ? '2px solid var(--site-ink)'
                                          : 'none',
                                      outlineOffset: '2px',
                                    }}
                                    className="h-5 w-5 rounded-full"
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
                              className="w-full rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-2.5 text-base sm:text-sm"
                            />
                            <div className="flex items-center gap-2 justify-end">
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="rounded-lg px-3 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 text-xs font-medium text-[var(--site-charcoal)]"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => void saveEdit(hl)}
                                className="inline-flex items-center gap-1 rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)] px-3.5 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 text-xs font-medium"
                              >
                                <Check className="h-3.5 w-3.5" /> Save
                              </button>
                            </div>
                          </div>
                        ) : (
                          hl.note && (
                            <p className="text-sm text-[var(--site-charcoal)] leading-relaxed break-words [overflow-wrap:anywhere]">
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
                            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 min-h-[38px] sm:min-h-0 hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)]"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                            <span>{hl.note ? 'Edit note' : 'Add note'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void removeHighlight(hl.id)}
                            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 min-h-[38px] sm:min-h-0 hover:bg-[var(--site-orange)]/10 hover:text-[var(--site-orange)]"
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

          {filteredBookNotes.length > 0 && (
            <section className="space-y-4">
              <h2 className="font-editorial text-xl font-semibold">
                Book Reflections ({filteredBookNotes.length})
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 min-w-0">
                {filteredBookNotes.map((book) => (
                  <article
                    key={book.id}
                    className="min-w-0 rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-5 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          navigate({ name: 'book', bookId: book.id })
                        }
                        className="min-w-0 font-editorial text-base font-semibold hover:text-[var(--site-terracotta-strong)] text-left break-words [overflow-wrap:anywhere]"
                      >
                        {book.title}
                      </button>
                      <span className="text-xs text-[var(--site-muted)] min-w-0 max-w-full truncate">
                        {book.author}
                      </span>
                    </div>
                    <p className="text-sm text-[var(--site-charcoal)] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                      {book.personalNotes}
                    </p>
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
