import React, { useEffect, useState } from 'react';
import type { ReadingThemeTokens } from '../../types';

export interface HighlightTooltipInfo {
  highlightId: string;
  label: string;
  swatch: string;
  border: string;
  x: number;
  y: number;
  bottom?: number;
}

interface HighlightLabelTooltipProps {
  info: HighlightTooltipInfo | null;
  tokens: ReadingThemeTokens;
}

/**
 * Non-interactive floating purpose label tooltip for saved highlights.
 * Positioned relative to visualViewport so it never blocks text selection or
 * overflows compact mobile viewports.
 */
export const HighlightLabelTooltip: React.FC<HighlightLabelTooltipProps> = ({
  info,
  tokens,
}) => {
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 768,
    offsetTop: 0,
    offsetLeft: 0,
  }));

  useEffect(() => {
    if (!info || typeof window === 'undefined') return;
    const sync = () => {
      const vv = window.visualViewport;
      setViewport({
        width: vv ? vv.width : window.innerWidth,
        height: vv ? vv.height : window.innerHeight,
        offsetTop: vv ? vv.offsetTop : 0,
        offsetLeft: vv ? vv.offsetLeft : 0,
      });
    };
    sync();
    window.addEventListener('resize', sync);
    window.visualViewport?.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, [info]);

  if (!info) return null;

  const margin = 10;
  const maxWidth = Math.max(120, Math.min(260, viewport.width - margin * 2));
  const estWidth = Math.min(maxWidth, Math.max(96, info.label.length * 7.2 + 36));
  const left = Math.max(
    viewport.offsetLeft + margin,
    Math.min(
      info.x - estWidth / 2,
      viewport.offsetLeft + viewport.width - estWidth - margin
    )
  );
  const estHeight = 32;
  const preferBelow = info.y - viewport.offsetTop < estHeight + 16;
  const anchorBottom = info.bottom ?? info.y + 20;
  const rawTop = preferBelow ? anchorBottom + 8 : info.y - estHeight - 8;
  const top = Math.max(
    viewport.offsetTop + margin,
    Math.min(viewport.offsetTop + viewport.height - estHeight - margin, rawTop)
  );

  return (
    <div
      role="tooltip"
      data-highlight-tooltip="true"
      data-highlight-id={info.highlightId}
      style={{
        left,
        top,
        maxWidth: `${maxWidth}px`,
        backgroundColor: tokens.toolbarBg,
        color: tokens.primaryText,
        borderColor: info.border,
      }}
      className="fixed z-50 pointer-events-none inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold shadow-lg transition-opacity duration-150 motion-reduce:transition-none"
    >
      <span
        aria-hidden="true"
        className="h-2.5 w-2.5 rounded-full shrink-0 border border-black/10"
        style={{ backgroundColor: info.swatch }}
      />
      <span className="truncate">{info.label}</span>
    </div>
  );
};
