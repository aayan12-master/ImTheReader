import React, { useEffect, useState } from 'react';
import { Check, StickyNote, Trash2, X } from 'lucide-react';
import type { HighlightColorId, ReadingThemeTokens } from '../../types';

export interface SelectionDraft {
  quote: string;
  x: number;
  y: number;
  bottom?: number;
  existingHighlightId?: string;
  initialColor?: HighlightColorId;
  initialNote?: string;
}

interface HighlightPopoverProps {
  draft: SelectionDraft | null;
  tokens: ReadingThemeTokens;
  onSave: (color: HighlightColorId, note: string) => void;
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
>(({ draft, tokens, onSave, onDelete, onClose }, forwardedRef) => {
  const [color, setColor] = useState<HighlightColorId>('terracotta');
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

  const prevDraftIdentityRef = React.useRef<string | null>(null);

  useEffect(() => {
    if (!draft) {
      prevDraftIdentityRef.current = null;
      return;
    }
    const nextIdentity = `${draft.existingHighlightId ?? ''}|${draft.quote}`;
    if (prevDraftIdentityRef.current === nextIdentity) return;
    prevDraftIdentityRef.current = nextIdentity;
    setColor(draft.initialColor ?? 'terracotta');
    setNote(draft.initialNote ?? '');
    setShowNoteInput(Boolean(draft.initialNote));
  }, [draft]);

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
      setMeasuredHeight((prev) => (prev === null || Math.abs(prev - h) > 1 ? h : prev));
    }
  }, [draft, showNoteInput, viewport.height, viewport.width]);

  if (!draft) return null;

  const vw = viewport.width;
  const vh = viewport.height;
  const margin = 12;
  const width = Math.max(220, Math.min(316, vw - margin * 2));
  const left = Math.max(
    viewport.offsetLeft + margin,
    Math.min(draft.x - width / 2, viewport.offsetLeft + vw - width - margin)
  );
  const maxBoxHeight = Math.max(150, vh - margin * 2);
  const usedHeight = Math.min(
    maxBoxHeight,
    measuredHeight ?? (showNoteInput ? 316 : 190)
  );
  const minTop = viewport.offsetTop + margin;
  const maxTop = Math.max(minTop, viewport.offsetTop + vh - usedHeight - margin);
  const preferBelow = draft.y - viewport.offsetTop < usedHeight + 24;
  const anchorBottom = draft.bottom ?? draft.y + 18;
  const rawTop = preferBelow ? anchorBottom + 10 : draft.y - usedHeight - 10;
  const top = Math.max(minTop, Math.min(maxTop, rawTop));

  return (
    <div
      ref={setMergedRef}
      data-highlight-popover="true"
      style={{
        left,
        top,
        width,
        maxHeight: `${maxBoxHeight}px`,
        backgroundColor: tokens.toolbarBg,
        color: tokens.primaryText,
        borderColor: tokens.borderColor,
      }}
      className="fixed z-50 rounded-2xl border shadow-2xl p-3.5 space-y-3 overflow-y-auto calm-scroll"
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
        <p className="font-editorial text-xs italic opacity-90 line-clamp-2 min-w-0 break-words [overflow-wrap:anywhere]">
          “{draft.quote}”
        </p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Dismiss selection toolbar"
          style={{ color: tokens.primaryText }}
          className={`inline-flex h-11 w-11 sm:h-8 sm:w-8 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0 ${
            tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/10'
          }`}
        >
          <X className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
        </button>
      </div>

      {/* Swatches */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex items-center gap-0.5 sm:gap-2"
          role="group"
          aria-label="Highlight colors"
        >
          {COLOR_ORDER.map((cid) => {
            const swatch = tokens.highlightColors[cid];
            const selected = color === cid;
            return (
              <button
                key={cid}
                type="button"
                aria-label={`Highlight ${swatch.label}`}
                aria-pressed={selected}
                onClick={() => setColor(cid)}
                className="inline-flex h-11 w-11 sm:h-7 sm:w-7 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 shrink-0"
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
          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 min-h-[44px] sm:min-h-[34px] text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 ${
            tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-black/10'
          }`}
        >
          <StickyNote className="h-3.5 w-3.5" />
          <span>{showNoteInput ? 'Hide note' : 'Add note'}</span>
        </button>
      </div>

      {showNoteInput && (
        <textarea
          ref={noteTextareaRef}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          aria-label="Margin note for highlighted passage"
          placeholder="Write a margin note for this passage..."
          style={{
            backgroundColor: tokens.background,
            color: tokens.primaryText,
            borderColor: tokens.borderColor,
          }}
          className="w-full rounded-xl border p-2.5 text-base sm:text-xs leading-relaxed focus-visible:outline-2 focus-visible:outline-offset-2"
        />
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        {draft.existingHighlightId && onDelete ? (
          <button
            type="button"
            aria-label="Delete highlight"
            onClick={() => onDelete(draft.existingHighlightId!)}
            style={{ color: tokens.isDark ? '#F49B92' : '#B42318' }}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-2 sm:py-1.5 min-h-[44px] sm:min-h-[34px] text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 ${
              tokens.isDark ? 'hover:bg-white/10' : 'hover:bg-red-500/10'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </button>
        ) : (
          <span />
        )}

        <button
          type="button"
          aria-label={draft.existingHighlightId ? 'Update highlight' : 'Save Highlight'}
          onClick={() => onSave(color, note.trim())}
          style={{
            backgroundColor: tokens.primaryText,
            color: tokens.background,
          }}
          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 text-xs font-medium hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          <Check className="h-3.5 w-3.5" />
          <span>{draft.existingHighlightId ? 'Update' : 'Save Highlight'}</span>
        </button>
      </div>
    </div>
  );
});
HighlightPopover.displayName = 'HighlightPopover';
