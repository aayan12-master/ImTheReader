import React, { useState } from 'react';
import {
  Bookmark as BookmarkIcon,
  Highlighter,
  ListTree,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  Bookmark,
  Highlight,
  ReadingThemeTokens,
  SearchMatch,
  TocItem,
} from '../../types';

export type SidebarTab = 'toc' | 'annotations' | 'bookmarks' | 'search';

interface ReaderSidebarProps {
  open: boolean;
  activeTab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;
  onClose: () => void;
  tokens: ReadingThemeTokens;
  toc: TocItem[];
  activeTocHrefOrIndex?: string | number;
  onSelectToc: (item: TocItem) => void;
  bookmarks: Bookmark[];
  onAddBookmark: () => void;
  onSelectBookmark: (bookmark: Bookmark) => void;
  onDeleteBookmark: (id: string) => void;
  highlights: Highlight[];
  onSelectHighlight: (highlight: Highlight) => void;
  onDeleteHighlight: (id: string) => void;
  bookNotes: string;
  notesDraft?: string;
  onNotesDraftChange?: (notes: string) => void;
  onSaveBookNotes: (notes: string) => void;
  onSearch: (query: string) => Promise<SearchMatch[]>;
  onSelectSearchMatch: (match: SearchMatch) => void;
  topOffsetPx?: number;
  bottomOffsetPx?: number;
}

