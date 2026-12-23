import React, { useState } from 'react';
import { Check, Edit3, Palette, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type {
  HighlightScope,
  HighlightStyle,
  ReadingThemeTokens,
} from '../../types';
import {
  DEFAULT_HIGHLIGHT_STYLES,
  createHighlightStyleId,
  getScopeLabel,
  isValidHexColor,
  resolveCustomColorVisuals,
  sanitizeHexColor,
} from '../../books/highlightStyles';

const STARTER_STYLE_IDS = new Set(DEFAULT_HIGHLIGHT_STYLES.map((s) => s.id));

interface HighlightStylesSectionProps {
  styles: HighlightStyle[];
  readingThemeTokens: ReadingThemeTokens;
  onChange: (next: HighlightStyle[]) => void;
  onResetDefaults: () => void;
}

const SCOPE_OPTIONS: Array<{ value: HighlightScope; label: string }> = [
  { value: 'word', label: 'Word only' },
  { value: 'passage', label: 'Passage only' },
  { value: 'both', label: 'Words & passages' },
];

export const HighlightStylesSection: React.FC<HighlightStylesSectionProps> = ({
  styles,
  readingThemeTokens,
  onChange,
  onResetDefaults,
}) => {
  const [newLabel, setNewLabel] = useState('');
  const [newColor, setNewColor] = useState('#5DA9B8');
  const [newHexText, setNewHexText] = useState('#5DA9B8');
  const [newScope, setNewScope] = useState<HighlightScope>('both');
  const [createError, setCreateError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editColor, setEditColor] = useState('#C4867B');
  const [editHexText, setEditHexText] = useState('#C4867B');
  const [editScope, setEditScope] = useState<HighlightScope>('both');
  const [editError, setEditError] = useState<string | null>(null);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newLabel.trim().slice(0, 40);
    if (!trimmed) {
      setCreateError('Enter a purpose label (for example, Vocabulary or Citation).');
      return;
    }
    if (!isValidHexColor(newHexText)) {
      setCreateError('Enter a valid hex color such as #5DA9B8.');
      return;
    }
    const normalizedColor = sanitizeHexColor(newHexText, newColor);
    const created: HighlightStyle = {
      id: createHighlightStyleId(),
      label: trimmed,
      color: normalizedColor,
      scope: newScope,
    };
    onChange([...styles, created]);
    setNewLabel('');
    setNewColor('#5DA9B8');
    setNewHexText('#5DA9B8');
    setNewScope('both');
    setCreateError(null);
  };

  const startEdit = (style: HighlightStyle) => {
    setEditingId(style.id);
    setEditLabel(style.label);
    setEditColor(style.color);
    setEditHexText(style.color);
    setEditScope(style.scope);
    setEditError(null);
  };

  const saveEdit = () => {
    if (!editingId) return;
    const trimmed = editLabel.trim().slice(0, 40);
    if (!trimmed) {
      setEditError('Label cannot be empty.');
      return;
    }
    if (!isValidHexColor(editHexText)) {
      setEditError('Enter a valid hex color such as #C4867B.');
      return;
    }
    const normalizedColor = sanitizeHexColor(editHexText, editColor);
    onChange(
      styles.map((s) =>
        s.id === editingId
          ? { ...s, label: trimmed, color: normalizedColor, scope: editScope }
          : s
      )
    );
    setEditingId(null);
    setEditError(null);
  };

  const handleDelete = (id: string) => {
    onChange(styles.filter((s) => s.id !== id));
    if (editingId === id) {
      setEditingId(null);
      setEditError(null);
    }
  };

  const createPreview = resolveCustomColorVisuals(
    isValidHexColor(newHexText) ? newHexText : newColor,
    newLabel.trim() || 'Sample label',
    readingThemeTokens
  );

  return (
    <section
      aria-labelledby="highlight-styles-heading"
      data-testid="highlight-styles-section"
      className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-surface)] p-4 sm:p-6 space-y-5 min-w-0"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="highlight-styles-heading"
            className="font-editorial text-xl font-semibold inline-flex items-center gap-2"
          >
            <Palette className="h-5 w-5 shrink-0 text-[var(--site-terracotta-strong)]" />
            Highlight Styles
          </h2>
          <p className="mt-1 text-xs text-[var(--site-muted)]">
            Create custom colors and purpose labels for words, passages, or both.
            Existing saved highlights keep their captured color and label even if
            you edit or remove a style.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            onResetDefaults();
            setEditingId(null);
            setEditError(null);
          }}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--site-charcoal)] hover:text-[var(--site-ink)] min-h-[38px] self-start sm:self-auto shrink-0"
        >
          <RotateCcw className="h-3.5 w-3.5" /> Reset defaults
        </button>
      </div>

      {/* Existing styles list */}
      <div className="space-y-2.5" data-testid="highlight-styles-list">
        {styles.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--site-border-strong)] bg-[var(--site-bg)] p-4 text-xs text-[var(--site-muted)]">
            No custom highlight styles configured. Add one below, or reset to
            defaults. While empty, the reader toolbar falls back to built-in
            theme swatches.
          </div>
        ) : (
          styles.map((style) => {
            const preview = resolveCustomColorVisuals(
              style.color,
              style.label,
              readingThemeTokens
            );
            const isEditing = editingId === style.id;

            if (isEditing) {
              const editPreview = resolveCustomColorVisuals(
                isValidHexColor(editHexText) ? editHexText : editColor,
                editLabel.trim() || style.label,
                readingThemeTokens
              );
              return (
                <div
                  key={style.id}
                  data-testid={`highlight-style-editor-${style.id}`}
                  className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-4 space-y-3 min-w-0"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
                    <label className="block space-y-1 text-xs min-w-0">
                      <span className="font-medium text-[var(--site-charcoal)]">
                        Purpose label
                      </span>
                      <input
                        type="text"
                        maxLength={40}
                        value={editLabel}
                        onChange={(e) => {
                          setEditLabel(e.target.value);
                          setEditError(null);
                        }}
                        aria-label="Edit style label"
                        className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
                      />
                    </label>

                    <div className="space-y-1 text-xs min-w-0">
                      <label
                        htmlFor={`edit-color-${style.id}`}
                        className="font-medium text-[var(--site-charcoal)] block"
                      >
                        Color
                      </label>
                      <div className="flex items-center gap-2 min-w-0">
                        <input
                          id={`edit-color-${style.id}`}
                          type="color"
                          value={editColor}
                          onChange={(e) => {
                            const val = e.target.value.toUpperCase();
                            setEditColor(val);
                            setEditHexText(val);
                            setEditError(null);
                          }}
                          aria-label="Edit style color picker"
                          className="h-11 w-12 shrink-0 cursor-pointer rounded-lg border border-[var(--site-border-strong)] bg-transparent p-0.5"
                        />
                        <input
                          type="text"
                          value={editHexText}
                          maxLength={7}
                          onChange={(e) => {
                            const v = e.target.value;
                            setEditHexText(v);
                            if (isValidHexColor(v)) {
                              setEditColor(sanitizeHexColor(v));
                            }
                            setEditError(null);
                          }}
                          aria-label="Edit style hex color"
                          className="min-w-0 flex-1 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 font-mono text-sm uppercase"
                        />
                      </div>
                    </div>

                    <label className="block space-y-1 text-xs min-w-0">
                      <span className="font-medium text-[var(--site-charcoal)]">
                        Applies to
                      </span>
                      <select
                        value={editScope}
                        onChange={(e) =>
                          setEditScope(e.target.value as HighlightScope)
                        }
                        aria-label="Edit style selection scope"
                        className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
                      >
                        {SCOPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div
                    style={{
                      backgroundColor: readingThemeTokens.background,
                      color: readingThemeTokens.primaryText,
                      borderColor: readingThemeTokens.borderColor,
                    }}
                    className="rounded-lg border px-3 py-2 text-xs flex flex-wrap items-center gap-2"
                  >
                    <span className="opacity-75">Preview:</span>
                    <mark
                      style={{
                        backgroundColor: editPreview.bg,
                        color: editPreview.text,
                        borderBottom: `2px solid ${editPreview.border}`,
                        borderRadius: '2px',
                      }}
                      className="px-0.5 font-editorial text-sm"
                    >
                      {editScope === 'word'
                        ? 'Serendipity'
                        : 'A memorable sentence worth revisiting.'}
                    </mark>
                    <span
                      style={{
                        backgroundColor: readingThemeTokens.toolbarBg,
                        borderColor: readingThemeTokens.borderColor,
                        color: readingThemeTokens.primaryText,
                      }}
                      className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                    >
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: editPreview.swatch }}
                      />
                      {editPreview.label}
                    </span>
                  </div>

                  {editError && (
                    <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                      {editError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(null);
                        setEditError(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-xl border border-[var(--site-border)] px-3.5 py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium hover:bg-[var(--site-hover)]"
                    >
                      <X className="h-3.5 w-3.5" /> Cancel
                    </button>
                    <button
                      type="button"
                      onClick={saveEdit}
                      className="inline-flex items-center gap-1 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-3.5 py-2 min-h-[44px] sm:min-h-[38px] text-xs font-medium hover:opacity-90"
                    >
                      <Check className="h-3.5 w-3.5" /> Save Style
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={style.id}
                data-testid={`highlight-style-row-${style.id}`}
                className="rounded-xl border border-[var(--site-border)] bg-[var(--site-bg)] p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                  <span
                    aria-hidden="true"
                    className="h-6 w-6 rounded-full shrink-0 mt-0.5 sm:mt-0 border border-black/15"
                    style={{ backgroundColor: style.color }}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="text-sm font-semibold break-words [overflow-wrap:anywhere]">
                        {style.label}
                      </span>
                      <span className="inline-flex items-center rounded-full border border-[var(--site-border)] bg-[var(--site-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--site-charcoal)] shrink-0">
                        {getScopeLabel(style.scope)}
                      </span>
                      {STARTER_STYLE_IDS.has(style.id) && (
                        <span className="inline-flex items-center rounded-full bg-[var(--site-elevated)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--site-charcoal)] shrink-0">
                          Default
                        </span>
                      )}
                      <span className="font-mono text-[11px] text-[var(--site-muted)] shrink-0">
                        {style.color}
                      </span>
                    </div>
                    <div
                      style={{
                        backgroundColor: readingThemeTokens.background,
                        color: readingThemeTokens.primaryText,
                        borderColor: readingThemeTokens.borderColor,
                      }}
                      className="inline-block max-w-full rounded-md border px-2 py-0.5 text-xs truncate"
                    >
                      <mark
                        style={{
                          backgroundColor: preview.bg,
                          color: preview.text,
                          borderBottom: `2px solid ${preview.border}`,
                          borderRadius: '2px',
                        }}
                        className="px-0.5 font-editorial"
                      >
                        {style.scope === 'word'
                          ? 'Specimen'
                          : 'A quiet line worth keeping close.'}
                      </mark>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => startEdit(style)}
                    aria-label={`Edit style ${style.label}`}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--site-border)] px-3 py-2 min-h-[44px] sm:min-h-[36px] text-xs font-medium hover:bg-[var(--site-hover)]"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(style.id)}
                    aria-label={`Delete style ${style.label}`}
                    className="inline-flex items-center gap-1 rounded-lg px-3 py-2 min-h-[44px] sm:min-h-[36px] text-xs font-medium text-[var(--site-orange)] hover:bg-[var(--site-orange)]/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Create new style form */}
      <form
        onSubmit={handleCreate}
        data-testid="create-highlight-style-form"
        className="rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-bg)] p-4 space-y-3 min-w-0"
      >
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--site-charcoal)]">
          Add Custom Style
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
          <label className="block space-y-1 text-xs min-w-0">
            <span className="font-medium text-[var(--site-charcoal)]">
              Label / Purpose
            </span>
            <input
              type="text"
              maxLength={40}
              value={newLabel}
              onChange={(e) => {
                setNewLabel(e.target.value);
                setCreateError(null);
              }}
              placeholder="e.g., Key Argument"
              aria-label="New highlight style label"
              className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
            />
          </label>

          <div className="space-y-1 text-xs min-w-0">
            <label
              htmlFor="new-highlight-style-color"
              className="font-medium text-[var(--site-charcoal)] block"
            >
              Color
            </label>
            <div className="flex items-center gap-2 min-w-0">
              <input
                id="new-highlight-style-color"
                type="color"
                value={newColor}
                onChange={(e) => {
                  const val = e.target.value.toUpperCase();
                  setNewColor(val);
                  setNewHexText(val);
                  setCreateError(null);
                }}
                aria-label="New highlight style color picker"
                className="h-11 w-12 shrink-0 cursor-pointer rounded-lg border border-[var(--site-border-strong)] bg-transparent p-0.5"
              />
              <input
                type="text"
                value={newHexText}
                maxLength={7}
                onChange={(e) => {
                  const v = e.target.value;
                  setNewHexText(v);
                  if (isValidHexColor(v)) {
                    setNewColor(sanitizeHexColor(v));
                  }
                  setCreateError(null);
                }}
                placeholder="#5DA9B8"
                aria-label="New highlight style hex color"
                className="min-w-0 flex-1 min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 font-mono text-sm uppercase"
              />
            </div>
          </div>

          <label className="block space-y-1 text-xs min-w-0">
            <span className="font-medium text-[var(--site-charcoal)]">
              Applies to
            </span>
            <select
              value={newScope}
              onChange={(e) => setNewScope(e.target.value as HighlightScope)}
              aria-label="New highlight style selection scope"
              className="w-full min-h-[44px] rounded-xl border border-[var(--site-border-strong)] bg-[var(--site-surface)] px-3 py-2 text-base sm:text-sm"
            >
              {SCOPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <div
            style={{
              backgroundColor: readingThemeTokens.background,
              color: readingThemeTokens.primaryText,
              borderColor: readingThemeTokens.borderColor,
            }}
            className="rounded-lg border px-3 py-2 text-xs flex flex-wrap items-center gap-2 min-w-0"
          >
            <span className="opacity-75 shrink-0">Preview:</span>
            <mark
              style={{
                backgroundColor: createPreview.bg,
                color: createPreview.text,
                borderBottom: `2px solid ${createPreview.border}`,
                borderRadius: '2px',
              }}
              className="px-0.5 font-editorial text-sm"
            >
              {newScope === 'word' ? 'Epiphany' : 'Sample highlighted passage.'}
            </mark>
            <span
              style={{
                backgroundColor: readingThemeTokens.toolbarBg,
                borderColor: readingThemeTokens.borderColor,
                color: readingThemeTokens.primaryText,
              }}
              className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
            >
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: createPreview.swatch }}
              />
              {createPreview.label}
            </span>
          </div>

          <button
            type="submit"
            data-testid="add-highlight-style-btn"
            className="w-full sm:w-auto justify-center inline-flex items-center gap-1.5 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] px-4 py-2.5 min-h-[44px] text-xs font-medium hover:opacity-90 shrink-0"
          >
            <Plus className="h-4 w-4" />
            Add Style
          </button>
        </div>

        {createError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {createError}
          </p>
        )}
      </form>
    </section>
  );
};
