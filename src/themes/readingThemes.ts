import type {
  ColumnWidthId,
  FontFamilyId,
  ReadingThemeId,
  ReadingThemeTokens,
} from '../types';

export const READING_THEMES: Record<ReadingThemeId, ReadingThemeTokens> = {
  paper: {
    id: 'paper',
    name: 'Paper',
    description: 'Warm ivory sheet with ink-black type',
    isDark: false,
    background: '#FAF5EC',
    surfaceElevated: '#F2E9DB',
    primaryText: '#191715',
    secondaryText: '#595149',
    selectionBg: '#BFD7EE',
    selectionText: '#090908',
    linkColor: '#8F3F31',
    accentColor: '#A35042',
    toolbarBg: '#F4EDE1',
    borderColor: '#D6C8B4',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#EAB85D',
        bg: 'rgba(234, 184, 93, 0.34)',
        border: '#B57D1E',
        text: '#191715',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.32)',
        border: '#B16A5D',
        text: '#191715',
      },
      sage: {
        id: 'sage',
        label: 'Sage',
        swatch: '#86A989',
        bg: 'rgba(134, 169, 137, 0.32)',
        border: '#618B64',
        text: '#191715',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#9591DA',
        bg: 'rgba(149, 145, 218, 0.28)',
        border: '#726DC5',
        text: '#191715',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C99EA1',
        bg: 'rgba(201, 158, 161, 0.34)',
        border: '#AF787C',
        text: '#191715',
      },
    },
  },
  sepia: {
    id: 'sepia',
    name: 'Sepia',
    description: 'Vintage parchment gentle on long sessions',
    isDark: false,
    background: '#F2E3CA',
    surfaceElevated: '#E8D6B9',
    primaryText: '#382A1E',
    secondaryText: '#5F4B38',
    selectionBg: '#B5CDE2',
    selectionText: '#1F160E',
    linkColor: '#853922',
    accentColor: '#94442F',
    toolbarBg: '#EAD9BE',
    borderColor: '#C9B28E',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#E0A842',
        bg: 'rgba(224, 168, 66, 0.34)',
        border: '#A67016',
        text: '#382A1E',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.35)',
        border: '#A45F53',
        text: '#382A1E',
      },
      sage: {
        id: 'sage',
        label: 'Sage',
        swatch: '#7B9F7E',
        bg: 'rgba(123, 159, 126, 0.32)',
        border: '#577B5A',
        text: '#382A1E',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#8B87CF',
        bg: 'rgba(139, 135, 207, 0.28)',
        border: '#6863B8',
        text: '#382A1E',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C18F93',
        bg: 'rgba(193, 143, 147, 0.34)',
        border: '#A1696D',
        text: '#382A1E',
      },
    },
  },
  classic_light: {
    id: 'classic_light',
    name: 'Classic Light',
    description: 'Crisp white editorial folio',
    isDark: false,
    background: '#FFFFFF',
    surfaceElevated: '#F5F4F2',
    primaryText: '#090908',
    secondaryText: '#524B45',
    selectionBg: '#BFD9F2',
    selectionText: '#090908',
    linkColor: '#9F391D',
    accentColor: '#A65243',
    toolbarBg: '#FAFAFA',
    borderColor: '#D8D3CC',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#F0C05A',
        bg: 'rgba(240, 192, 90, 0.36)',
        border: '#B57E1A',
        text: '#090908',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.30)',
        border: '#AD685C',
        text: '#090908',
      },
      sage: {
        id: 'sage',
        label: 'Sage',
        swatch: '#83AD87',
        bg: 'rgba(131, 173, 135, 0.30)',
        border: '#5E8A63',
        text: '#090908',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#9591DA',
        bg: 'rgba(149, 145, 218, 0.28)',
        border: '#6D68C0',
        text: '#090908',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C99EA1',
        bg: 'rgba(201, 158, 161, 0.32)',
        border: '#A97377',
        text: '#090908',
      },
    },
  },
  dark: {
    id: 'dark',
    name: 'Dark',
    description: 'Soft warm charcoal for evening reading',
    isDark: true,
    background: '#1E1C1A',
    surfaceElevated: '#282522',
    primaryText: '#EAE3DA',
    secondaryText: '#B4AAA0',
    selectionBg: '#2D5176',
    selectionText: '#FAF5EC',
    linkColor: '#E3A79B',
    accentColor: '#D48E82',
    toolbarBg: '#23201E',
    borderColor: '#433E39',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#E5B254',
        bg: 'rgba(229, 178, 84, 0.26)',
        border: '#E5B254',
        text: '#FAF5EC',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.28)',
        border: '#D69A8F',
        text: '#FAF5EC',
      },
      sage: {
        id: 'sage',
        label: 'Sage',
        swatch: '#86AE8A',
        bg: 'rgba(134, 174, 138, 0.26)',
        border: '#92BC96',
        text: '#FAF5EC',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#9591DA',
        bg: 'rgba(149, 145, 218, 0.28)',
        border: '#ACA8E8',
        text: '#FAF5EC',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C99EA1',
        bg: 'rgba(201, 158, 161, 0.28)',
        border: '#DAB2B5',
        text: '#FAF5EC',
      },
    },
  },
  midnight: {
    id: 'midnight',
    name: 'Midnight',
    description: 'Deep ink black with gentle low-glare contrast',
    isDark: true,
    background: '#090908',
    surfaceElevated: '#141312',
    primaryText: '#DAD3CA',
    secondaryText: '#A69D93',
    selectionBg: '#294C70',
    selectionText: '#FAF5EC',
    linkColor: '#E09E91',
    accentColor: '#D48E82',
    toolbarBg: '#100F0E',
    borderColor: '#312E2B',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#DEA94C',
        bg: 'rgba(222, 169, 76, 0.24)',
        border: '#E7B966',
        text: '#EAE3DA',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.27)',
        border: '#D79D92',
        text: '#EAE3DA',
      },
      sage: {
        id: 'sage',
        label: 'Sage',
        swatch: '#7FA684',
        bg: 'rgba(127, 166, 132, 0.24)',
        border: '#93BA98',
        text: '#EAE3DA',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#9591DA',
        bg: 'rgba(149, 145, 218, 0.27)',
        border: '#AEA9EA',
        text: '#EAE3DA',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C99EA1',
        bg: 'rgba(201, 158, 161, 0.27)',
        border: '#D9B1B4',
        text: '#EAE3DA',
      },
    },
  },
  sage: {
    id: 'sage',
    name: 'Sage',
    description: 'Botanical muted green for soft daytime calm',
    isDark: false,
    background: '#E7EFE8',
    surfaceElevated: '#DCE6DD',
    primaryText: '#1D2921',
    secondaryText: '#46574B',
    selectionBg: '#B6CFE3',
    selectionText: '#121B15',
    linkColor: '#3A5F46',
    accentColor: '#9E4F42',
    toolbarBg: '#DFE9E0',
    borderColor: '#B8C9BA',
    highlightColors: {
      amber: {
        id: 'amber',
        label: 'Warm Sun',
        swatch: '#E5B254',
        bg: 'rgba(229, 178, 84, 0.34)',
        border: '#9F6B13',
        text: '#1D2921',
      },
      terracotta: {
        id: 'terracotta',
        label: 'Terracotta',
        swatch: '#C4867B',
        bg: 'rgba(196, 134, 123, 0.33)',
        border: '#A86458',
        text: '#1D2921',
      },
      sage: {
        id: 'sage',
        label: 'Leaf',
        swatch: '#6F9975',
        bg: 'rgba(111, 153, 117, 0.30)',
        border: '#4E7754',
        text: '#1D2921',
      },
      periwinkle: {
        id: 'periwinkle',
        label: 'Periwinkle',
        swatch: '#9591DA',
        bg: 'rgba(149, 145, 218, 0.28)',
        border: '#6E69C2',
        text: '#1D2921',
      },
      rose: {
        id: 'rose',
        label: 'Muted Rose',
        swatch: '#C99EA1',
        bg: 'rgba(201, 158, 161, 0.34)',
        border: '#A87175',
        text: '#1D2921',
      },
    },
  },
};

