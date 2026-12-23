import React, { useEffect, useMemo, useState } from 'react';
import { Check, StickyNote, Trash2, X } from 'lucide-react';
import type {
  HighlightColorId,
  HighlightStyle,
  ReadingThemeTokens,
} from '../../types';
import {
  classifySelectionKind,
  getScopeLabel,
  isStyleCompatibleWithSelection,
  isValidHexColor,
  nearestLegacyColorId,
  resolveCustomColorVisuals,
} from '../../books/highlightStyles';

export interface SelectionDraft {
  quote: string;
  x: number;
  y: number;
  bottom?: number;
  existingHighlightId?: string;
  initialColor?: HighlightColorId;
  initialCustomColor?: string;
  initialStyleId?: string;
  initialPurposeLabel?: string;
  initialNote?: string;
}

export interface SaveHighlightPayload {
  color: HighlightColorId;
  note: string;
  styleId?: string;
  purposeLabel?: string;
  customColor?: string;
}

interface HighlightPopoverProps {
  draft: SelectionDraft | null;
  tokens: ReadingThemeTokens;
  highlightStyles: HighlightStyle[];
  onSave: (payload: SaveHighlightPayload) => void;
  onDelete?: (highlightId: string) => void;
  onClose: () => void;
}

const COLOR_ORDER: HighlightColorId[] = [
  'amber',
  'terracotta',
  'sage',
  'periwinkle',
  'rose',
];

export const HighlightPopover = React.forwardRef<
  HTMLDivElement,
  HighlightPopoverProps
