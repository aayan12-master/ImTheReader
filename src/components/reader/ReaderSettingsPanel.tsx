import React from 'react';
import {
  AlignJustify,
  AlignLeft,
  Check,
  Minus,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import type {
  ColumnWidthId,
  ReadingThemeTokens,
} from '../../types';
import { useTheme } from '../../context/ThemeContext';
import {
  COLUMN_WIDTH_MAP,
  FONT_FAMILY_OPTIONS,
  READING_THEMES,
  READING_THEME_ORDER,
} from '../../themes/readingThemes';

interface ReaderSettingsPanelProps {
  open: boolean;
  onClose: () => void;
  tokens: ReadingThemeTokens;
}

export const ReaderSettingsPanel: React.FC<ReaderSettingsPanelProps> = ({
  open,
  onClose,
  tokens,
}) => {
  const { settings, updateReaderSettings, resetReaderDefaults } = useTheme();
  const r = settings.reader;

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/35 flex items-end md:items-start md:justify-end md:p-4 md:pt-16"
      role="dialog"
      aria-modal="true"
      aria-label="Reading appearance and typography settings"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: tokens.toolbarBg,
          color: tokens.primaryText,
          borderColor: tokens.borderColor,
        }}
        className="w-full md:w-[390px] max-w-full max-h-[88dvh] overflow-y-auto calm-scroll rounded-t-2xl md:rounded-2xl border shadow-2xl p-4 sm:p-5 pb-safe space-y-5 sm:space-y-6"
      >
        {/* Mobile grab handle */}
        <div className="md:hidden mx-auto h-1 w-10 rounded-full bg-current opacity-20 -mt-1 mb-1" />

        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="font-editorial text-lg font-semibold">
              Reading Environment
            </h2>
            <p style={{ color: tokens.secondaryText }} className="text-xs">
              Applies to all reading pages, separate from site mode
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close reading settings"
            className={`inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg transition-colors ${
              tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/10'
            }`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 6 Reading Themes */}
        <section className="space-y-2.5">
          <span
            style={{ color: tokens.secondaryText }}
            className="text-[11px] font-semibold uppercase tracking-widest block"
          >
            Page Theme
          </span>
          <div className="grid grid-cols-2 min-[350px]:grid-cols-3 gap-2">
            {READING_THEME_ORDER.map((id) => {
              const t = READING_THEMES[id];
              const selected = r.readingTheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => updateReaderSettings({ readingTheme: id })}
                  style={{
                    backgroundColor: t.background,
                    color: t.primaryText,
                    borderColor: selected ? t.accentColor : t.borderColor,
                  }}
                  className={`relative rounded-xl border-2 px-3 py-2.5 min-h-[44px] text-left transition-transform ${
                    selected ? 'scale-[1.01]' : 'hover:scale-[1.01]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-editorial text-sm font-semibold">
                      Aa
                    </span>
                    {selected && (
                      <Check
                        className="h-3.5 w-3.5"
                        style={{ color: t.accentColor }}
                      />
                    )}
                  </div>
                  <p className="mt-1 text-[11px] font-medium truncate">
                    {t.name}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Typography & Page Flow Controls (EPUB & TXT) */}
        <>
          {/* Reading Flow Mode (EPUB & TXT) */}
            <section
              className="space-y-2.5 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <span
                style={{ color: tokens.secondaryText }}
                className="text-[11px] font-semibold uppercase tracking-widest block"
              >
                Page Flow
              </span>
              <div className="grid grid-cols-2 gap-2">
                {(['paginated', 'scrolled'] as const).map((flow) => (
                  <button
                    key={flow}
                    type="button"
                    aria-pressed={r.epubFlow === flow}
                    onClick={() => updateReaderSettings({ epubFlow: flow })}
                    style={{
                      borderColor:
                        r.epubFlow === flow
                          ? tokens.accentColor
                          : tokens.borderColor,
                      backgroundColor:
                        r.epubFlow === flow
                          ? tokens.surfaceElevated
                          : 'transparent',
                    }}
                    className="rounded-xl border px-3 py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium capitalize"
                  >
                    {flow === 'paginated' ? 'Paginated Pages' : 'Continuous Scroll'}
                  </button>
                ))}
              </div>
            </section>

            {/* Font Family */}
            <section
              className="space-y-2.5 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <span
                style={{ color: tokens.secondaryText }}
                className="text-[11px] font-semibold uppercase tracking-widest block"
              >
                Typeface
              </span>
              <div className="grid grid-cols-2 gap-2">
                {FONT_FAMILY_OPTIONS.map((font) => {
                  const active = r.fontFamily === font.id;
                  return (
                    <button
                      key={font.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() =>
                        updateReaderSettings({ fontFamily: font.id })
                      }
                      style={{
                        fontFamily: font.css,
                        borderColor: active
                          ? tokens.accentColor
                          : tokens.borderColor,
                        backgroundColor: active
                          ? tokens.surfaceElevated
                          : 'transparent',
                      }}
                      className="rounded-xl border px-3 py-2 min-h-[44px] sm:min-h-[38px] text-left text-xs font-medium truncate"
                    >
                      {font.label}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Font Size & Sliders */}
            <section
              className="space-y-4 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Text Size</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Decrease font size"
                    disabled={r.fontSize <= 14}
                    onClick={() =>
                      updateReaderSettings({
                        fontSize: Math.max(14, r.fontSize - 1),
                      })
                    }
                    style={{ borderColor: tokens.borderColor }}
                    className={`inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg border disabled:opacity-45 disabled:cursor-not-allowed ${
                      tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/5'
                    }`}
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="w-11 text-center text-xs tabular-nums font-medium">
                    {r.fontSize}px
                  </span>
                  <button
                    type="button"
                    aria-label="Increase font size"
                    disabled={r.fontSize >= 28}
                    onClick={() =>
                      updateReaderSettings({
                        fontSize: Math.min(28, r.fontSize + 1),
                      })
                    }
                    style={{ borderColor: tokens.borderColor }}
                    className={`inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg border disabled:opacity-45 disabled:cursor-not-allowed ${
                      tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/5'
                    }`}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Line Height</span>
                  <span
                    style={{ color: tokens.secondaryText }}
                    className="tabular-nums font-medium"
                  >
                    {r.lineHeight.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={1.3}
                  max={2.2}
                  step={0.05}
                  value={r.lineHeight}
                  onChange={(e) =>
                    updateReaderSettings({ lineHeight: Number(e.target.value) })
                  }
                  style={{ accentColor: tokens.accentColor }}
                  className="w-full"
                />
              </label>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Letter Spacing</span>
                  <span
                    style={{ color: tokens.secondaryText }}
                    className="tabular-nums font-medium"
                  >
                    {r.letterSpacing.toFixed(2)}em
                  </span>
                </div>
                <input
                  type="range"
                  min={-0.02}
                  max={0.08}
                  step={0.01}
                  value={r.letterSpacing}
                  onChange={(e) =>
                    updateReaderSettings({
                      letterSpacing: Number(e.target.value),
                    })
                  }
                  style={{ accentColor: tokens.accentColor }}
                  className="w-full"
                />
              </label>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Paragraph Spacing</span>
                  <span
                    style={{ color: tokens.secondaryText }}
                    className="tabular-nums font-medium"
                  >
                    {r.paragraphSpacing.toFixed(1)}em
                  </span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.1}
                  value={r.paragraphSpacing}
                  onChange={(e) =>
                    updateReaderSettings({
                      paragraphSpacing: Number(e.target.value),
                    })
                  }
                  style={{ accentColor: tokens.accentColor }}
                  className="w-full"
                />
              </label>
            </section>

            {/* Column Width & Text Alignment */}
            <section
              className="space-y-3 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <span
                style={{ color: tokens.secondaryText }}
                className="text-[11px] font-semibold uppercase tracking-widest block"
              >
                Measure & Alignment
              </span>

              <div className="grid grid-cols-4 gap-1.5">
                {(Object.keys(COLUMN_WIDTH_MAP) as ColumnWidthId[]).map(
                  (col) => (
                    <button
                      key={col}
                      type="button"
                      aria-pressed={r.columnWidth === col}
                      onClick={() =>
                        updateReaderSettings({ columnWidth: col })
                      }
                      style={{
                        borderColor:
                          r.columnWidth === col
                            ? tokens.accentColor
                            : tokens.borderColor,
                        backgroundColor:
                          r.columnWidth === col
                            ? tokens.surfaceElevated
                            : 'transparent',
                      }}
                      className="rounded-lg border py-1.5 px-1 min-h-[44px] sm:min-h-[36px] text-xs font-medium truncate"
                    >
                      {COLUMN_WIDTH_MAP[col].label}
                    </button>
                  )
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  aria-pressed={r.textAlign === 'left'}
                  onClick={() => updateReaderSettings({ textAlign: 'left' })}
                  style={{
                    borderColor:
                      r.textAlign === 'left'
                        ? tokens.accentColor
                        : tokens.borderColor,
                    backgroundColor:
                      r.textAlign === 'left'
                        ? tokens.surfaceElevated
                        : 'transparent',
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-xl border py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium"
                >
                  <AlignLeft className="h-3.5 w-3.5" /> Left
                </button>
                <button
                  type="button"
                  aria-pressed={r.textAlign === 'justify'}
                  onClick={() => updateReaderSettings({ textAlign: 'justify' })}
                  style={{
                    borderColor:
                      r.textAlign === 'justify'
                        ? tokens.accentColor
                        : tokens.borderColor,
                    backgroundColor:
                      r.textAlign === 'justify'
                        ? tokens.surfaceElevated
                        : 'transparent',
                  }}
                  className="inline-flex items-center justify-center gap-2 rounded-xl border py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium"
                >
                  <AlignJustify className="h-3.5 w-3.5" /> Justify
                </button>
              </div>
            </section>
          </>

        <div
          className="border-t pt-4 flex items-center justify-between"
          style={{ borderColor: tokens.borderColor }}
        >
          <button
            type="button"
            onClick={resetReaderDefaults}
            style={{ color: tokens.secondaryText }}
            className="inline-flex items-center gap-1.5 text-xs font-medium min-h-[44px] sm:min-h-[36px] px-2 -ml-2 rounded-lg hover:underline"
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reset typography
          </button>
          <button
            type="button"
            onClick={onClose}
            style={{
              backgroundColor: tokens.primaryText,
              color: tokens.background,
            }}
            className="rounded-xl px-4 py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
