import type {
  Highlight,
  HighlightColorId,
  HighlightScope,
  HighlightStyle,
  ReadingThemeTokens,
} from '../types';

export type SelectionKind = 'word' | 'passage' | 'ambiguous';

export interface HighlightVisuals {
  label: string;
  swatch: string;
  bg: string;
  border: string;
  text: string;
  isCustom: boolean;
}

export const DEFAULT_HIGHLIGHT_STYLES: HighlightStyle[] = [
  {
    id: 'style-vocabulary',
    label: 'Vocabulary',
    color: '#EAB85D',
    scope: 'word',
  },
  {
    id: 'style-important',
    label: 'Important Passage',
    color: '#C4867B',
    scope: 'passage',
  },
  {
    id: 'style-reference',
    label: 'Future Reference',
    color: '#9591DA',
    scope: 'passage',
  },
  {
    id: 'style-note',
    label: 'Personal Note',
    color: '#86A989',
    scope: 'both',
  },
];

const VALID_SCOPES = new Set<HighlightScope>(['word', 'passage', 'both']);

const LEGACY_RGB_ANCHORS: Record<HighlightColorId, [number, number, number]> = {
  amber: [234, 184, 93],
  terracotta: [196, 134, 123],
  sage: [134, 169, 137],
  periwinkle: [149, 145, 218],
  rose: [201, 158, 161],
};

/**
 * Validates and normalizes `#RGB` or `#RRGGBB` hex colors to uppercase `#RRGGBB`.
 */
export function sanitizeHexColor(raw: unknown, fallback = '#C4867B'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return fallback;
}

export function isValidHexColor(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    (/^#[0-9a-fA-F]{6}$/.test(raw.trim()) || /^#[0-9a-fA-F]{3}$/.test(raw.trim()))
  );
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = sanitizeHexColor(hex);
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return [r, g, b];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function relativeLuminance(r: number, g: number, b: number): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Adjusts highlight underline border lightness only when a custom color would
 * otherwise blend into very dark or very bright reading sheets.
 */
function ensureReadableBorderHex(hex: string, isDark: boolean): string {
  const [r, g, b] = hexToRgb(hex);
  const lum = relativeLuminance(r, g, b);
  if (isDark && lum < 0.2) {
    // Mix softly toward white for legibility on dark/midnight sheets
    return rgbToHex(r + (255 - r) * 0.42, g + (255 - g) * 0.42, b + (255 - b) * 0.42);
  }
  if (!isDark && lum > 0.65) {
    // Mix softly toward deep ink so very bright yellows/pastels remain distinct on paper/white
    return rgbToHex(r * 0.62, g * 0.62, b * 0.62);
  }
  return sanitizeHexColor(hex);
}

/**
 * Maps any custom hex color to the closest legacy HighlightColorId so existing
 * fallbacks and older backups always retain a valid color key.
 */
export function nearestLegacyColorId(hex: string): HighlightColorId {
  const [r, g, b] = hexToRgb(hex);
  let bestId: HighlightColorId = 'terracotta';
  let bestDist = Number.POSITIVE_INFINITY;
  (Object.keys(LEGACY_RGB_ANCHORS) as HighlightColorId[]).forEach((id) => {
    const [ar, ag, ab] = LEGACY_RGB_ANCHORS[id];
    const dist = (r - ar) ** 2 + (g - ag) ** 2 + (b - ab) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      bestId = id;
    }
  });
  return bestId;
}

/**
 * Sanitizes an array of user highlight styles. Preserves an intentionally empty
 * array (`[]`) while falling back to defaults when missing or malformed.
 */
export function sanitizeHighlightStyles(
  raw: unknown,
  fallback: HighlightStyle[] = DEFAULT_HIGHLIGHT_STYLES
): HighlightStyle[] {
  if (!Array.isArray(raw)) {
    return fallback.map((s) => ({ ...s }));
  }

  const seenIds = new Set<string>();
  const out: HighlightStyle[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry !== 'object' || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    const label =
      typeof obj.label === 'string' ? obj.label.trim().slice(0, 40) : '';
    if (!label) continue;
    if (!isValidHexColor(obj.color)) continue;
    const color = sanitizeHexColor(obj.color);
    const scope = VALID_SCOPES.has(obj.scope as HighlightScope)
      ? (obj.scope as HighlightScope)
      : 'both';
    let id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 80)
        : `style-${i + 1}`;
    if (seenIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    seenIds.add(id);
    out.push({ id, label, color, scope });
  }

  return out;
}

