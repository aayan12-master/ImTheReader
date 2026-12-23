import type { BookRecord, Highlight } from '../types';

export type NotesViewTab = 'all' | 'notes' | 'highlights';
export type NotesSortOrder = 'newest' | 'oldest' | 'location';

export interface BookAnnotationSummary {
  book: BookRecord;
  highlightsCount: number;
  marginNotesCount: number;
  hasPersonalNotes: boolean;
  /** Total notes count = margin notes on highlights + 1 if personalNotes exists */
  notesCount: number;
  totalCount: number;
}

export function computeBookAnnotationSummaries(
  books: BookRecord[],
  highlights: Highlight[]
): BookAnnotationSummary[] {
  const byBook = new Map<string, Highlight[]>();
  for (const hl of highlights) {
    const arr = byBook.get(hl.bookId);
    if (arr) arr.push(hl);
    else byBook.set(hl.bookId, [hl]);
  }

  return books.map((book) => {
    const list = byBook.get(book.id) ?? [];
    const marginNotesCount = list.filter(
      (hl) => hl.note.trim().length > 0
    ).length;
    const hasPersonalNotes = Boolean(
      book.personalNotes && book.personalNotes.trim().length > 0
    );
    const notesCount = marginNotesCount + (hasPersonalNotes ? 1 : 0);
    const highlightsCount = list.length;
    return {
      book,
      highlightsCount,
      marginNotesCount,
      hasPersonalNotes,
      notesCount,
      totalCount: highlightsCount + (hasPersonalNotes ? 1 : 0),
    };
  });
}

/**
 * Selects the default book to focus on Notes & Highlights load:
 * 1. If no books in the library have any notes or highlights, return null (empty state).
 * 2. Prefer the user's most recently opened book (highest lastOpenedAt) or currently reading book.
 * 3. If unavailable, select the first book that contains annotations (ordered by recency).
 * Never returns 'all' automatically so annotations stay cleanly organized per book by default.
 */
export function selectDefaultNotesBookId(
  books: BookRecord[],
  highlights: Highlight[]
): string | null {
  if (books.length === 0) return null;
  const summaries = computeBookAnnotationSummaries(books, highlights);
  const annotated = summaries.filter((s) => s.totalCount > 0);
  if (annotated.length === 0) return null;

  // 1a. Most recently opened book
  const openedBooks = [...books]
    .filter((b) => typeof b.lastOpenedAt === 'number' && b.lastOpenedAt > 0)
    .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0));
  if (openedBooks.length > 0) {
    return openedBooks[0].id;
  }

  // 1b. Currently reading book
  const currentlyReading = [...books]
    .filter((b) => b.status === 'currently_reading')
    .sort((a, b) => (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt));
  if (currentlyReading.length > 0) {
    return currentlyReading[0].id;
  }

  // 2. First book that contains annotations (prefer most recent activity/import)
  annotated.sort(
    (a, b) =>
      (b.book.lastOpenedAt ?? b.book.addedAt) -
      (a.book.lastOpenedAt ?? a.book.addedAt)
  );
  return annotated[0].book.id;
}

export function sortHighlightsList(
  list: Highlight[],
  order: NotesSortOrder
): Highlight[] {
  const copy = [...list];
  if (order === 'oldest') {
    return copy.sort((a, b) => a.createdAt - b.createdAt);
  }
  if (order === 'location') {
    return copy.sort((a, b) => {
      const pctDiff = (a.percentage ?? 0) - (b.percentage ?? 0);
      if (pctDiff !== 0) return pctDiff;
      const chapDiff = (a.chapterIndex ?? 0) - (b.chapterIndex ?? 0);
      if (chapDiff !== 0) return chapDiff;
      const offDiff = (a.startOffset ?? 0) - (b.startOffset ?? 0);
      if (offDiff !== 0) return offDiff;
      return a.createdAt - b.createdAt;
    });
  }
  return copy.sort((a, b) => b.createdAt - a.createdAt);
}
