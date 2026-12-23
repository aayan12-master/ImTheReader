export type BookFormat = 'epub' | 'txt';

export type ReadingStatus = 'want_to_read' | 'currently_reading' | 'completed';

export type WebsiteAppearance = 'cream' | 'dark' | 'system';

export type ReadingThemeId =
  | 'paper'
  | 'sepia'
  | 'classic_light'
  | 'dark'
  | 'midnight'
  | 'sage';

export type HighlightColorId =
  | 'amber'
  | 'terracotta'
  | 'sage'
  | 'periwinkle'
  | 'rose';

export type HighlightScope = 'word' | 'passage' | 'both';

export interface HighlightStyle {
  id: string;
  label: string;
  color: string; // normalized #RRGGBB
  scope: HighlightScope;
}

export type FontFamilyId =
  | 'literata'
  | 'source_serif'
  | 'dm_sans'
  | 'inter'
  | 'system_serif'
  | 'jetbrains_mono';

export type ColumnWidthId = 'narrow' | 'medium' | 'wide' | 'full';
export type TextAlignId = 'left' | 'justify';
export type EpubFlowMode = 'paginated' | 'scrolled';

export interface HighlightColorToken {
  id: HighlightColorId;
  label: string;
  swatch: string;
  bg: string;
  border: string;
  text: string;
}

export interface ReadingThemeTokens {
  id: ReadingThemeId;
  name: string;
  description: string;
  isDark: boolean;
  background: string;
  surfaceElevated: string;
  primaryText: string;
  secondaryText: string;
  selectionBg: string;
  selectionText: string;
  linkColor: string;
  accentColor: string;
  toolbarBg: string;
  borderColor: string;
  highlightColors: Record<HighlightColorId, HighlightColorToken>;
}

export interface ReaderSettings {
  readingTheme: ReadingThemeId;
  fontFamily: FontFamilyId;
  fontSize: number; // px, 14..28
  lineHeight: number; // 1.3..2.2
  letterSpacing: number; // em, -0.02..0.08
  paragraphSpacing: number; // em, 0.5..2.0
  columnWidth: ColumnWidthId;
  textAlign: TextAlignId;
  epubFlow: EpubFlowMode;
  autoHideToolbar: boolean;
}

export interface AccessibilitySettings {
  reducedMotion: boolean;
  highContrastFocus: boolean;
  largerTouchTargets: boolean;
  announcePageChanges: boolean;
}

export interface ReadingGoals {
  dailyMinutes: number;
  yearlyBooks: number;
}

export interface AppSettings {
  readerName: string;
  websiteAppearance: WebsiteAppearance;
  libraryView: 'grid' | 'list';
  reader: ReaderSettings;
  accessibility: AccessibilitySettings;
  goals: ReadingGoals;
  highlightStyles: HighlightStyle[];
}

export interface BookLocation {
  // Normalized 0..100
  percentage: number;
  // Format-specific locator
  cfi?: string; // EPUB CFI
  page?: number; // TXT 1-based page
  totalPages?: number;
  chapterIndex?: number; // TXT chapter index
  paragraphIndex?: number; // TXT anchor paragraph
  charOffset?: number; // TXT canonical character offset within chapter
  scrollRatio?: number;
  label?: string; // e.g. "Chapter II · Page 14"
}

export interface ReaderNavigationRequest {
  requestKey: string;
  kind: 'bookmark' | 'highlight' | 'toc' | 'search';
  cfi?: string;
  page?: number;
  scrollRatio?: number;
  chapterIndex?: number;
  charOffset?: number;
  endOffset?: number;
  paragraphIndex?: number;
  highlightId?: string;
  bookmarkId?: string;
}

export interface BookRecord {
  id: string;
  title: string;
  subtitle?: string;
  author: string;
  description: string;
  categories: string[];
  format: BookFormat;
  language?: string;
  publisher?: string;
  fileSize: number;
  contentSha256?: string;
  pageCount?: number;
  chapterCount?: number;
  estimatedMinutes?: number;
  coverDataUrl?: string;
  status: ReadingStatus;
  isFavorite: boolean;
  personalNotes: string;
  addedAt: number;
  lastOpenedAt?: number;
  completedAt?: number;
  progress: BookLocation;
  readingSeconds: number;
  epubLocationsCache?: string;
}

export interface Bookmark {
  id: string;
  bookId: string;
  title: string;
  location: BookLocation;
  createdAt: number;
}

export interface Highlight {
  id: string;
  bookId: string;
  quote: string;
  note: string;
  color: HighlightColorId;
  customColor?: string; // normalized #RRGGBB snapshot
  styleId?: string; // stable HighlightStyle.id snapshot
  purposeLabel?: string; // saved purpose label snapshot
  createdAt: number;
  updatedAt: number;
  // Format-specific anchor
  cfiRange?: string; // EPUB
  chapterIndex?: number; // TXT
  startOffset?: number; // TXT character offset within chapter
  endOffset?: number; // TXT character offset within chapter
  locationLabel: string;
  percentage: number;
}

export interface ReadingSession {
  id: string;
  bookId: string;
  dateKey: string; // YYYY-MM-DD local
  seconds: number;
  startedAt: number;
  endedAt: number;
  isManual?: boolean;
}

export interface TocItem {
  id: string;
  label: string;
  href?: string;
  page?: number;
  chapterIndex?: number;
  level: number;
  children?: TocItem[];
}

export interface SearchMatch {
  id: string;
  excerpt: string;
  locationLabel: string;
  cfi?: string;
  page?: number;
  chapterIndex?: number;
  charOffset?: number;
}