export const READING_THEME_ORDER: ReadingThemeId[] = [
  'paper',
  'sepia',
  'classic_light',
  'dark',
  'midnight',
  'sage',
];

export const FONT_FAMILY_OPTIONS: Array<{
  id: FontFamilyId;
  label: string;
  css: string;
  sample: string;
}> = [
  {
    id: 'literata',
    label: 'Literata',
    css: "'Literata', 'Noto Serif Malayalam', 'Noto Sans Malayalam', Georgia, serif",
    sample: 'Editorial book serif',
  },
  {
    id: 'source_serif',
    label: 'Source Serif 4',
    css: "'Source Serif 4', 'Noto Serif Malayalam', 'Noto Sans Malayalam', Georgia, serif",
    sample: 'Classic literary prose',
  },
  {
    id: 'dm_sans',
    label: 'DM Sans',
    css: "'DM Sans', 'Noto Sans Malayalam', system-ui, sans-serif",
    sample: 'Clean humanist sans',
  },
  {
    id: 'inter',
    label: 'Inter',
    css: "'Inter', 'Noto Sans Malayalam', system-ui, sans-serif",
    sample: 'Crisp high-legibility sans',
  },
  {
    id: 'system_serif',
    label: 'Classic Serif',
    css: "Georgia, 'Noto Serif Malayalam', 'Times New Roman', serif",
    sample: 'Traditional print face',
  },
  {
    id: 'jetbrains_mono',
    label: 'JetBrains Mono',
    css: "'JetBrains Mono', 'Noto Sans Malayalam', monospace",
    sample: 'Fixed-width study face',
  },
];

export const COLUMN_WIDTH_MAP: Record<
  ColumnWidthId,
  { label: string; maxWidthPx: number; description: string }
> = {
  narrow: { label: 'Narrow', maxWidthPx: 720, description: 'Focused 720px' },
  medium: { label: 'Medium', maxWidthPx: 920, description: 'Balanced 920px' },
  wide: { label: 'Wide', maxWidthPx: 1100, description: 'Spacious 1100px' },
  full: { label: 'Full', maxWidthPx: 1280, description: 'Full margin' },
};

export function getFontCss(id: FontFamilyId): string {
  return (
    FONT_FAMILY_OPTIONS.find((item) => item.id === id)?.css ??
    "'Literata', Georgia, serif"
  );
}

/**
 * Converts a 6-digit hex color to an rgba() string for theme-aware pulse overlays.
 */
export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `rgba(196, 134, 123, ${alpha})`;
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function getNavPulseColors(tokens: ReadingThemeTokens): {
  bg: string;
  ring: string;
} {
  return {
    bg: hexToRgba(tokens.accentColor, tokens.isDark ? 0.28 : 0.24),
    ring: hexToRgba(tokens.accentColor, tokens.isDark ? 0.85 : 0.72),
  };
}