>(
  (
    { draft, tokens, highlightStyles, onSave, onDelete, onClose },
    forwardedRef
  ) => {
    const [legacyColor, setLegacyColor] =
      useState<HighlightColorId>('terracotta');
    const [selectedStyleId, setSelectedStyleId] = useState<string | null>(null);
    const [keepExistingSnapshot, setKeepExistingSnapshot] = useState(false);
    const [note, setNote] = useState('');
    const [showNoteInput, setShowNoteInput] = useState(false);
    const localRef = React.useRef<HTMLDivElement | null>(null);
    const noteTextareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
    const [viewport, setViewport] = useState(() => ({
      width: typeof window !== 'undefined' ? window.innerWidth : 1024,
      height: typeof window !== 'undefined' ? window.innerHeight : 768,
      offsetTop: 0,
      offsetLeft: 0,
    }));

    const setMergedRef = React.useCallback(
      (node: HTMLDivElement | null) => {
        localRef.current = node;
        if (typeof forwardedRef === 'function') {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef]
    );

    const selectionKind = useMemo(
      () => (draft ? classifySelectionKind(draft.quote) : 'ambiguous'),
      [draft]
    );

    const usingCustomStyles = highlightStyles.length > 0;

    const { compatibleStyles, incompatibleStyles } = useMemo(() => {
      if (!usingCustomStyles) {
        return { compatibleStyles: [] as HighlightStyle[], incompatibleStyles: [] as HighlightStyle[] };
      }
      const compatible: HighlightStyle[] = [];
      const incompatible: HighlightStyle[] = [];
      for (const st of highlightStyles) {
        if (isStyleCompatibleWithSelection(st.scope, selectionKind)) {
          compatible.push(st);
        } else {
          incompatible.push(st);
        }
      }
      return { compatibleStyles: compatible, incompatibleStyles: incompatible };
    }, [highlightStyles, selectionKind, usingCustomStyles]);

    const prevDraftIdentityRef = React.useRef<string | null>(null);

    useEffect(() => {
      if (!draft) {
        prevDraftIdentityRef.current = null;
        return;
      }
      const nextIdentity = `${draft.existingHighlightId ?? ''}|${draft.quote}`;
      if (prevDraftIdentityRef.current === nextIdentity) return;
      prevDraftIdentityRef.current = nextIdentity;

      setLegacyColor(draft.initialColor ?? 'terracotta');
      setNote(draft.initialNote ?? '');
      setShowNoteInput(Boolean(draft.initialNote));

      if (draft.existingHighlightId) {
        setKeepExistingSnapshot(true);
        setSelectedStyleId(draft.initialStyleId ?? null);
      } else {
        setKeepExistingSnapshot(false);
        setSelectedStyleId(compatibleStyles[0]?.id ?? null);
      }
    }, [draft, compatibleStyles]);

    useEffect(() => {
      if (typeof window === 'undefined' || !draft) return;
      const syncViewport = () => {
        const vv = window.visualViewport;
        const next = {
          width: vv ? vv.width : window.innerWidth,
          height: vv ? vv.height : window.innerHeight,
          offsetTop: vv ? vv.offsetTop : 0,
          offsetLeft: vv ? vv.offsetLeft : 0,
        };
        setViewport((prev) =>
          prev.width === next.width &&
          prev.height === next.height &&
          prev.offsetTop === next.offsetTop &&
          prev.offsetLeft === next.offsetLeft
            ? prev
            : next
        );
      };
      syncViewport();
      window.addEventListener('resize', syncViewport);
      window.visualViewport?.addEventListener('resize', syncViewport);
      window.visualViewport?.addEventListener('scroll', syncViewport);
      return () => {
        window.removeEventListener('resize', syncViewport);
        window.visualViewport?.removeEventListener('resize', syncViewport);
        window.visualViewport?.removeEventListener('scroll', syncViewport);
      };
    }, [draft]);

    React.useLayoutEffect(() => {
      if (!draft) {
        setMeasuredHeight(null);
        return;
      }
      const el = localRef.current;
      if (!el) return;
      const h = el.getBoundingClientRect().height;
      if (h > 0) {
        setMeasuredHeight((prev) =>
          prev === null || Math.abs(prev - h) > 1 ? h : prev
        );
      }
    }, [draft, showNoteInput, viewport.height, viewport.width, compatibleStyles.length]);

    if (!draft) return null;

    const isEditing = Boolean(draft.existingHighlightId);
    const activeCustomStyle =
      usingCustomStyles && selectedStyleId
        ? compatibleStyles.find((s) => s.id === selectedStyleId) ?? null
        : null;
    const canSave =
      !usingCustomStyles ||
      Boolean(activeCustomStyle) ||
      (isEditing && keepExistingSnapshot);

    const existingSnapshotLabel =
      draft.initialPurposeLabel?.trim() ||
      (draft.initialColor
        ? tokens.highlightColors[draft.initialColor]?.label
        : undefined) ||
      'Highlight';
    const existingSnapshotColor =
      draft.initialCustomColor && isValidHexColor(draft.initialCustomColor)
        ? draft.initialCustomColor
        : tokens.highlightColors[draft.initialColor ?? 'terracotta'].swatch;

    const handleSaveClick = () => {
      if (!canSave) return;
      if (usingCustomStyles) {
        if (isEditing && keepExistingSnapshot) {
          onSave({
            color: draft.initialColor ?? legacyColor,
            note: note.trim(),
            styleId: draft.initialStyleId,
            purposeLabel: draft.initialPurposeLabel,
            customColor: draft.initialCustomColor,
          });
          return;
        }
        if (!activeCustomStyle) return;
        onSave({
          color: nearestLegacyColorId(activeCustomStyle.color),
          note: note.trim(),
          styleId: activeCustomStyle.id,
          purposeLabel: activeCustomStyle.label,
          customColor: activeCustomStyle.color,
        });
        return;
      }
      onSave({
        color: legacyColor,
        note: note.trim(),
        purposeLabel: tokens.highlightColors[legacyColor].label,
      });
    };

    const vw = viewport.width;
    const vh = viewport.height;
    const isCompactHeight = vh < 480;
    const margin = 10;
    const width = Math.max(220, Math.min(340, vw - margin * 2));
    const left = Math.max(
      viewport.offsetLeft + margin,
      Math.min(draft.x - width / 2, viewport.offsetLeft + vw - width - margin)
    );
    const maxBoxHeight = Math.max(150, vh - margin * 2);
    const usedHeight = Math.min(
      maxBoxHeight,
      measuredHeight ??
        (isCompactHeight
          ? showNoteInput
            ? 230
            : 155
          : showNoteInput
          ? 275
          : 185)
    );
    const minTop = viewport.offsetTop + margin;
    const maxTop = Math.max(
      minTop,
      viewport.offsetTop + vh - usedHeight - margin
    );
    const preferBelow = draft.y - viewport.offsetTop < usedHeight + 24;
    const anchorBottom = draft.bottom ?? draft.y + 18;
    const rawTop = preferBelow ? anchorBottom + 10 : draft.y - usedHeight - 10;
    const top = Math.max(minTop, Math.min(maxTop, rawTop));

    const selectionHint =
      selectionKind === 'word'
        ? 'Word'
        : selectionKind === 'passage'
        ? 'Passage'
        : 'Ambiguous';

    return (
      <div
        ref={setMergedRef}
        data-highlight-popover="true"
        data-selection-kind={selectionKind}
        style={{
          left,
          top,
          width,
          maxHeight: `${maxBoxHeight}px`,
          backgroundColor: tokens.toolbarBg,
          color: tokens.primaryText,
          borderColor: tokens.borderColor,
        }}
        className={`fixed z-50 rounded-2xl border shadow-2xl overflow-y-auto calm-scroll ${
          isCompactHeight ? 'p-2.5 space-y-2' : 'p-3 space-y-2'
        }`}
        role="dialog"
        aria-label="Highlight and note editor"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="flex items-start justify-between gap-2 min-w-0">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              {isEditing && (
                <span
                  data-testid="popover-purpose-badge"
                  style={{
                    backgroundColor: tokens.background,
                    borderColor: tokens.borderColor,
                    color: tokens.primaryText,
                  }}
                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold max-w-full"
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 rounded-full shrink-0"
                    style={{ backgroundColor: existingSnapshotColor }}
                  />
                  <span className="truncate">{existingSnapshotLabel}</span>
                </span>
              )}
              {usingCustomStyles && (
                <span
                  style={{ color: tokens.secondaryText }}
                  className="text-[10px] font-semibold uppercase tracking-wider shrink-0"
                >
                  {selectionHint}
                </span>
              )}
            </div>
            <p
              className={`font-editorial text-xs italic opacity-90 min-w-0 break-words [overflow-wrap:anywhere] ${
                isCompactHeight || showNoteInput ? 'line-clamp-1' : 'line-clamp-2'
              }`}
            >
              “{draft.quote}”
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Dismiss selection toolbar"
            style={{ color: tokens.primaryText }}
            className={`inline-flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0 ${
              tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/10'
            }`}
          >
            <X className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </button>
        </div>

        {/* Highlight Styles or Legacy Swatches */}
        {usingCustomStyles ? (
          compatibleStyles.length === 0 ? (
            <p
              role="status"
              style={{
                backgroundColor: tokens.background,
                borderColor: tokens.borderColor,
                color: tokens.secondaryText,
              }}
              className="rounded-xl border px-3 py-1.5 text-xs leading-snug"
            >
              No highlight style matches this {selectionKind} selection. Add a
              compatible style in Settings.
            </p>
          ) : (
            <div
              className={`flex items-center gap-1.5 ${
                isCompactHeight
                  ? 'flex-nowrap overflow-x-auto pb-0.5'
                  : 'flex-wrap'
              }`}
              role="group"
              aria-label="Highlight styles"
            >
              {compatibleStyles.map((st) => {
                const selected =
                  !(isEditing && keepExistingSnapshot) &&
                  selectedStyleId === st.id;
                const vis = resolveCustomColorVisuals(
                  st.color,
                  st.label,
                  tokens
                );
                return (
                  <button
                    key={st.id}
                    type="button"
                    aria-label={`Highlight ${st.label}`}
                    aria-pressed={selected}
                    onClick={() => {
                      setKeepExistingSnapshot(false);
                      setSelectedStyleId(st.id);
                    }}
                    style={{
                      backgroundColor: selected ? vis.bg : tokens.background,
                      borderColor: selected ? vis.border : tokens.borderColor,
                      color: tokens.primaryText,
                    }}
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 min-h-[34px] text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0 max-w-full"
                  >
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 rounded-full shrink-0 border border-black/15"
                      style={{ backgroundColor: vis.swatch }}
                    />
                    <span className="truncate">{st.label}</span>
                  </button>
                );
              })}

              {incompatibleStyles.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  disabled
                  aria-disabled="true"
                  title={`${st.label} (${getScopeLabel(st.scope)}) does not apply to this ${selectionKind} selection`}
                  aria-label={`${st.label} unavailable (${getScopeLabel(st.scope)})`}
                  style={{
                    borderColor: tokens.borderColor,
                    color: tokens.secondaryText,
                  }}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed px-2 py-0.5 min-h-[28px] text-[11px] opacity-60 cursor-not-allowed shrink-0 max-w-full"
                >
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: st.color }}
                  />
                  <span className="truncate">{st.label}</span>
                </button>
              ))}
            </div>
          )
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="flex items-center gap-0.5 sm:gap-2"
              role="group"
              aria-label="Highlight colors"
            >
              {COLOR_ORDER.map((cid) => {
                const swatch = tokens.highlightColors[cid];
                const selected = legacyColor === cid;
                return (
                  <button
                    key={cid}
                    type="button"
                    aria-label={`Highlight ${swatch.label}`}
                    aria-pressed={selected}
                    onClick={() => setLegacyColor(cid)}
                    className="inline-flex h-10 w-10 sm:h-7 sm:w-7 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0"
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        backgroundColor: swatch.swatch,
                        outline: selected
                          ? `2px solid ${tokens.primaryText}`
                          : 'none',
                        outlineOffset: '2px',
                      }}
                      className="h-6 w-6 rounded-full transition-transform motion-reduce:transition-none hover:scale-110"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {showNoteInput && (
          <textarea
            ref={noteTextareaRef}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={isCompactHeight ? 2 : 3}
            aria-label="Margin note for highlighted passage"
            placeholder="Write a margin note for this passage..."
            style={{
              backgroundColor: tokens.background,
              color: tokens.primaryText,
              borderColor: tokens.borderColor,
            }}
            className={`w-full rounded-xl border text-base sm:text-xs leading-relaxed focus-visible:outline-2 focus-visible:outline-offset-2 ${
              isCompactHeight ? 'p-2' : 'p-2.5'
            }`}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            {draft.existingHighlightId && onDelete && (
              <button
                type="button"
                aria-label="Delete highlight"
                onClick={() => onDelete(draft.existingHighlightId!)}
                style={{ color: tokens.isDark ? '#F49B92' : '#B42318' }}
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-2 sm:py-1.5 min-h-[44px] sm:min-h-[34px] text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0 ${
                  tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-red-500/10'
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span className="hidden min-[340px]:inline">Delete</span>
              </button>
            )}

            <button
              type="button"
              aria-expanded={showNoteInput}
              onClick={() => {
                setShowNoteInput((v) => {
                  const next = !v;
                  if (next) {
                    window.requestAnimationFrame(() => {
                      noteTextareaRef.current?.focus();
                    });
                  }
                  return next;
                });
              }}
              style={{ borderColor: tokens.borderColor }}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 min-h-[44px] sm:min-h-[34px] text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0 ${
                tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/10'
              }`}
            >
              <StickyNote className="h-3.5 w-3.5" />
              <span>{showNoteInput ? 'Hide note' : 'Add note'}</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!canSave}
            aria-label={isEditing ? 'Update highlight' : 'Save Highlight'}
            onClick={handleSaveClick}
            style={{
              backgroundColor: tokens.primaryText,
              color: tokens.background,
            }}
            className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 sm:py-1.5 min-h-[44px] sm:min-h-[34px] text-xs font-medium hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{isEditing ? 'Update' : 'Save Highlight'}</span>
          </button>
        </div>
      </div>
    );
  }
);
HighlightPopover.displayName = 'HighlightPopover';
