import { describe, expect, it } from 'vitest';
import {
  FONT_FAMILY_OPTIONS,
  READING_THEMES,
  READING_THEME_ORDER,
} from '../readingThemes';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function parseRgba(
  raw: string,
  backdrop: [number, number, number]
): [number, number, number] {
  const m = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
  if (!m) return hexToRgb(raw);
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] !== undefined ? Number(m[4]) : 1;
  return [
    r * a + backdrop[0] * (1 - a),
    g * a + backdrop[1] * (1 - a),
    b * a + backdrop[2] * (1 - a),
  ];
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number]
): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('readingThemes — WCAG 2.2 AA contrast & typography comfort', () => {
  it('ensures every theme meets AA contrast across primary, secondary, links, accents, selection, and highlights', () => {
    for (const id of READING_THEME_ORDER) {
      const t = READING_THEMES[id];
      const bg = hexToRgb(t.background);
      const toolbar = hexToRgb(t.toolbarBg);
      const elevated = hexToRgb(t.surfaceElevated);
      const primary = hexToRgb(t.primaryText);
      const secondary = hexToRgb(t.secondaryText);
      const accent = hexToRgb(t.accentColor);
      const link = hexToRgb(t.linkColor);
      const selBg = hexToRgb(t.selectionBg);
      const selText = hexToRgb(t.selectionText);

      // Normal reading text & summary surfaces
      expect(contrastRatio(primary, bg), `${id} primary vs bg`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(primary, elevated), `${id} primary vs elevated`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(primary, toolbar), `${id} primary vs toolbar`).toBeGreaterThanOrEqual(7);

      // Muted / secondary labels across all reader surfaces >= 4.5:1 AA
      expect(contrastRatio(secondary, bg), `${id} secondary vs bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(secondary, toolbar), `${id} secondary vs toolbar`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(secondary, elevated), `${id} secondary vs elevated`).toBeGreaterThanOrEqual(4.5);

      // Interactive links & UI indicator accents >= 4.5:1
      expect(contrastRatio(link, bg), `${id} link vs bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent, toolbar), `${id} accent vs toolbar`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent, bg), `${id} accent vs bg`).toBeGreaterThanOrEqual(4.5);

      // Selection text contrast & distinct color difference from page background
      expect(contrastRatio(selText, selBg), `${id} selection`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(selBg, bg), `${id} selBg vs bg separation`).toBeGreaterThanOrEqual(1.25);

      // Highlights: text over blended highlight >= 7:1, border indicator >= 3:1
      for (const [hlId, hl] of Object.entries(t.highlightColors)) {
        const effBg = parseRgba(hl.bg, bg);
        expect(
          contrastRatio(hexToRgb(hl.text), effBg),
          `${id} ${hlId} text vs highlight`
        ).toBeGreaterThanOrEqual(7);
        expect(
          contrastRatio(hexToRgb(hl.border), bg),
          `${id} ${hlId} border vs bg`
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('includes Malayalam script fallback fonts across every reading typeface', () => {
    for (const opt of FONT_FAMILY_OPTIONS) {
      expect(opt.css).toContain('Malayalam');
    }
  });
});