export function getScopeLabel(scope: HighlightScope): string {
  if (scope === 'word') return 'Word only';
  if (scope === 'passage') return 'Passage only';
  return 'Words & passages';
}

export function createHighlightStyleId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `style-${rand}`;
}

/**
 * Classifies selected text reliably across scripts (Latin, Malayalam, Unicode
 * combining marks, contractions, hyphenated words, punctuation, and multiline text).
 * Returns `'ambiguous'` when there are no clear word-like tokens.
 */
export function classifySelectionKind(rawQuote: string): SelectionKind {
  if (!rawQuote) return 'ambiguous';
  const normalized = rawQuote.trim();
  if (!normalized) return 'ambiguous';

  const hasNewline = /[\r\n]+/.test(normalized);
  let words: string[] = [];

  try {
    const SegCtor = (
      Intl as unknown as {
        Segmenter?: new (
          locale: string | undefined,
          opts: { granularity: 'word' }
        ) => {
          segment: (input: string) => Iterable<{
            segment: string;
            isWordLike?: boolean;
          }>;
        };
      }
    ).Segmenter;
    if (typeof SegCtor === 'function') {
      const seg = new SegCtor(undefined, { granularity: 'word' });
      for (const part of seg.segment(normalized)) {
        if (part.isWordLike) {
          words.push(part.segment);
        }
      }
    } else {
      throw new Error('Segmenter unavailable');
    }
  } catch {
    const matches = normalized.match(
      /[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)*/gu
    );
    words = matches ?? [];
  }

  // Treat hyphenated compounds ("well-known") or contractions ("don't") as one word
  // if Intl.Segmenter split them around an internal hyphen or apostrophe.
  if (words.length >= 2 && !hasNewline) {
    const strippedEdges = normalized
      .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    if (
      strippedEdges &&
      !/\s/.test(strippedEdges) &&
      /^[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)+$/u.test(strippedEdges)
    ) {
      return 'word';
    }
  }

  if (words.length === 0) return 'ambiguous';
  if (words.length === 1) return 'word';
  return 'passage';
}

export function isStyleCompatibleWithSelection(
  scope: HighlightScope,
  kind: SelectionKind
): boolean {
  if (kind === 'ambiguous') return scope === 'both';
  if (scope === 'both') return true;
  return scope === kind;
}

/**
 * Resolves theme-adaptive translucent background, readable border, swatch, and
 * purpose label for any custom hex color on light or dark reading themes.
 */
export function resolveCustomColorVisuals(
  hex: string,
  label: string,
  tokens: ReadingThemeTokens
): HighlightVisuals {
  const norm = sanitizeHexColor(hex);
  const [r, g, b] = hexToRgb(norm);
  const border = ensureReadableBorderHex(norm, tokens.isDark);
  const alpha = tokens.isDark ? 0.28 : 0.30;
  return {
    label,
    swatch: norm,
    bg: `rgba(${r}, ${g}, ${b}, ${alpha})`,
    border,
    text: tokens.primaryText,
    isCustom: true,
  };
}

/**
 * Resolves exact rendering visuals and purpose label for a saved Highlight record,
 * preserving legacy highlight colors/labels and custom color snapshots seamlessly.
 */
export function resolveHighlightVisuals(
  hl: Pick<Highlight, 'color' | 'customColor' | 'purposeLabel'>,
  tokens: ReadingThemeTokens
): HighlightVisuals {
  const legacy =
    tokens.highlightColors[hl.color] ?? tokens.highlightColors.terracotta;
  const label = hl.purposeLabel?.trim() || legacy.label || 'Highlight';

  if (hl.customColor && isValidHexColor(hl.customColor)) {
    return resolveCustomColorVisuals(hl.customColor, label, tokens);
  }

  return {
    label,
    swatch: legacy.swatch,
    bg: legacy.bg,
    border: legacy.border,
    text: tokens.primaryText,
    isCustom: false,
  };
}
