import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AccessibilitySettings,
  AppSettings,
  HighlightStyle,
  ReaderSettings,
  ReadingGoals,
  ReadingThemeTokens,
  WebsiteAppearance,
} from '../types';
import { DEFAULT_HIGHLIGHT_STYLES } from '../books/highlightStyles';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_READER_SETTINGS,
  loadAppSettings,
  saveAppSettings,
} from '../storage/preferences';
import { READING_THEMES } from '../themes/readingThemes';
import { applyWebsiteDocumentAttributes } from '../themes/websiteTheme';
import {
  appendPrefJournalEntries,
  diffSyncableSettings,
} from '../sync/prefJournal';
import { notifyLocalSyncMutation } from '../sync/syncBridge';

interface ThemeContextValue {
  settings: AppSettings;
  resolvedSiteTheme: 'cream' | 'dark';
  readingThemeTokens: ReadingThemeTokens;
  updateSettings: (patch: Partial<AppSettings>) => void;
  updateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  updateAccessibility: (patch: Partial<AccessibilitySettings>) => void;
  updateGoals: (patch: Partial<ReadingGoals>) => void;
  setHighlightStyles: (styles: HighlightStyle[]) => void;
  resetHighlightStyles: () => void;
  setWebsiteAppearance: (appearance: WebsiteAppearance) => void;
  resetReaderDefaults: () => void;
  restorePreferences: (next: AppSettings) => void;
  restoreRemotePreferences: (next: AppSettings) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [settings, setSettings] = useState<AppSettings>(() => loadAppSettings());
  const skipJournalRef = useRef(true);
  const prevSettingsRef = useRef<AppSettings>(settings);
  const [resolvedSiteTheme, setResolvedSiteTheme] = useState<'cream' | 'dark'>(
    () =>
      applyWebsiteDocumentAttributes({
        appearance: settings.websiteAppearance,
        reducedMotion: settings.accessibility.reducedMotion,
        highContrastFocus: settings.accessibility.highContrastFocus,
        largerTouchTargets: settings.accessibility.largerTouchTargets,
      })
  );

  useEffect(() => {
    saveAppSettings(settings);
    if (skipJournalRef.current) {
      skipJournalRef.current = false;
    } else {
      const diffs = diffSyncableSettings(prevSettingsRef.current, settings);
      if (diffs.length > 0) {
        appendPrefJournalEntries(diffs);
        notifyLocalSyncMutation();
      }
    }
    prevSettingsRef.current = settings;
    const resolved = applyWebsiteDocumentAttributes({
      appearance: settings.websiteAppearance,
      reducedMotion: settings.accessibility.reducedMotion,
      highContrastFocus: settings.accessibility.highContrastFocus,
      largerTouchTargets: settings.accessibility.largerTouchTargets,
    });
    setResolvedSiteTheme(resolved);
  }, [settings]);

  useEffect(() => {
    if (settings.websiteAppearance !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      const resolved = applyWebsiteDocumentAttributes({
        appearance: 'system',
        reducedMotion: settings.accessibility.reducedMotion,
        highContrastFocus: settings.accessibility.highContrastFocus,
        largerTouchTargets: settings.accessibility.largerTouchTargets,
      });
      setResolvedSiteTheme(resolved);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [
    settings.websiteAppearance,
    settings.accessibility.reducedMotion,
    settings.accessibility.highContrastFocus,
    settings.accessibility.largerTouchTargets,
  ]);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const updateReaderSettings = useCallback((patch: Partial<ReaderSettings>) => {
    setSettings((prev) => ({
      ...prev,
      reader: { ...prev.reader, ...patch },
    }));
  }, []);

  const updateAccessibility = useCallback(
    (patch: Partial<AccessibilitySettings>) => {
      setSettings((prev) => ({
        ...prev,
        accessibility: { ...prev.accessibility, ...patch },
      }));
    },
    []
  );

  const updateGoals = useCallback((patch: Partial<ReadingGoals>) => {
    setSettings((prev) => ({
      ...prev,
      goals: { ...prev.goals, ...patch },
    }));
  }, []);

  const setHighlightStyles = useCallback((styles: HighlightStyle[]) => {
    setSettings((prev) => ({
      ...prev,
      highlightStyles: styles,
    }));
  }, []);

  const resetHighlightStyles = useCallback(() => {
    setSettings((prev) => ({
      ...prev,
      highlightStyles: DEFAULT_HIGHLIGHT_STYLES.map((s) => ({ ...s })),
    }));
  }, []);

  const setWebsiteAppearance = useCallback((appearance: WebsiteAppearance) => {
    setSettings((prev) => ({ ...prev, websiteAppearance: appearance }));
  }, []);

  const resetReaderDefaults = useCallback(() => {
    setSettings((prev) => ({
      ...prev,
      reader: { ...DEFAULT_READER_SETTINGS },
    }));
  }, []);

  const restorePreferences = useCallback((next: AppSettings) => {
    setSettings(next);
  }, []);

  /**
   * Remote sync apply path (`origin: 'remote'`): updates React state + localStorage
   * without writing to the sync journal, strictly preventing sync loops.
   */
  const restoreRemotePreferences = useCallback((next: AppSettings) => {
    skipJournalRef.current = true;
    setSettings(next);
  }, []);

  const readingThemeTokens = useMemo(
    () =>
      READING_THEMES[settings.reader.readingTheme] ??
      READING_THEMES[DEFAULT_APP_SETTINGS.reader.readingTheme],
    [settings.reader.readingTheme]
  );

  const contextValue = useMemo<ThemeContextValue>(
    () => ({
      settings,
      resolvedSiteTheme,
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
      restoreRemotePreferences,
    }),
    [
      settings,
      resolvedSiteTheme,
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
      restoreRemotePreferences,
    ]
  );

  return (
    <ThemeContext.Provider value={contextValue}>
      {children}
    </ThemeContext.Provider>
  );
};

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}
