import type { AppSettings, HighlightStyle } from '../types';
import { DEVICE_LOCAL_PREF_KEYS } from '../types/sync';

export const PREF_JOURNAL_STORAGE_KEY = 'imthereader:settings-sync-journal:v1';

export type PrefJournalEntryInput =
  | {
      kind: 'preference';
      fieldKey: string;
      value: unknown;
    }
  | {
      kind: 'highlight_style';
      styleId: string;
      action: 'upsert' | 'delete';
      style?: HighlightStyle;
    };

export type PrefJournalEntry = PrefJournalEntryInput & {
  id: string;
  timestamp: number;
};

export interface SyncKeyValueStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

function getDefaultStorage(): SyncKeyValueStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : null;
  } catch {
    return null;
  }
}

export function isSyncablePrefField(fieldKey: string): boolean {
  const root = fieldKey.split('.')[0];
  return !DEVICE_LOCAL_PREF_KEYS.has(root) && root !== 'highlightStyles';
}

export function readPrefJournal(
  storage: SyncKeyValueStorage | null = getDefaultStorage()
): PrefJournalEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(PREF_JOURNAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PrefJournalEntry[]) : [];
  } catch {
    return [];
  }
}

export function writePrefJournal(
  entries: PrefJournalEntry[],
  storage: SyncKeyValueStorage | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    if (entries.length === 0) {
      if (storage.removeItem) storage.removeItem(PREF_JOURNAL_STORAGE_KEY);
      else storage.setItem(PREF_JOURNAL_STORAGE_KEY, '[]');
      return;
    }
    storage.setItem(PREF_JOURNAL_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore quota failures on lightweight preference journal
  }
}

/**
 * Appends preference/style changes durably into the localStorage recovery journal.
 * Coalesces repeated updates to the same fieldKey or styleId while preserving order.
 */
export function appendPrefJournalEntries(
  incoming: PrefJournalEntryInput[],
  now = Date.now(),
  storage: SyncKeyValueStorage | null = getDefaultStorage()
): void {
  if (!storage || incoming.length === 0) return;
  const current = readPrefJournal(storage);

  for (const raw of incoming) {
    if (raw.kind === 'preference' && !isSyncablePrefField(raw.fieldKey)) {
      continue;
    }
    const entry: PrefJournalEntry =
      raw.kind === 'preference'
        ? {
            id: `pj-${crypto.randomUUID()}`,
            kind: 'preference',
            fieldKey: raw.fieldKey,
            value: raw.value,
            timestamp: now,
          }
        : {
            id: `pj-${crypto.randomUUID()}`,
            kind: 'highlight_style',
            styleId: raw.styleId,
            action: raw.action,
            ...(raw.style ? { style: raw.style } : {}),
            timestamp: now,
          };

    const existingIdx = current.findIndex((item) => {
      if (entry.kind === 'preference' && item.kind === 'preference') {
        return item.fieldKey === entry.fieldKey;
      }
      if (entry.kind === 'highlight_style' && item.kind === 'highlight_style') {
        return item.styleId === entry.styleId;
      }
      return false;
    });

    if (existingIdx >= 0) {
      current[existingIdx] = entry;
    } else {
      current.push(entry);
    }
  }

  writePrefJournal(current, storage);
}

/**
 * Removes only the specific journal entries whose corresponding outbox items
 * have committed inside IndexedDB.
 */
export function removePrefJournalEntriesById(
  ids: Iterable<string>,
  storage: SyncKeyValueStorage | null = getDefaultStorage()
): void {
  if (!storage) return;
  const idSet = new Set(ids);
  if (idSet.size === 0) return;
  const remaining = readPrefJournal(storage).filter((entry) => !idSet.has(entry.id));
  writePrefJournal(remaining, storage);
}

/**
 * Computes field-level syncable preference diffs between two AppSettings snapshots.
 * Explicitly excludes device-local `libraryView` and `accessibility`.
 */
export function diffSyncableSettings(
  prev: AppSettings,
  next: AppSettings
): PrefJournalEntryInput[] {
  const out: PrefJournalEntryInput[] = [];

  if (prev.readerName !== next.readerName) {
    out.push({ kind: 'preference', fieldKey: 'readerName', value: next.readerName });
  }
  if (prev.websiteAppearance !== next.websiteAppearance) {
    out.push({
      kind: 'preference',
      fieldKey: 'websiteAppearance',
      value: next.websiteAppearance,
    });
  }

  for (const key of Object.keys(next.reader) as Array<keyof AppSettings['reader']>) {
    if (prev.reader[key] !== next.reader[key]) {
      out.push({
        kind: 'preference',
        fieldKey: `reader.${key}`,
        value: next.reader[key],
      });
    }
  }

  for (const key of Object.keys(next.goals) as Array<keyof AppSettings['goals']>) {
    if (prev.goals[key] !== next.goals[key]) {
      out.push({
        kind: 'preference',
        fieldKey: `goals.${key}`,
        value: next.goals[key],
      });
    }
  }

  const prevStyles = new Map(prev.highlightStyles.map((s) => [s.id, s]));
  const nextStyles = new Map(next.highlightStyles.map((s) => [s.id, s]));

  for (const [id, style] of nextStyles.entries()) {
    const old = prevStyles.get(id);
    if (
      !old ||
      old.label !== style.label ||
      old.color !== style.color ||
      old.scope !== style.scope
    ) {
      out.push({
        kind: 'highlight_style',
        styleId: id,
        action: 'upsert',
        style: { ...style },
      });
    }
  }
  for (const id of prevStyles.keys()) {
    if (!nextStyles.has(id)) {
      out.push({
        kind: 'highlight_style',
        styleId: id,
        action: 'delete',
      });
    }
  }

  return out;
}

export function applySyncablePrefField(
  settings: AppSettings,
  fieldKey: string,
  value: unknown
): AppSettings {
  if (!isSyncablePrefField(fieldKey)) return settings;

  if (fieldKey === 'readerName' && typeof value === 'string') {
    return { ...settings, readerName: value };
  }
  if (
    fieldKey === 'websiteAppearance' &&
    (value === 'cream' || value === 'dark' || value === 'system')
  ) {
    return { ...settings, websiteAppearance: value };
  }
  if (fieldKey.startsWith('reader.')) {
    const subKey = fieldKey.slice('reader.'.length) as keyof AppSettings['reader'];
    if (subKey in settings.reader) {
      return {
        ...settings,
        reader: {
          ...settings.reader,
          [subKey]: value as never,
        },
      };
    }
  }
  if (fieldKey.startsWith('goals.')) {
    const subKey = fieldKey.slice('goals.'.length) as keyof AppSettings['goals'];
    if (
      (subKey === 'dailyMinutes' || subKey === 'yearlyBooks') &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0
    ) {
      return {
        ...settings,
        goals: {
          ...settings.goals,
          [subKey]: Math.round(value),
        },
      };
    }
  }
  return settings;
}
