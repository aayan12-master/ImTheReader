import { describe, expect, it } from 'vitest';
import type { BookRecord, Highlight } from '../../types';
import {
  computeBookAnnotationSummaries,
  selectDefaultNotesBookId,
  sortHighlightsList,
} from '../notesOrganization';

function makeBook(overrides: Partial<BookRecord> & { id: string }): BookRecord {
  const { id, ...rest } = overrides;
  return {
    id,
    title: `Book ${id}`,
    author: 'Author',
    description: '',
    categories: [],
    format: 'epub',
    fileSize: 1000,
    status: 'want_to_read',
    isFavorite: false,
    personalNotes: '',
    addedAt: 1000,
    progress: { percentage: 0 },
    readingSeconds: 0,
    ...rest,
  };
}

function makeHighlight(
  overrides: Partial<Highlight> & { id: string; bookId: string }
): Highlight {
  const { id, bookId, ...rest } = overrides;
  return {
    id,
    bookId,
    quote: 'Quoted passage',
    note: '',
    color: 'amber',
    createdAt: 1000,
    updatedAt: 1000,
    locationLabel: 'Chapter 1',
    percentage: 10,
    ...rest,
  };
}

describe('notesOrganization — book-specific defaults, counts, and sorting', () => {
  it('returns null when no books have any highlights or personal notes', () => {
    const books = [makeBook({ id: 'a', lastOpenedAt: 5000 }), makeBook({ id: 'b' })];
    expect(selectDefaultNotesBookId(books, [])).toBeNull();
  });

  it('prefers most recently opened book, then currently_reading, then first annotated book (never all)', () => {
    const books = [
      makeBook({ id: 'a', addedAt: 1000 }),
      makeBook({ id: 'b', status: 'currently_reading', addedAt: 2000 }),
      makeBook({ id: 'c', lastOpenedAt: 9000, addedAt: 3000 }),
    ];
    const hls = [makeHighlight({ id: 'h1', bookId: 'a' })];

    expect(selectDefaultNotesBookId(books, hls)).toBe('c');

    const unopenedBooks = [
      makeBook({ id: 'a', addedAt: 1000 }),
      makeBook({ id: 'b', status: 'currently_reading', addedAt: 2000 }),
    ];
    expect(selectDefaultNotesBookId(unopenedBooks, hls)).toBe('b');

    const idleBooks = [
      makeBook({ id: 'empty', addedAt: 5000 }),
      makeBook({ id: 'annotated', addedAt: 1000 }),
    ];
    expect(
      selectDefaultNotesBookId(idleBooks, [
        makeHighlight({ id: 'h2', bookId: 'annotated' }),
      ])
    ).toBe('annotated');
  });

  it('computes accurate highlight and note counts per book', () => {
    const books = [
      makeBook({ id: 'a', personalNotes: 'Overall reflection' }),
      makeBook({ id: 'b', personalNotes: '' }),
    ];
    const hls = [
      makeHighlight({ id: 'h1', bookId: 'a', note: 'Margin thought' }),
      makeHighlight({ id: 'h2', bookId: 'a', note: '' }),
      makeHighlight({ id: 'h3', bookId: 'b', note: 'Note in B' }),
    ];

    const summaries = computeBookAnnotationSummaries(books, hls);
    expect(summaries[0]).toMatchObject({
      highlightsCount: 2,
      marginNotesCount: 1,
      hasPersonalNotes: true,
      notesCount: 2,
      totalCount: 3,
    });
    expect(summaries[1]).toMatchObject({
      highlightsCount: 1,
      marginNotesCount: 1,
      hasPersonalNotes: false,
      notesCount: 1,
      totalCount: 1,
    });
  });

  it('sorts highlights by newest, oldest, and book reading location', () => {
    const list = [
      makeHighlight({ id: 'h2', bookId: 'a', createdAt: 200, percentage: 60 }),
      makeHighlight({ id: 'h1', bookId: 'a', createdAt: 100, percentage: 15 }),
      makeHighlight({ id: 'h3', bookId: 'a', createdAt: 300, percentage: 40 }),
    ];
    expect(sortHighlightsList(list, 'newest').map((h) => h.id)).toEqual([
      'h3',
      'h2',
      'h1',
    ]);
    expect(sortHighlightsList(list, 'oldest').map((h) => h.id)).toEqual([
      'h1',
      'h2',
      'h3',
    ]);
    expect(sortHighlightsList(list, 'location').map((h) => h.id)).toEqual([
      'h1',
      'h3',
      'h2',
    ]);
  });
});
