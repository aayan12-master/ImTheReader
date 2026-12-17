import type { BookFormat, BookLocation, Bookmark } from '../types';

export const DUPLICATE_BOOKMARK_MESSAGE =
  "You've already bookmarked this reading position.";

const SCROLL_RATIO_TOLERANCE = 0.005;

function normalizeCfi(cfi?: string): string | undefined {
  const trimmed = cfi?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Compares two saved reading locations using format-specific canonical anchors,
 * ignoring transient metadata such as timestamps, labels, or visible page numbers
 * when a more stable anchor (CFI or character offset) is present.
 */
export function areSameCanonicalPositions(
  a: BookLocation,
  b: BookLocation,
  format?: BookFormat
): boolean {
  const cfiA = normalizeCfi(a.cfi);
  const cfiB = normalizeCfi(b.cfi);
  if (format === 'epub' || cfiA !== undefined || cfiB !== undefined) {
    if (cfiA !== undefined && cfiB !== undefined) {
      return cfiA === cfiB;
    }
    if (cfiA !== undefined || cfiB !== undefined) {
      return false;
    }
    return (
      Math.round(a.percentage) === Math.round(b.percentage) &&
      (a.label ?? '') === (b.label ?? '')
    );
  }

  if (
    format === 'txt' ||
    a.chapterIndex !== undefined ||
    b.chapterIndex !== undefined
  ) {
    const chapA = a.chapterIndex ?? 0;
    const chapB = b.chapterIndex ?? 0;
    if (chapA !== chapB) return false;

    if (a.charOffset !== undefined && b.charOffset !== undefined) {
      return a.charOffset === b.charOffset;
    }
    if (a.paragraphIndex !== undefined && b.paragraphIndex !== undefined) {
      return a.paragraphIndex === b.paragraphIndex;
    }
    if (a.page !== undefined && b.page !== undefined) {
      return a.page === b.page;
    }
    return false;
  }

  if (format === 'pdf' || a.page !== undefined || b.page !== undefined) {
    if (a.page === undefined || b.page === undefined) return false;
    if (a.page !== b.page) return false;

    if (a.scrollRatio !== undefined && b.scrollRatio !== undefined) {
      return Math.abs(a.scrollRatio - b.scrollRatio) < SCROLL_RATIO_TOLERANCE;
    }
    if (a.scrollRatio !== undefined || b.scrollRatio !== undefined) {
      return false;
    }
    return true;
  }

  return (
    Math.round(a.percentage) === Math.round(b.percentage) &&
    (a.label ?? '') === (b.label ?? '')
  );
}

/**
 * Finds an existing bookmark for the same book that points to the same canonical
 * reading position as the candidate bookmark.
 */
export function findDuplicateBookmark(
  existing: Bookmark[],
  candidate: Pick<Bookmark, 'bookId' | 'location'>,
  format?: BookFormat
): Bookmark | undefined {
  return existing.find(
    (bookmark) =>
      bookmark.bookId === candidate.bookId &&
      areSameCanonicalPositions(bookmark.location, candidate.location, format)
  );
}

/**
 * Returns true if any existing bookmark already represents the candidate's
 * canonical position in the same book.
 */
export function isDuplicateBookmark(
  existing: Bookmark[],
  candidate: Pick<Bookmark, 'bookId' | 'location'>,
  format?: BookFormat
): boolean {
  return findDuplicateBookmark(existing, candidate, format) !== undefined;
}
