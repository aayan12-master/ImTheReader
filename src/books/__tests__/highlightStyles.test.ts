import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIGHLIGHT_STYLES,
  classifySelectionKind,
  isStyleCompatibleWithSelection,
  isValidHexColor,
  nearestLegacyColorId,
  resolveHighlightVisuals,
  sanitizeHexColor,
  sanitizeHighlightStyles,
} from '../highlightStyles';
import { READING_THEMES, READING_THEME_ORDER } from '../../themes/readingThemes';
import {
  BACKUP_APP_ID,
  BACKUP_TYPE,
  BACKUP_VERSION,
  parseAndValidateBackup,
  sanitizePreferences,
} from '../backup';

describe('Customizable Highlight Styles helpers', () => {
  it('validates and normalizes hex colors', () => {
    expect(isValidHexColor('#abc')).toBe(true);
    expect(isValidHexColor('#5da9b8')).toBe(true);
    expect(isValidHexColor('rgb(1,2,3)')).toBe(false);
    expect(isValidHexColor('#12345')).toBe(false);

    expect(sanitizeHexColor('#abc')).toBe('#AABBCC');
    expect(sanitizeHexColor(' #5da9b8 ')).toBe('#5DA9B8');
    expect(sanitizeHexColor('invalid', '#112233')).toBe('#112233');
  });

  it('sanitizes style lists, deduplicates IDs, and preserves intentionally empty arrays', () => {
    expect(sanitizeHighlightStyles(undefined)).toEqual(DEFAULT_HIGHLIGHT_STYLES);
    expect(sanitizeHighlightStyles([])).toEqual([]);

    const cleaned = sanitizeHighlightStyles([
      { id: 'dup', label: '  Key Idea  ', color: '#0f0', scope: 'passage' },
      { id: 'dup', label: 'Vocab', color: '#123456', scope: 'word' },
      { id: 'bad-label', label: '   ', color: '#111111', scope: 'both' },
      { id: 'bad-color', label: 'Broken', color: 'not-a-color', scope: 'both' },
      { id: 'bad-scope', label: 'Fallback Scope', color: '#abcdef', scope: 'nope' },
    ]);

    expect(cleaned).toEqual([
      { id: 'dup', label: 'Key Idea', color: '#00FF00', scope: 'passage' },
      { id: 'dup-2', label: 'Vocab', color: '#123456', scope: 'word' },
      { id: 'bad-scope', label: 'Fallback Scope', color: '#ABCDEF', scope: 'both' },
    ]);
  });

  it('classifies word, passage, multiline, Unicode/Malayalam, and ambiguous selections reliably', () => {
    expect(classifySelectionKind('serendipity')).toBe('word');
    expect(classifySelectionKind('  “calm,”  ')).toBe('word');
    expect(classifySelectionKind('well-known')).toBe('word');
    expect(classifySelectionKind("don't")).toBe('word');
    expect(classifySelectionKind('വായന')).toBe('word');
    expect(classifySelectionKind('പുസ്തകം.')).toBe('word');

    expect(classifySelectionKind('quiet morning')).toBe('passage');
    expect(classifySelectionKind('first\nsecond')).toBe('passage');
    expect(classifySelectionKind('സൂര്യോദയത്തിന് മുൻപ്')).toBe('passage');

    expect(classifySelectionKind('')).toBe('ambiguous');
    expect(classifySelectionKind('   ')).toBe('ambiguous');
    expect(classifySelectionKind('— ... !')).toBe('ambiguous');
    expect(classifySelectionKind('(?)')).toBe('ambiguous');
  });

  it('enforces word/passage/both compatibility strictly', () => {
    expect(isStyleCompatibleWithSelection('word', 'word')).toBe(true);
    expect(isStyleCompatibleWithSelection('word', 'passage')).toBe(false);
    expect(isStyleCompatibleWithSelection('word', 'ambiguous')).toBe(false);

    expect(isStyleCompatibleWithSelection('passage', 'passage')).toBe(true);
    expect(isStyleCompatibleWithSelection('passage', 'word')).toBe(false);
    expect(isStyleCompatibleWithSelection('passage', 'ambiguous')).toBe(false);

    expect(isStyleCompatibleWithSelection('both', 'word')).toBe(true);
    expect(isStyleCompatibleWithSelection('both', 'passage')).toBe(true);
    expect(isStyleCompatibleWithSelection('both', 'ambiguous')).toBe(true);
  });

  it('maps custom colors to nearest legacy HighlightColorId and adapts visuals across all 6 reading themes', () => {
    expect(nearestLegacyColorId('#E9B75C')).toBe('amber');
    expect(nearestLegacyColorId('#9591DB')).toBe('periwinkle');

    for (const themeId of READING_THEME_ORDER) {
      const tokens = READING_THEMES[themeId];
      // Legacy highlight retains exact theme swatch and fallback label
      const legacyVis = resolveHighlightVisuals({ color: 'sage' }, tokens);
      expect(legacyVis.isCustom).toBe(false);
      expect(legacyVis.label).toBe(tokens.highlightColors.sage.label);
      expect(legacyVis.swatch).toBe(tokens.highlightColors.sage.swatch);

      // Extreme dark custom color lightens border on dark sheets
      const darkCustom = resolveHighlightVisuals(
        { color: 'terracotta', customColor: '#111111', purposeLabel: 'Citation' },
        tokens
      );
      expect(darkCustom.isCustom).toBe(true);
      expect(darkCustom.label).toBe('Citation');
      expect(darkCustom.swatch).toBe('#111111');
      if (tokens.isDark) {
        expect(darkCustom.border).not.toBe('#111111');
      }

      // Extreme bright custom color darkens border on light sheets
      const brightCustom = resolveHighlightVisuals(
        { color: 'amber', customColor: '#FFFF00', purposeLabel: 'Bright' },
        tokens
      );
      if (!tokens.isDark) {
        expect(brightCustom.border).not.toBe('#FFFF00');
      }
    }
  });

  it('keeps backup validation backward compatible for legacy backups and preserves custom highlight metadata', () => {
    const legacyBackup = {
      app: BACKUP_APP_ID,
      backupVersion: BACKUP_VERSION,
      backupType: BACKUP_TYPE,
      createdAt: new Date().toISOString(),
      preferences: {
        readerName: 'Reader',
        websiteAppearance: 'cream',
        libraryView: 'grid',
        reader: {},
        accessibility: {},
        goals: {},
      },
      books: [
        {
          identity: {
            bookId: 'book-1',
            title: 'Legacy Novel',
            author: 'Author',
            format: 'txt',
            fileSize: 100,
            addedAt: new Date().toISOString(),
            sha256: 'a'.repeat(64),
          },
          progress: {
            status: 'currently_reading',
            isFavorite: false,
            personalNotes: '',
            readingSeconds: 60,
            percentage: 25,
            location: { percentage: 25, chapterIndex: 0 },
          },
          bookmarks: [],
          highlights: [
            {
              id: 'hl-legacy',
              color: 'sage',
              note: 'Old highlight without custom fields',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              locationLabel: 'Chapter 1',
              percentage: 25,
              anchor: { chapterIndex: 0, startOffset: 0, endOffset: 10 },
            },
          ],
        },
      ],
    };

    const parsedLegacy = parseAndValidateBackup(JSON.stringify(legacyBackup));
    expect(parsedLegacy.preferences.highlightStyles).toEqual(
      DEFAULT_HIGHLIGHT_STYLES
    );
    expect(parsedLegacy.books[0].highlights[0].color).toBe('sage');
    expect(parsedLegacy.books[0].highlights[0].customColor).toBeUndefined();

    const customStyles = [
      { id: 's1', label: 'Lexicon', color: '#D946EF', scope: 'word' as const },
    ];
    const sanitized = sanitizePreferences({ highlightStyles: customStyles });
    expect(sanitized.highlightStyles).toEqual(customStyles);

    const customBackup = {
      ...legacyBackup,
      preferences: { ...legacyBackup.preferences, highlightStyles: customStyles },
      books: [
        {
          ...legacyBackup.books[0],
          highlights: [
            {
              ...legacyBackup.books[0].highlights[0],
              id: 'hl-custom',
              color: 'rose',
              customColor: '#d946ef',
              styleId: 's1',
              purposeLabel: 'Lexicon',
            },
          ],
        },
      ],
    };

    const parsedCustom = parseAndValidateBackup(JSON.stringify(customBackup));
    expect(parsedCustom.preferences.highlightStyles).toEqual(customStyles);
    expect(parsedCustom.books[0].highlights[0]).toMatchObject({
      color: 'rose',
      customColor: '#D946EF',
      styleId: 's1',
      purposeLabel: 'Lexicon',
    });
  });
});
