import type { AppSettings, ReaderSettings } from '../types';
import {
  DEFAULT_HIGHLIGHT_STYLES,
  sanitizeHighlightStyles,
} from '../books/highlightStyles';

const STORAGE_KEY = 'imthereader:settings:v1';

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  readingTheme: 'paper',
  fontFamily: 'literata',
  fontSize: 19,
  lineHeight: 1.72,
  letterSpacing: 0,
  paragraphSpacing: 1.1,
  columnWidth: 'wide',
  textAlign: 'left',
  epubFlow: 'paginated',
  autoHideToolbar: true,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  readerName: 'Reader',
  websiteAppearance: 'cream',
  libraryView: 'grid',
  reader: DEFAULT_READER_SETTINGS,
  accessibility: {
    reducedMotion: false,
    highContrastFocus: false,
    largerTouchTargets: false,
    announcePageChanges: true,
  },
  goals: {
    dailyMinutes: 25,
    yearlyBooks: 18,
  },
  highlightStyles: DEFAULT_HIGHLIGHT_STYLES,
};

export function loadAppSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_APP_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const rawReader = { ...(parsed.reader ?? {}) } as Record<string, unknown>;
    delete rawReader.pdfMode;
    delete rawReader.pdfScale;
    delete rawReader.pdfAdaptTheme;
    return {
      ...DEFAULT_APP_SETTINGS,
      ...parsed,
      reader: {
        ...DEFAULT_READER_SETTINGS,
        ...(rawReader as Partial<typeof DEFAULT_READER_SETTINGS>),
      },
      accessibility: {
        ...DEFAULT_APP_SETTINGS.accessibility,
        ...(parsed.accessibility ?? {}),
      },
      goals: {
        ...DEFAULT_APP_SETTINGS.goals,
        ...(parsed.goals ?? {}),
      },
      highlightStyles: sanitizeHighlightStyles(
        parsed.highlightStyles,
        DEFAULT_HIGHLIGHT_STYLES
      ),
    };
  } catch {
    return DEFAULT_APP_SETTINGS;
  }
}

export function saveAppSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota issues for lightweight preferences
  }
}
