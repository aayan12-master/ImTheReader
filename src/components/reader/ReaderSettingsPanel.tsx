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
  BookFormat,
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
  format: BookFormat;
  tokens: ReadingThemeTokens;
}

export const ReaderSettingsPanel: React.FC<ReaderSettingsPanelProps> = ({
  open,
  onClose,
  format,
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

        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-editorial text-lg font-semibold">
              Reading Environment
            </h2>
            <p className="text-xs opacity-70">
              Applies to all reading pages, separate from site mode
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close reading settings"
            className="rounded-lg p-2 hover:bg-black/10 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 6 Reading Themes */}
        <section className="space-y-2.5">
          <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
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
                  onClick={() => updateReaderSettings({ readingTheme: id })}
                  style={{
                    backgroundColor: t.background,
                    color: t.primaryText,
                    borderColor: selected ? t.accentColor : t.borderColor,
                  }}
                  className={`relative rounded-xl border-2 px-3 py-2.5 text-left transition-transform ${
                    selected ? 'scale-[1.01]' : 'opacity-90 hover:opacity-100'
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

        {/* Format-Specific Layout Controls */}
        {format === 'pdf' ? (
          <section className="space-y-4 border-t pt-4" style={{ borderColor: tokens.borderColor }}>
            <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
              PDF Layout
            </span>

            <div className="grid grid-cols-2 gap-2">
              {(['single', 'continuous'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => updateReaderSettings({ pdfMode: mode })}
                  style={{
                    borderColor:
                      r.pdfMode === mode
                        ? tokens.accentColor
                        : tokens.borderColor,
                    backgroundColor:
                      r.pdfMode === mode
                        ? tokens.surfaceElevated
                        : 'transparent',
                  }}
                  className="rounded-xl border px-3 py-2 min-h-[42px] sm:min-h-0 text-xs font-medium capitalize"
                >
                  {mode === 'single' ? 'Single Page' : 'Continuous Scroll'}
                </button>
              ))}
            </div>

            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">Zoom</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() =>
                    updateReaderSettings({
                      pdfScale: Math.max(0.6, +(r.pdfScale - 0.15).toFixed(2)),
                    })
                  }
                  style={{ borderColor: tokens.borderColor }}
                  className="rounded-lg border p-2 hover:bg-black/5"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="w-12 text-center text-xs tabular-nums font-medium">
                  {Math.round(r.pdfScale * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() =>
                    updateReaderSettings({
                      pdfScale: Math.min(2.2, +(r.pdfScale + 0.15).toFixed(2)),
                    })
                  }
                  style={{ borderColor: tokens.borderColor }}
                  className="rounded-lg border p-2 hover:bg-black/5"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <label className="flex items-center justify-between gap-3 cursor-pointer text-xs">
              <span>Adapt PDF paper to page theme</span>
              <input
                type="checkbox"
                checked={r.pdfAdaptTheme}
                onChange={(e) =>
                  updateReaderSettings({ pdfAdaptTheme: e.target.checked })
                }
                className="h-4 w-4 accent-[#C4867B]"
              />
            </label>
          </section>
        ) : (
          <>
            {/* Reading Flow Mode (EPUB & TXT) */}
            <section
              className="space-y-2.5 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
                Page Flow
              </span>
              <div className="grid grid-cols-2 gap-2">
                {(['paginated', 'scrolled'] as const).map((flow) => (
                  <button
                    key={flow}
                    type="button"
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
                    className="rounded-xl border px-3 py-2 min-h-[42px] sm:min-h-0 text-xs font-medium capitalize"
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
              <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
                Typeface
              </span>
              <div className="grid grid-cols-2 gap-2">
                {FONT_FAMILY_OPTIONS.map((font) => {
                  const active = r.fontFamily === font.id;
                  return (
                    <button
                      key={font.id}
                      type="button"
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
                      className="rounded-xl border px-3 py-2 text-left text-xs font-medium truncate"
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
                    onClick={() =>
                      updateReaderSettings({
                        fontSize: Math.max(14, r.fontSize - 1),
                      })
                    }
                    style={{ borderColor: tokens.borderColor }}
                    className="rounded-lg border p-2 hover:bg-black/5"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="w-11 text-center text-xs tabular-nums font-medium">
                    {r.fontSize}px
                  </span>
                  <button
                    type="button"
                    aria-label="Increase font size"
                    onClick={() =>
                      updateReaderSettings({
                        fontSize: Math.min(28, r.fontSize + 1),
                      })
                    }
                    style={{ borderColor: tokens.borderColor }}
                    className="rounded-lg border p-2 hover:bg-black/5"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Line Height</span>
                  <span className="tabular-nums opacity-75">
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
                  className="w-full accent-[#C4867B]"
                />
              </label>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Letter Spacing</span>
                  <span className="tabular-nums opacity-75">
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
                  className="w-full accent-[#C4867B]"
                />
              </label>

              <label className="block space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span>Paragraph Spacing</span>
                  <span className="tabular-nums opacity-75">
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
                  className="w-full accent-[#C4867B]"
                />
              </label>
            </section>

            {/* Column Width & Text Alignment */}
            <section
              className="space-y-3 border-t pt-4"
              style={{ borderColor: tokens.borderColor }}
            >
              <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
                Measure & Alignment
              </span>

              <div className="grid grid-cols-4 gap-1.5">
                {(Object.keys(COLUMN_WIDTH_MAP) as ColumnWidthId[]).map(
                  (col) => (
                    <button
                      key={col}
                      type="button"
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
                      className="rounded-lg border py-1.5 px-1 min-h-[40px] sm:min-h-0 text-xs font-medium truncate"
                    >
                      {COLUMN_WIDTH_MAP[col].label}
                    </button>
                  )
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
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
                  className="inline-flex items-center justify-center gap-2 rounded-xl border py-2 text-xs font-medium"
                >
                  <AlignLeft className="h-3.5 w-3.5" /> Left
                </button>
                <button
                  type="button"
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
                  className="inline-flex items-center justify-center gap-2 rounded-xl border py-2 text-xs font-medium"
                >
                  <AlignJustify className="h-3.5 w-3.5" /> Justify
                </button>
              </div>
            </section>
          </>
        )}

        <div
          className="border-t pt-4 flex items-center justify-between"
          style={{ borderColor: tokens.borderColor }}
        >
          <button
            type="button"
            onClick={resetReaderDefaults}
            className="inline-flex items-center gap-1.5 text-xs opacity-75 hover:opacity-100"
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
            className="rounded-xl px-4 py-2 min-h-[42px] sm:min-h-0 text-xs font-medium"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