export const ReaderSidebar: React.FC<ReaderSidebarProps> = ({
  open,
  activeTab,
  onTabChange,
  onClose,
  tokens,
  toc,
  activeTocHrefOrIndex,
  onSelectToc,
  bookmarks,
  onAddBookmark,
  onSelectBookmark,
  onDeleteBookmark,
  highlights,
  onSelectHighlight,
  onDeleteHighlight,
  bookNotes,
  notesDraft: controlledNotesDraft,
  onNotesDraftChange,
  onSaveBookNotes,
  onSearch,
  onSelectSearchMatch,
  topOffsetPx = 0,
  bottomOffsetPx = 0,
}) => {
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(open);
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchMatch[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [internalNotesDraft, setInternalNotesDraft] = useState(bookNotes);
  const [notesSaved, setNotesSaved] = useState(false);

  const notesDraft = controlledNotesDraft ?? internalNotesDraft;
  const setNotesDraft = (next: string) => {
    if (onNotesDraftChange) {
      onNotesDraftChange(next);
    } else {
      setInternalNotesDraft(next);
    }
  };

  React.useEffect(() => {
    if (!onNotesDraftChange) {
      setInternalNotesDraft(bookNotes);
    }
  }, [bookNotes, onNotesDraftChange]);

  React.useEffect(() => {
    const prefersReducedMotion =
      typeof document !== 'undefined' &&
      (document.documentElement.dataset.reducedMotion === 'true' ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    if (open) {
      setMounted(true);
      if (prefersReducedMotion) {
        setEntered(true);
        return;
      }
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setEntered(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setEntered(false);
    const delay = prefersReducedMotion ? 0 : 210;
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!mounted) return null;

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (q.length < 2) return;
    setSearching(true);
    setHasSearched(true);
    try {
      const found = await onSearch(q);
      setResults(found);
    } finally {
      setSearching(false);
    }
  };

  const renderTocItems = (items: TocItem[], depth = 0): React.ReactNode =>
    items.map((item) => {
      const isCurrent =
        activeTocHrefOrIndex !== undefined &&
        (item.href === activeTocHrefOrIndex ||
          item.chapterIndex === activeTocHrefOrIndex ||
          item.page === activeTocHrefOrIndex);
      return (
        <div key={item.id}>
          <button
            type="button"
            onClick={() => onSelectToc(item)}
            style={{
              paddingLeft: `${12 + depth * 14}px`,
              backgroundColor: isCurrent ? tokens.surfaceElevated : 'transparent',
              color: isCurrent ? tokens.primaryText : tokens.secondaryText,
            }}
            className="w-full text-left rounded-lg py-2 pr-3 text-sm hover:opacity-100 transition-colors flex items-center justify-between gap-2"
          >
            <span className={`truncate ${isCurrent ? 'font-semibold' : ''}`}>
              {item.label}
            </span>
            {item.page && (
              <span className="text-[11px] tabular-nums opacity-65 shrink-0">
                p.{item.page}
              </span>
            )}
          </button>
          {item.children && item.children.length > 0 && (
            <div>{renderTocItems(item.children, depth + 1)}</div>
          )}
        </div>
      );
    });

  return (
    <div
      style={{
        paddingTop:
          topOffsetPx > 0
            ? `${topOffsetPx}px`
            : 'max(12px, env(safe-area-inset-top, 0px))',
        paddingBottom:
          bottomOffsetPx > 0
            ? `${bottomOffsetPx}px`
            : 'max(12px, env(safe-area-inset-bottom, 0px))',
      }}
      className="absolute inset-0 z-40 pointer-events-none flex justify-center items-end sm:justify-start sm:items-start px-3 sm:px-5"
    >
      <aside
        data-reader-panel
        role="dialog"
        aria-modal="false"
        aria-label="Reader panel"
        aria-hidden={!open}
        inert={!open}
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: tokens.toolbarBg,
          color: tokens.primaryText,
          borderColor: tokens.borderColor,
        }}
        className={`reader-panel reader-sidebar rounded-2xl border shadow-2xl transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
          open ? 'pointer-events-auto' : 'pointer-events-none'
        } ${
          entered
            ? 'opacity-100 translate-y-0 translate-x-0'
            : 'opacity-0 translate-y-3 sm:translate-y-0 sm:-translate-x-4'
        }`}
      >
        {/* Mobile grab handle mirroring Reading Environment sheet */}
        <div className="sm:hidden shrink-0 pt-2.5 flex justify-center">
          <div className="h-1 w-10 rounded-full bg-current opacity-20" />
        </div>

        <div
          data-reader-sidebar-header
          className="reader-sidebar-tabs px-3 sm:px-4 pt-3.5 pb-2.5 border-b space-y-2.5"
          style={{ borderColor: tokens.borderColor }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] opacity-65">
              Reader Panel
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close reader panel"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg opacity-75 hover:opacity-100 hover:bg-black/10 transition-colors shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div data-reader-sidebar-tabs className="grid grid-cols-4 gap-1">
            {(
              [
                ['toc', ListTree, 'Contents', 0],
                ['annotations', Highlighter, 'Notes', highlights.length],
                ['bookmarks', BookmarkIcon, 'Marks', bookmarks.length],
                ['search', Search, 'Search', 0],
              ] as const
            ).map(([tab, Icon, label, count]) => {
              const active = activeTab === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => onTabChange(tab)}
                  style={{
                    backgroundColor: active
                      ? tokens.surfaceElevated
                      : 'transparent',
                    color: active ? tokens.primaryText : tokens.secondaryText,
                  }}
                  className="inline-flex items-center justify-center gap-0.5 sm:gap-1 rounded-lg px-1 sm:px-1.5 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 text-[11px] sm:text-xs font-medium min-w-0 transition-colors"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                  {count > 0 && (
                    <span
                      aria-hidden="true"
                      style={{ color: tokens.accentColor }}
                      className="text-[10px] font-semibold tabular-nums shrink-0"
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div
          data-reader-sidebar-content
          className="reader-sidebar-content calm-scroll p-3.5"
        >
          {activeTab === 'toc' && (
            <div className="space-y-1">
              {toc.length === 0 ? (
                <p className="text-xs opacity-70 p-2">
                  No embedded table of contents found in this edition.
                </p>
              ) : (
                renderTocItems(toc)
              )}
            </div>
          )}

          {activeTab === 'annotations' && (
            <div className="space-y-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
                    Book Reflections
                  </span>
                  {notesSaved && notesDraft === bookNotes ? (
                    <span className="text-[11px] opacity-75">Saved</span>
                  ) : notesDraft !== bookNotes ? (
                    <span className="text-[11px] opacity-75">Unsaved draft</span>
                  ) : null}
                </div>
                <textarea
                  value={notesDraft}
                  onChange={(e) => {
                    setNotesDraft(e.target.value);
                    setNotesSaved(false);
                  }}
                  rows={3}
                  placeholder="Jot down overall thoughts on this book..."
                  style={{
                    backgroundColor: tokens.background,
                    borderColor: tokens.borderColor,
                    color: tokens.primaryText,
                  }}
                  className="w-full rounded-xl border p-2.5 text-base sm:text-xs leading-relaxed"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      onSaveBookNotes(notesDraft);
                      setNotesSaved(true);
                    }}
                    style={{
                      backgroundColor: tokens.surfaceElevated,
                      borderColor: tokens.borderColor,
                    }}
                    className="rounded-lg border px-3 py-2 sm:py-1 min-h-[40px] sm:min-h-0 text-xs font-medium"
                  >
                    Save Note
                  </button>
                </div>
              </div>

              <div
                className="border-t pt-4 space-y-2.5"
                style={{ borderColor: tokens.borderColor }}
              >
                <span className="text-[11px] font-semibold uppercase tracking-widest opacity-70">
                  Highlights ({highlights.length})
                </span>
                {highlights.length === 0 ? (
                  <p className="text-xs opacity-70">
                    Select any text in the reading pane to highlight and attach
                    a note.
                  </p>
                ) : (
                  highlights.map((hl) => {
                    const swatch = tokens.highlightColors[hl.color];
                    return (
                      <div
                        key={hl.id}
                        style={{
                          backgroundColor: tokens.background,
                          borderColor: tokens.borderColor,
                          borderLeftWidth: '3px',
                          borderLeftColor: swatch.border,
                        }}
                        className="rounded-xl border p-3 space-y-1.5"
                      >
                        <button
                          type="button"
                          onClick={() => onSelectHighlight(hl)}
                          className="w-full text-left"
                        >
                          <p className="font-editorial text-xs italic leading-relaxed line-clamp-3">
                            “{hl.quote}”
                          </p>
                          {hl.note && (
                            <p className="mt-1.5 text-xs opacity-85">
                              {hl.note}
                            </p>
                          )}
                        </button>
                        <div className="flex items-center justify-between text-[11px] opacity-65 pt-1">
                          <span className="truncate pr-2">
                            {hl.locationLabel}
                          </span>
                          <button
                            type="button"
                            onClick={() => onDeleteHighlight(hl.id)}
                            aria-label="Delete highlight"
                            className="inline-flex h-8 w-8 sm:h-6 sm:w-6 items-center justify-center rounded-lg hover:bg-black/10 hover:opacity-100 shrink-0"
                          >
                            <Trash2 className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {activeTab === 'bookmarks' && (
            <div className="space-y-3">
              <button
                type="button"
                onClick={onAddBookmark}
                style={{
                  backgroundColor: tokens.surfaceElevated,
                  borderColor: tokens.borderColor,
                }}
                className="w-full flex items-center justify-center gap-2 rounded-xl border py-2.5 min-h-[44px] sm:min-h-0 text-xs font-medium"
              >
                <Plus className="h-3.5 w-3.5" />
                Bookmark Current Position
              </button>

              {bookmarks.length === 0 ? (
                <p className="text-xs opacity-70 pt-2">
                  No bookmarks saved in this book yet.
                </p>
              ) : (
                <div className="space-y-2">
                  {bookmarks.map((bm) => (
                    <div
                      key={bm.id}
                      style={{
                        backgroundColor: tokens.background,
                        borderColor: tokens.borderColor,
                      }}
                      className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5"
                    >
                      <button
                        type="button"
                        onClick={() => onSelectBookmark(bm)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="text-xs font-medium truncate">
                          {bm.title}
                        </p>
                        <p className="text-[11px] opacity-65">
                          {bm.location.label || `${bm.location.percentage}%`}
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteBookmark(bm.id)}
                        aria-label="Remove bookmark"
                        className="inline-flex h-8 w-8 sm:h-7 sm:w-7 items-center justify-center rounded-lg opacity-65 hover:opacity-100 hover:bg-black/10 shrink-0"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'search' && (
            <div className="space-y-3">
              <form onSubmit={(e) => void runSearch(e)} className="flex gap-2">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search within book..."
                  aria-label="Search within book"
                  style={{
                    backgroundColor: tokens.background,
                    borderColor: tokens.borderColor,
                    color: tokens.primaryText,
                  }}
                  className="flex-1 min-w-0 rounded-xl border px-3 py-2 text-base sm:text-xs"
                />
                <button
                  type="submit"
                  disabled={searching || searchQuery.trim().length < 2}
                  style={{
                    backgroundColor: tokens.primaryText,
                    color: tokens.background,
                  }}
                  className="rounded-xl px-3.5 py-2 min-h-[40px] sm:min-h-0 text-xs font-medium disabled:opacity-50 shrink-0"
                >
                  {searching ? '...' : 'Find'}
                </button>
              </form>

              {hasSearched && !searching && (
                <p className="text-[11px] opacity-70">
                  {results.length}{' '}
                  {results.length === 1 ? 'match found' : 'matches found'}
                </p>
              )}

              <div className="space-y-2">
                {results.map((match) => (
                  <button
                    key={match.id}
                    type="button"
                    onClick={() => onSelectSearchMatch(match)}
                    style={{
                      backgroundColor: tokens.background,
                      borderColor: tokens.borderColor,
                    }}
                    className="w-full text-left rounded-xl border p-3 hover:opacity-90 transition-opacity"
                  >
                    <p className="text-[11px] font-medium opacity-70 mb-1">
                      {match.locationLabel}
                    </p>
                    <p className="font-editorial text-xs leading-relaxed line-clamp-3">
                      {match.excerpt}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
