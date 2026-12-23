import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Database,
  Download,
  FileJson,
  Monitor,
  Moon,
  RotateCcw,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ColumnWidthId, WebsiteAppearance } from '../types';
import { useTheme } from '../context/ThemeContext';
import { useLibrary } from '../context/LibraryContext';
import type {
  BackupRestoreAnalysis,
  BackupRestoreSummary,
  ProgressConflictChoice,
} from '../books/backup';
import {
  COLUMN_WIDTH_MAP,
  FONT_FAMILY_OPTIONS,
  READING_THEMES,
  READING_THEME_ORDER,
  getFontCss,
} from '../themes/readingThemes';
import { resolveCustomColorVisuals } from '../books/highlightStyles';
import { HighlightStylesSection } from '../components/settings/HighlightStylesSection';
import { SyncDevicesSection } from '../components/settings/SyncDevicesSection';
import { formatBytes, getLocalDateKey } from '../utils/format';

export const SettingsPage: React.FC = () => {
  const {
    settings,
    readingThemeTokens,
    updateSettings,
    updateReaderSettings,
    updateAccessibility,
    updateGoals,
    setHighlightStyles,
    resetHighlightStyles,
    setWebsiteAppearance,
    resetReaderDefaults,
    restorePreferences,
  } = useTheme();
  const {
    books,
    bookmarks,
    highlights,
    sessions,
    exportBackup,
    previewBackupImport,
    applyBackupRestore,
    clearLibrary,
  } = useLibrary();

  const [storageInfo, setStorageInfo] = useState<{
    usage?: number;
    quota?: number;
  }>({});
  const [confirmClear, setConfirmClear] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    message: string;
    tone: 'success' | 'error';
    id: number;
  } | null>(null);
  const [backupBusy, setBackupBusy] = useState<
    'export' | 'preview' | 'restore' | null
  >(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [restoreAnalysis, setRestoreAnalysis] =
    useState<BackupRestoreAnalysis | null>(null);
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, ProgressConflictChoice>
  >({});
  const [restorePreferencesChoice, setRestorePreferencesChoice] =
    useState(true);
  const [restoreSummary, setRestoreSummary] =
    useState<BackupRestoreSummary | null>(null);

  const backupInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showNotice = (message: string, tone: 'success' | 'error') => {
    window.clearTimeout(toastTimerRef.current);
    const id = Date.now() + Math.random();
    setStatusNotice({ message, tone, id });
    toastTimerRef.current = window.setTimeout(
      () => setStatusNotice(null),
      tone === 'error' ? 5500 : 4000
    );
  };

  useEffect(() => {
    if (navigator.storage?.estimate) {
      navigator.storage
        .estimate()
        .then((est) =>
          setStorageInfo({ usage: est.usage, quota: est.quota })
        )
        .catch(() => undefined);
    }
  }, [books.length, highlights.length]);

  const handleExportBackup = async () => {
    setBackupBusy('export');
    setBackupError(null);
    try {
      const payload = await exportBackup(settings);
      const filename = `imthereader-backup-${getLocalDateKey()}.json`;
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      showNotice(
        `Backup exported (${payload.books.length} book${payload.books.length === 1 ? '' : 's'}) to ${filename}. Actual book files are never included.`,
        'success'
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to export backup.';
      setBackupError(msg);
      showNotice(msg, 'error');
    } finally {
      setBackupBusy(null);
    }
  };

  const handleBackupFileSelected = async (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setBackupBusy('preview');
    setBackupError(null);
    setRestoreSummary(null);
    try {
      const rawText = await file.text();
      const analysis = await previewBackupImport(rawText, settings);
      const defaults: Record<string, ProgressConflictChoice> = {};
      for (const match of analysis.matched) {
        if (match.hasProgressConflict) {
          defaults[match.localBook.id] = 'keep_local';
        }
      }
      setRestoreAnalysis(analysis);
      setConflictChoices(defaults);
      setRestorePreferencesChoice(true);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not read or validate backup file.';
      setRestoreAnalysis(null);
      setBackupError(msg);
      showNotice(msg, 'error');
    } finally {
      setBackupBusy(null);
    }
  };

  const handleConfirmRestore = async () => {
    if (!restoreAnalysis) return;
    setBackupBusy('restore');
    setBackupError(null);
    try {
      const summary = await applyBackupRestore({
        analysis: restoreAnalysis,
        conflictChoices,
        restorePreferences: restorePreferencesChoice,
        applyPreferences: restorePreferences,
      });
      setRestoreSummary(summary);
      setRestoreAnalysis(null);
      showNotice(
        `Restore complete: ${summary.restoredBooksCount} book${summary.restoredBooksCount === 1 ? '' : 's'}, ${summary.restoredBookmarksCount} bookmark${summary.restoredBookmarksCount === 1 ? '' : 's'}, ${summary.restoredHighlightsCount} highlight${summary.restoredHighlightsCount === 1 ? '' : 's'}.`,
        'success'
      );
    } catch (err) {
      const msg =
        (err instanceof DOMException && err.name === 'QuotaExceededError') ||
        (err instanceof Error && /quota/i.test(err.name + err.message))
          ? 'Local browser storage quota exceeded while restoring backup. Free space before trying again.'
          : err instanceof Error
          ? err.message
          : 'Failed to apply backup restore.';
      setBackupError(msg);
      showNotice(msg, 'error');
    } finally {
      setBackupBusy(null);
    }
  };

  const handleClear = async () => {
    await clearLibrary();
    setConfirmClear(false);
    setRestoreAnalysis(null);
    setRestoreSummary(null);
    setBackupError(null);
    showNotice('Local library cleared.', 'success');
  };

  const r = settings.reader;

  return (
    <div className="page-container space-y-10 max-w-5xl mx-auto">
      <header className="border-b border-[var(--site-border)] pb-5">
        <h1 className="font-editorial text-2xl sm:text-3xl font-semibold tracking-tight">
          Settings
        </h1>
        <p className="mt-1 text-sm text-[var(--site-charcoal)]">
          Tailor the website appearance separately from your reading sheet, fine-tune
          typography, and manage your local IndexedDB library.
        </p>
      </header>

      {statusNotice && (
        <div
          key={statusNotice.id}
          role="status"
          aria-live="polite"
          data-settings-toast="true"
          data-toast-tone={statusNotice.tone}
          className={`fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] md:bottom-5 left-1/2 -translate-x-1/2 z-50 w-[min(calc(100vw-24px),540px)] rounded-2xl sm:rounded-full border px-4 py-2.5 text-xs font-medium shadow-xl flex items-center gap-2.5 ${
            statusNotice.tone === 'error'
              ? 'border-red-500/50 bg-[var(--site-elevated)] text-red-700 dark:text-red-300'
              : 'border-[var(--site-terracotta)]/50 bg-[var(--site-elevated)] text-[var(--site-ink)]'
          }`}
        >
          {statusNotice.tone === 'error' ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-600" />
          ) : (
            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--site-terracotta-strong)]" />
          )}
          <span className="flex-1 min-w-0 break-words leading-snug">
            {statusNotice.message}
          </span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-[11px] font-medium underline shrink-0 min-h-[32px] px-1"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Website Appearance (Independent of Reading Page Theme) */}
      <section className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-4">
        <div>
          <h2 className="font-editorial text-xl font-semibold">
            Website Appearance
          </h2>
          <p className="mt-1 text-xs text-[var(--site-muted)]">
            Controls the library, navigation, and dashboard independently from
            your reading-page theme.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {(
            [
              ['cream', 'Warm Cream', Sun, 'Editorial parchment shell'],
              ['dark', 'Ink Dark', Moon, 'Low-glare charcoal shell'],
              ['system', 'Match System', Monitor, 'Follows OS preference'],
            ] as Array<
              [
                WebsiteAppearance,
                string,
                React.ComponentType<{ className?: string }>,
                string,
              ]
            >
          ).map(([id, label, Icon, desc]) => {
            const active = settings.websiteAppearance === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setWebsiteAppearance(id)}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  active
                    ? 'border-[var(--site-terracotta-strong)] bg-[var(--site-elevated)]'
                    : 'border-[var(--site-border)] hover:bg-[var(--site-hover)]'
                }`}
              >
                <div className="flex items-center justify-between">
                  <Icon className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
                  {active && (
                    <Check className="h-4 w-4 text-[var(--site-terracotta-strong)]" />
                  )}
                </div>
                <p className="mt-2 text-sm font-semibold">{label}</p>
                <p className="text-xs text-[var(--site-muted)]">{desc}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Dedicated Reading Page Themes + Live Specimen */}
      <section className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="font-editorial text-xl font-semibold">
              Reading Page Themes
            </h2>
            <p className="mt-1 text-xs text-[var(--site-muted)]">
              Applies exclusively to the reading page, toolbars, and highlight
              palette.
            </p>
          </div>
          <button
            type="button"
            onClick={resetReaderDefaults}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--site-charcoal)] hover:text-[var(--site-ink)] min-h-[44px] sm:min-h-0 self-start sm:self-auto"
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reset reader defaults
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {READING_THEME_ORDER.map((id) => {
            const theme = READING_THEMES[id];
            const active = r.readingTheme === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => updateReaderSettings({ readingTheme: id })}
                style={{
                  backgroundColor: theme.background,
                  color: theme.primaryText,
                  borderColor: active
                    ? theme.accentColor
                    : theme.borderColor,
                }}
                className="rounded-xl border-2 p-4 text-left transition-transform hover:scale-[1.01]"
              >
                <div className="flex items-center justify-between">
                  <span className="font-editorial text-lg font-semibold">
                    Aa
                  </span>
                  {active && (
                    <Check
                      className="h-4 w-4"
                      style={{ color: theme.accentColor }}
                    />
                  )}
                </div>
                <p className="mt-2 text-sm font-semibold">{theme.name}</p>
                <p className="text-[11px] opacity-75 line-clamp-1">
                  {theme.description}
                </p>
              </button>
            );
          })}
        </div>

        {/* Live Reading Specimen */}
        <div
          style={{
            backgroundColor: readingThemeTokens.background,
            color: readingThemeTokens.primaryText,
            borderColor: readingThemeTokens.borderColor,
            fontFamily: getFontCss(r.fontFamily),
            fontSize: `${r.fontSize}px`,
            lineHeight: r.lineHeight,
            letterSpacing: `${r.letterSpacing}em`,
            textAlign: r.textAlign,
          }}
          className="min-w-0 max-w-full overflow-hidden break-words [overflow-wrap:anywhere] rounded-2xl border p-6 sm:p-8 transition-colors"
        >
          <p
            style={{ color: readingThemeTokens.secondaryText }}
            className="font-sans-ui text-[11px] font-semibold uppercase tracking-[0.16em] mb-2"
          >
            Live Page Preview · {readingThemeTokens.name}
          </p>
          <p style={{ marginBottom: `${r.paragraphSpacing}em` }}>
            Books must be read as deliberately and reservedly as they were
            written.{' '}
            <mark
              style={(() => {
                const firstStyle = settings.highlightStyles[0];
                const vis = firstStyle
                  ? resolveCustomColorVisuals(
                      firstStyle.color,
                      firstStyle.label,
                      readingThemeTokens
                    )
                  : readingThemeTokens.highlightColors.terracotta;
                return {
                  backgroundColor: vis.bg,
                  color: vis.text,
                  borderBottom: `2px solid ${vis.border}`,
                  borderRadius: '2px',
                };
              })()}
              className="px-0.5"
            >
              A calm page invites unhurried attention
            </mark>
            , letting ideas settle cleanly in memory.
          </p>
          <p className="m-0">
            Notice how adjusting typography or switching themes updates this
            specimen immediately without altering your outer website mode.
          </p>
        </div>

        {/* Typography Controls */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2 border-t border-[var(--site-border)] min-w-0">
          <div className="space-y-3 min-w-0">
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-[var(--site-charcoal)]">
                Reading Typeface
              </span>
              <select
                value={r.fontFamily}
                onChange={(e) =>
                  updateReaderSettings({
                    fontFamily: e.target.value as typeof r.fontFamily,
                  })
                }
                className="w-full min-w-0 max-w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
              >
                {FONT_FAMILY_OPTIONS.map((f) => (
                  <option
                    key={f.id}
                    value={f.id}
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    {f.label} — {f.sample}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span>Font Size</span>
                <span className="tabular-nums">{r.fontSize}px</span>
              </div>
              <input
                type="range"
                min={14}
                max={28}
                step={1}
                value={r.fontSize}
                onChange={(e) =>
                  updateReaderSettings({ fontSize: Number(e.target.value) })
                }
                className="w-full accent-[#C4867B]"
              />
            </label>

            <label className="block space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span>Line Height</span>
                <span className="tabular-nums">{r.lineHeight.toFixed(2)}</span>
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
          </div>

          <div className="space-y-3 min-w-0">
            <label className="block space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span>Letter Spacing</span>
                <span className="tabular-nums">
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

            <label className="block space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span>Paragraph Spacing</span>
                <span className="tabular-nums">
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

            <div className="grid grid-cols-2 gap-3 pt-1">
              <label className="block space-y-1.5 text-xs">
                <span>Column Width</span>
                <select
                  value={r.columnWidth}
                  onChange={(e) =>
                    updateReaderSettings({
                      columnWidth: e.target.value as ColumnWidthId,
                    })
                  }
                  className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
                >
                  {(Object.keys(COLUMN_WIDTH_MAP) as ColumnWidthId[]).map(
                    (col) => (
                      <option
                        key={col}
                        value={col}
                        className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                      >
                        {COLUMN_WIDTH_MAP[col].label}
                      </option>
                    )
                  )}
                </select>
              </label>

              <label className="block space-y-1.5 text-xs">
                <span>Alignment</span>
                <select
                  value={r.textAlign}
                  onChange={(e) =>
                    updateReaderSettings({
                      textAlign: e.target.value as 'left' | 'justify',
                    })
                  }
                  className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
                >
                  <option
                    value="left"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Left
                  </option>
                  <option
                    value="justify"
                    className="bg-[var(--site-surface)] text-[var(--site-ink)]"
                  >
                    Justify
                  </option>
                </select>
              </label>
            </div>
          </div>
        </div>
      </section>

      {/* Customizable Highlight Colors & Purpose Labels */}
      <HighlightStylesSection
        styles={settings.highlightStyles}
        readingThemeTokens={readingThemeTokens}
        onChange={setHighlightStyles}
        onResetDefaults={resetHighlightStyles}
      />

      {/* Reading Preferences & Accessibility */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-4">
          <h2 className="font-editorial text-xl font-semibold">
            Reading Preferences
          </h2>

          <label className="block space-y-1.5 text-xs">
            <span className="text-[var(--site-charcoal)]">Display Name</span>
            <input
              type="text"
              value={settings.readerName}
              onChange={(e) => updateSettings({ readerName: e.target.value })}
              placeholder="Reader"
              className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5 text-xs">
              <span>Daily Goal (min)</span>
              <input
                type="number"
                min={5}
                max={360}
                value={settings.goals.dailyMinutes}
                onChange={(e) =>
                  updateGoals({
                    dailyMinutes: Math.max(5, Number(e.target.value) || 20),
                  })
                }
                className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span>Yearly Books</span>
              <input
                type="number"
                min={1}
                max={365}
                value={settings.goals.yearlyBooks}
                onChange={(e) =>
                  updateGoals({
                    yearlyBooks: Math.max(1, Number(e.target.value) || 12),
                  })
                }
                className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] px-3 py-2 text-base sm:text-sm"
              />
            </label>
          </div>

          <label className="flex items-center justify-between gap-3 text-sm cursor-pointer pt-1 min-h-[40px]">
            <span>Auto-hide toolbars when reading</span>
            <input
              type="checkbox"
              checked={r.autoHideToolbar}
              onChange={(e) =>
                updateReaderSettings({ autoHideToolbar: e.target.checked })
              }
              className="h-4 w-4 accent-[#C4867B] shrink-0"
            />
          </label>
        </div>

        <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-4">
          <h2 className="font-editorial text-xl font-semibold">
            Accessibility
          </h2>

          <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
            <div>
              <p className="font-medium">Reduce motion</p>
              <p className="text-xs text-[var(--site-muted)]">
                Minimize transitions across pages and panels
              </p>
            </div>
            <input
              type="checkbox"
              checked={settings.accessibility.reducedMotion}
              onChange={(e) =>
                updateAccessibility({ reducedMotion: e.target.checked })
              }
              className="h-4 w-4 accent-[#C4867B]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
            <div>
              <p className="font-medium">High-contrast focus rings</p>
              <p className="text-xs text-[var(--site-muted)]">
                Stronger keyboard outline indicators
              </p>
            </div>
            <input
              type="checkbox"
              checked={settings.accessibility.highContrastFocus}
              onChange={(e) =>
                updateAccessibility({ highContrastFocus: e.target.checked })
              }
              className="h-4 w-4 accent-[#C4867B]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
            <div>
              <p className="font-medium">Announce page turns</p>
              <p className="text-xs text-[var(--site-muted)]">
                Speak progress updates to screen readers
              </p>
            </div>
            <input
              type="checkbox"
              checked={settings.accessibility.announcePageChanges}
              onChange={(e) =>
                updateAccessibility({ announcePageChanges: e.target.checked })
              }
              className="h-4 w-4 accent-[#C4867B]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 text-sm cursor-pointer">
            <div>
              <p className="font-medium">Larger touch targets</p>
              <p className="text-xs text-[var(--site-muted)]">
                Expand interactive controls and buttons to at least 44px for easier tapping
              </p>
            </div>
            <input
              type="checkbox"
              data-testid="larger-touch-targets-toggle"
              checked={settings.accessibility.largerTouchTargets}
              onChange={(e) =>
                updateAccessibility({ largerTouchTargets: e.target.checked })
              }
              className="h-4 w-4 accent-[#C4867B]"
            />
          </label>
        </div>
      </section>

      {/* Encrypted Metadata Sync & Paired Devices */}
      <SyncDevicesSection onNotify={showNotice} />

      {/* Backup & Restore */}
      <section
        aria-labelledby="backup-restore-heading"
        className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-5 min-w-0"
      >
        <div className="min-w-0">
          <h2
            id="backup-restore-heading"
            className="font-editorial text-xl font-semibold inline-flex items-center gap-2"
          >
            <FileJson className="h-5 w-5 shrink-0 text-[var(--site-terracotta-strong)]" />
            Backup & Restore
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--site-charcoal)]">
            Your backup contains reading metadata, bookmarks, highlights, notes
            and preferences. It does not contain your actual ebook files.
          </p>
          <p className="mt-1 text-xs text-[var(--site-muted)]">
            Custom highlight styles and purpose labels are preserved with your
            preferences and highlight metadata.
          </p>
          <p className="mt-1 text-xs text-[var(--site-muted)]">
            Backup restoration updates this device locally and does not
            automatically generate sync operations.
          </p>
          <p className="mt-1 text-xs text-[var(--site-muted)]">
            Exported backup files stay strictly on your device and never leave
            your browser, but because they contain your personal reading history
            and notes, store them privately.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Export Backup */}
          <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-4 flex flex-col justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">Export Backup</h3>
              <p className="mt-1 text-xs leading-relaxed text-[var(--site-muted)]">
                Back up your personal library information, reading progress,
                bookmarks and reading settings. Your actual book files are never
                included.
              </p>
            </div>
            <div>
              <button
                type="button"
                data-testid="export-backup-btn"
                onClick={handleExportBackup}
                disabled={backupBusy !== null}
                className="w-full sm:w-auto justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:bg-[var(--site-hover)] disabled:opacity-50"
              >
                <Download className="h-4 w-4 shrink-0" />
                <span>
                  {backupBusy === 'export' ? 'Preparing Backup…' : 'Export Backup'}
                </span>
              </button>
            </div>
          </div>

          {/* Restore Backup */}
          <div className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-4 flex flex-col justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">Restore Backup</h3>
              <p className="mt-1 text-xs leading-relaxed text-[var(--site-muted)]">
                Restore your saved reading information when the matching books
                are available in your library.
              </p>
            </div>
            <div>
              <input
                ref={backupInputRef}
                type="file"
                accept=".json,application/json"
                data-testid="import-backup-input"
                onChange={handleBackupFileSelected}
                className="hidden"
              />
              <button
                type="button"
                data-testid="import-backup-btn"
                onClick={() => backupInputRef.current?.click()}
                disabled={backupBusy !== null}
                className="w-full sm:w-auto justify-center inline-flex items-center gap-2 rounded-xl border border-[var(--site-terracotta)]/50 bg-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:bg-[var(--site-hover)] disabled:opacity-50"
              >
                <Upload className="h-4 w-4 shrink-0" />
                <span>
                  {backupBusy === 'preview' ? 'Inspecting Backup…' : 'Import Backup'}
                </span>
              </button>
            </div>
          </div>
        </div>

        {backupError && (
          <div
            role="alert"
            data-testid="backup-error"
            className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-xs text-red-700 dark:text-red-300 flex items-start gap-2.5"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold">Backup validation failed</p>
              <p>{backupError}</p>
            </div>
          </div>
        )}

        {restoreAnalysis && (
          <div
            data-testid="restore-preview"
            className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-5 space-y-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--site-border)] pb-3">
              <div>
                <h3 className="text-sm font-semibold">Restore Preview</h3>
                <p className="text-xs text-[var(--site-muted)] mt-0.5">
                  Backup created{' '}
                  {new Date(restoreAnalysis.backup.createdAt).toLocaleString()} ·{' '}
                  {restoreAnalysis.backup.books.length +
                    restoreAnalysis.unsupportedEntries.length}{' '}
                  book(s) in backup · {restoreAnalysis.matched.length} matched ·{' '}
                  {restoreAnalysis.unavailable.length} unavailable
                  {restoreAnalysis.unsupportedEntries.length > 0
                    ? ` · ${restoreAnalysis.unsupportedEntries.length} unsupported skipped`
                    : ''}
                </p>
              </div>
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--site-surface)] px-2.5 py-1 text-[11px] font-medium border border-[var(--site-border)]">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--site-terracotta-strong)]" />
                SHA-256 verified matching
              </span>
            </div>

            {restoreAnalysis.matched.length > 0 && (
              <div className="space-y-2.5" data-testid="matched-restore-books">
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--site-muted)]">
                  Ready to Restore ({restoreAnalysis.matched.length})
                </p>
                {restoreAnalysis.matched.map((match) => {
                  const choice =
                    conflictChoices[match.localBook.id] ?? 'keep_local';
                  return (
                    <div
                      key={match.localBook.id}
                      data-testid={`matched-book-${match.localBook.id}`}
                      className="rounded-lg border border-[var(--site-border)] bg-[var(--site-surface)] p-3.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">
                            {match.localBook.title}
                          </p>
                          <p className="text-[11px] text-[var(--site-muted)]">
                            {match.localBook.author} ·{' '}
                            {match.localBook.format.toUpperCase()} · SHA-256{' '}
                            <code className="font-mono">
                              {match.verifiedSha256.slice(0, 12)}…
                            </code>
                          </p>
                        </div>
                        <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 rounded-full px-2.5 py-0.5 border border-emerald-500/20">
                          Matched ({match.backupEntry.progress.percentage}% saved)
                        </span>
                      </div>

                      <p className="text-[11px] text-[var(--site-muted)]">
                        Bookmarks to add: {match.newBookmarks.length}
                        {match.duplicateBookmarksCount > 0
                          ? ` (${match.duplicateBookmarksCount} already saved)`
                          : ''}{' '}
                        · Highlights to add: {match.newHighlights.length}
                        {match.duplicateHighlightsCount > 0
                          ? ` (${match.duplicateHighlightsCount} already saved)`
                          : ''}{' '}
                        · Personal notes:{' '}
                        {match.addsPersonalNotes ? 'Will merge' : 'No new notes'}{' '}
                        · Sessions to merge: {match.sessionsToMerge.length}
                      </p>

                      {match.hasProgressConflict && (
                        <div
                          data-testid={`progress-conflict-${match.localBook.id}`}
                          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 space-y-2 text-[11px]"
                        >
                          <p className="font-medium text-amber-900 dark:text-amber-200">
                            Newer local progress detected (Local:{' '}
                            {match.localBook.progress.percentage}% vs Backup:{' '}
                            {match.backupEntry.progress.percentage}%). Choose how
                            to resolve:
                          </p>
                          <div className="flex flex-wrap gap-3">
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="radio"
                                name={`conflict-${match.localBook.id}`}
                                checked={choice === 'keep_local'}
                                onChange={() =>
                                  setConflictChoices((prev) => ({
                                    ...prev,
                                    [match.localBook.id]: 'keep_local',
                                  }))
                                }
                              />
                              <span>
                                Keep newer local position (
                                {match.localBook.progress.percentage}%)
                              </span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="radio"
                                name={`conflict-${match.localBook.id}`}
                                checked={choice === 'use_backup'}
                                onChange={() =>
                                  setConflictChoices((prev) => ({
                                    ...prev,
                                    [match.localBook.id]: 'use_backup',
                                  }))
                                }
                              />
                              <span>
                                Use older backup position (
                                {match.backupEntry.progress.percentage}%)
                              </span>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {restoreAnalysis.unavailable.length > 0 && (
              <div
                className="space-y-2"
                data-testid="unavailable-restore-books"
              >
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--site-muted)]">
                  Unavailable Locally ({restoreAnalysis.unavailable.length})
                </p>
                {restoreAnalysis.unavailable.map((item) => (
                  <div
                    key={`${item.backupEntry.identity.bookId}-${item.backupEntry.identity.sha256}`}
                    className="rounded-lg border border-[var(--site-border)] bg-[var(--site-surface)] p-3 text-xs space-y-1"
                  >
                    <p className="font-semibold">
                      {item.backupEntry.identity.title}{' '}
                      <span className="font-normal text-[var(--site-muted)]">
                        ({item.backupEntry.identity.format.toUpperCase()} · SHA-256{' '}
                        {item.backupEntry.identity.sha256.slice(0, 12)}…)
                      </span>
                    </p>
                    <p className="text-[11px] text-[var(--site-muted)]">
                      {item.ambiguousLegacyMatch
                        ? 'Multiple books with this title exist locally and the backup lacks a SHA-256 fingerprint, so this entry was skipped to avoid mis-matching.'
                        : item.sameTitleMismatch
                        ? 'A book with this title exists in My Library, but its SHA-256 file fingerprint does not match. Import the exact original ebook file to restore its reading state.'
                        : 'Original ebook file is not in My Library. Import the original ebook locally first before its reading position, bookmarks, and highlights can be restored.'}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {restoreAnalysis.unsupportedEntries.length > 0 && (
              <div
                className="space-y-2"
                data-testid="unsupported-restore-books"
              >
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--site-muted)]">
                  Unsupported Legacy Entries ({restoreAnalysis.unsupportedEntries.length} skipped)
                </p>
                {restoreAnalysis.unsupportedEntries.map((item, idx) => (
                  <div
                    key={`${item.format}-${item.title}-${idx}`}
                    className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs space-y-1"
                  >
                    <p className="font-semibold">
                      {item.title}{' '}
                      <span className="font-normal text-[var(--site-muted)]">
                        ({item.format.toUpperCase()})
                      </span>
                    </p>
                    <p className="text-[11px] text-[var(--site-muted)]">
                      {item.reason}
                    </p>
                  </div>
                ))}
              </div>
            )}

            <label className="flex items-center gap-2.5 text-xs cursor-pointer pt-1">
              <input
                type="checkbox"
                data-testid="restore-preferences-checkbox"
                checked={restorePreferencesChoice}
                onChange={(e) => setRestorePreferencesChoice(e.target.checked)}
                className="h-4 w-4 accent-[var(--site-terracotta)]"
              />
              <span>
                Restore reading preferences (website theme, reading theme,
                typography, goals, and accessibility)
              </span>
            </label>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-[var(--site-border)]">
              <button
                type="button"
                onClick={() => setRestoreAnalysis(null)}
                disabled={backupBusy === 'restore'}
                className="w-full sm:w-auto justify-center inline-flex items-center rounded-xl border border-[var(--site-border)] px-4 py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium hover:bg-[var(--site-hover)]"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-restore-btn"
                onClick={handleConfirmRestore}
                disabled={
                  backupBusy === 'restore' ||
                  (restoreAnalysis.matched.length === 0 &&
                    !restorePreferencesChoice)
                }
                className="w-full sm:w-auto justify-center inline-flex items-center rounded-xl bg-[var(--site-ink)] px-4 py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium text-[var(--site-surface)] hover:opacity-90 disabled:opacity-50"
              >
                {backupBusy === 'restore'
                  ? 'Restoring Metadata…'
                  : 'Confirm Restore'}
              </button>
            </div>
          </div>
        )}

        {restoreSummary && (
          <div
            data-testid="restore-summary"
            className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 text-xs space-y-1.5"
          >
            <p className="font-semibold text-emerald-800 dark:text-emerald-200 inline-flex items-center gap-1.5">
              <Check className="h-4 w-4" />
              Restoration Summary
            </p>
            <p className="text-[var(--site-charcoal)]">
              Matched books updated: {restoreSummary.restoredBooksCount} ·
              Bookmarks added: {restoreSummary.restoredBookmarksCount} ·
              Highlights restored: {restoreSummary.restoredHighlightsCount} ·
              Notes restored: {restoreSummary.restoredNotesCount} ·
              Reading sessions merged: {restoreSummary.restoredSessionsCount}
            </p>
            <p className="text-[11px] text-[var(--site-muted)]">
              Preferences:{' '}
              {restoreSummary.preferencesRestored ? 'Restored' : 'Kept current'}
              {restoreSummary.keptLocalProgressCount > 0
                ? ` · Kept newer local progress on ${restoreSummary.keptLocalProgressCount} book(s)`
                : ''}
              {restoreSummary.overwroteProgressCount > 0
                ? ` · Applied older backup progress on ${restoreSummary.overwroteProgressCount} book(s)`
                : ''}
              {restoreSummary.unavailableBooks.length > 0
                ? ` · ${restoreSummary.unavailableBooks.length} unavailable book(s) skipped safely`
                : ''}
              {restoreSummary.unsupportedEntries.length > 0
                ? ` · ${restoreSummary.unsupportedEntries.length} unsupported legacy book(s) skipped safely`
                : ''}
            </p>
          </div>
        )}
      </section>

      {/* Import & Local Storage Management */}
      <section className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-5 min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-4 min-w-0">
          <div className="min-w-0 flex-1">
            <h2 className="font-editorial text-xl font-semibold inline-flex items-center gap-2">
              <Database className="h-5 w-5 shrink-0 text-[var(--site-terracotta-strong)]" />
              Local Storage & Privacy
            </h2>
            <p className="mt-1 text-xs text-[var(--site-muted)]">
              All books, covers, progress, highlights, and notes remain stored
              locally in IndexedDB and never leave your browser.
            </p>
          </div>
          {storageInfo.usage !== undefined && (
            <span className="text-xs font-medium rounded-lg bg-[var(--site-bg)] px-3 py-1.5 border border-[var(--site-border)] shrink-0">
              {formatBytes(storageInfo.usage)} used
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="rounded-xl bg-[var(--site-bg)] p-3.5 border border-[var(--site-border)]">
            <p className="text-[var(--site-muted)]">Books</p>
            <p className="mt-1 font-editorial text-xl font-semibold">
              {books.length}
            </p>
          </div>
          <div className="rounded-xl bg-[var(--site-bg)] p-3.5 border border-[var(--site-border)]">
            <p className="text-[var(--site-muted)]">Highlights</p>
            <p className="mt-1 font-editorial text-xl font-semibold">
              {highlights.length}
            </p>
          </div>
          <div className="rounded-xl bg-[var(--site-bg)] p-3.5 border border-[var(--site-border)]">
            <p className="text-[var(--site-muted)]">Bookmarks</p>
            <p className="mt-1 font-editorial text-xl font-semibold">
              {bookmarks.length}
            </p>
          </div>
          <div className="rounded-xl bg-[var(--site-bg)] p-3.5 border border-[var(--site-border)]">
            <p className="text-[var(--site-muted)]">Sessions</p>
            <p className="mt-1 font-editorial text-xl font-semibold">
              {sessions.length}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 pt-2 min-w-0">
          {!confirmClear ? (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="inline-flex items-center gap-2 rounded-xl px-4 py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium text-[var(--site-orange)] hover:bg-[var(--site-orange)]/10"
            >
              <Trash2 className="h-4 w-4 shrink-0" />
              Clear All Library Data
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2 max-w-full rounded-xl border border-[var(--site-orange)]/40 bg-[var(--site-orange)]/10 px-3 py-2 text-xs">
              <span>Remove all local books and notes?</span>
              <button
                type="button"
                onClick={() => void handleClear()}
                className="rounded-lg bg-[var(--site-orange)] px-3 py-1 font-medium text-white"
              >
                Clear Everything
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="px-2 py-1 font-medium"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
