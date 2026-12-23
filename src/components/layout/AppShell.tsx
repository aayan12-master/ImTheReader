import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Highlighter,
  Home,
  Library,
  Menu,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { useRouter, type AppRoute } from '../../context/RouterContext';
import { useTheme } from '../../context/ThemeContext';
import { useLibrary } from '../../context/LibraryContext';

interface AppShellProps {
  children: React.ReactNode;
  onOpenImport: (files?: File[]) => void;
}

interface NavItem {
  id: 'home' | 'library' | 'notes' | 'stats' | 'settings';
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
  route: AppRoute;
  badge?: number;
}

export const AppShell: React.FC<AppShellProps> = ({
  children,
  onOpenImport,
}) => {
  const { route, navigate } = useRouter();
  const { resolvedSiteTheme, setWebsiteAppearance } = useTheme();
  const { books, highlights } = useLibrary();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [tabletMenuOpen, setTabletMenuOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [globalDragActive, setGlobalDragActive] = useState(false);
  const mainScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mainScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
  }, [route]);

  useEffect(() => {
    if (!tabletMenuOpen && !mobileMoreOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTabletMenuOpen(false);
        setMobileMoreOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tabletMenuOpen, mobileMoreOpen]);

  const navItems: NavItem[] = useMemo(
    () => [
      {
        id: 'home',
        label: 'Home',
        shortLabel: 'Home',
        icon: Home,
        route: { name: 'home' },
      },
      {
        id: 'library',
        label: 'My Library',
        shortLabel: 'Library',
        icon: Library,
        route: { name: 'library' },
        badge: books.length > 0 ? books.length : undefined,
      },
      {
        id: 'notes',
        label: 'Notes & Highlights',
        shortLabel: 'Notes',
        icon: Highlighter,
        route: { name: 'notes' },
        badge: highlights.length > 0 ? highlights.length : undefined,
      },
      {
        id: 'stats',
        label: 'Reading Statistics',
        shortLabel: 'Stats',
        icon: BarChart3,
        route: { name: 'stats' },
      },
      {
        id: 'settings',
        label: 'Settings',
        shortLabel: 'Settings',
        icon: Settings,
        route: { name: 'settings' },
      },
    ],
    [books.length, highlights.length]
  );

  const isNavActive = (item: NavItem) => {
    if (route.name === item.id) return true;
    if (route.name === 'book') {
      return item.id === 'library';
    }
    return false;
  };

  const toggleSiteTheme = () => {
    setWebsiteAppearance(resolvedSiteTheme === 'cream' ? 'dark' : 'cream');
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      setGlobalDragActive((prev) => (prev ? prev : true));
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (e.dataTransfer.files?.length) {
      e.preventDefault();
      setGlobalDragActive(false);
      onOpenImport(Array.from(e.dataTransfer.files));
    } else {
      setGlobalDragActive(false);
    }
  };

  return (
    <div
      className="h-dvh w-full overflow-hidden flex bg-[var(--site-bg)] text-[var(--site-ink)]"
      onDragOver={handleDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setGlobalDragActive(false);
        }
      }}
      onDrop={handleDrop}
    >
      {/* Drag-and-drop overlay */}
      {globalDragActive && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--site-bg)]/90 backdrop-blur-xs border-4 border-dashed border-[var(--site-terracotta)] m-3 rounded-2xl pointer-events-none">
          <div className="text-center px-6">
            <BookOpen className="mx-auto h-10 w-10 text-[var(--site-terracotta-strong)]" />
            <p className="mt-3 font-editorial text-2xl font-semibold">
              Drop books to add to ImTheReader
            </p>
            <p className="mt-1 text-sm text-[var(--site-charcoal)]">
              Supports .epub and .txt files
            </p>
          </div>
        </div>
      )}

      {/* Desktop Expandable Sidebar (1024px+) */}
      <aside
        aria-label="Primary navigation"
        className={`hidden lg:flex flex-col fixed top-0 left-0 z-30 h-dvh overflow-hidden border-r border-[var(--site-border)] bg-[var(--site-sidebar)] transition-[width] duration-200 ${
          sidebarCollapsed ? 'w-[76px]' : 'w-[248px]'
        }`}
      >
        <div
          className={`border-b border-[var(--site-border)] transition-colors ${
            sidebarCollapsed
              ? 'flex flex-col items-center justify-center gap-2 px-2 py-3'
              : 'flex flex-row items-center justify-between gap-2 px-4 h-16'
          }`}
        >
          <button
            type="button"
            onClick={() => navigate({ name: 'home' })}
            aria-label="ImTheReader — Home"
            title={sidebarCollapsed ? 'ImTheReader — Home' : undefined}
            className={`flex items-center shrink-0 ${
              sidebarCollapsed
                ? 'justify-center'
                : 'gap-2.5 min-w-0 flex-1 text-left'
            }`}
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)]">
              <BookOpen className="h-4 w-4 text-[var(--site-terracotta)]" />
            </span>
            {!sidebarCollapsed && (
              <span className="font-editorial text-lg font-semibold tracking-tight truncate whitespace-nowrap">
                ImTheReader
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            aria-expanded={!sidebarCollapsed}
            aria-label={
              sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'
            }
            title={
              sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'
            }
            className="shrink-0 rounded-lg p-1.5 text-[var(--site-charcoal)] hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)] transition-colors"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        <div className="p-3">
          <button
            type="button"
            onClick={() => onOpenImport()}
            className={`w-full flex items-center justify-center gap-2 rounded-xl bg-[var(--site-ink)] text-[var(--site-surface)] font-medium text-sm py-2.5 px-3 hover:opacity-90 transition-opacity ${
              sidebarCollapsed ? 'px-0' : ''
            }`}
            title="Import Book (.epub, .txt)"
          >
            <Plus className="h-4 w-4 shrink-0" />
            {!sidebarCollapsed && (
              <span className="whitespace-nowrap">Import Book</span>
            )}
          </button>
        </div>

        <nav className="flex-1 min-h-0 px-3 py-2 space-y-1 overflow-y-auto calm-scroll">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = isNavActive(item);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.route)}
                title={sidebarCollapsed ? item.label : undefined}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition-colors ${
                  active
                    ? 'bg-[var(--site-elevated)] text-[var(--site-ink)] font-semibold'
                    : 'text-[var(--site-charcoal)] hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)] font-medium'
                } ${sidebarCollapsed ? 'justify-center px-0' : ''}`}
              >
                <Icon
                  className={`h-[18px] w-[18px] shrink-0 ${
                    active ? 'text-[var(--site-terracotta-strong)]' : ''
                  }`}
                />
                {!sidebarCollapsed && (
                  <>
                    <span className="flex-1 text-left truncate whitespace-nowrap">
                      {item.label}
                    </span>
                    {item.badge !== undefined && (
                      <span className="text-[11px] tabular-nums rounded-full px-2 py-0.5 bg-[var(--site-bg)] text-[var(--site-charcoal)] border border-[var(--site-border)]">
                        {item.badge}
                      </span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </nav>

        <div className="shrink-0 mt-auto p-3 border-t border-[var(--site-border)]">
          <button
            type="button"
            onClick={toggleSiteTheme}
            aria-label="Toggle website theme"
            title={
              sidebarCollapsed
                ? resolvedSiteTheme === 'cream'
                  ? 'Dark site mode'
                  : 'Warm cream mode'
                : undefined
            }
            className={`w-full flex items-center gap-3 rounded-xl px-3 py-2 text-xs font-medium text-[var(--site-charcoal)] hover:bg-[var(--site-hover)] hover:text-[var(--site-ink)] transition-colors ${
              sidebarCollapsed ? 'justify-center px-0' : ''
            }`}
          >
            {resolvedSiteTheme === 'cream' ? (
              <Moon className="h-4 w-4 shrink-0" />
            ) : (
              <Sun className="h-4 w-4 shrink-0" />
            )}
            {!sidebarCollapsed && (
              <span className="whitespace-nowrap">
                {resolvedSiteTheme === 'cream'
                  ? 'Dark site mode'
                  : 'Warm cream mode'}
              </span>
            )}
          </button>
        </div>
      </aside>

      {/* Tablet Slide-Over Navigation Drawer (768px - 1023px) */}
      {tabletMenuOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          className="fixed inset-0 z-50 hidden md:flex lg:hidden bg-black/40"
          onClick={() => setTabletMenuOpen(false)}
        >
          <aside
            className="w-72 h-full bg-[var(--site-sidebar)] border-r border-[var(--site-border)] p-4 flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-4 border-b border-[var(--site-border)]">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)]">
                  <BookOpen className="h-4 w-4 text-[var(--site-terracotta)]" />
                </span>
                <span className="font-editorial text-lg font-semibold">
                  ImTheReader
                </span>
              </div>
              <button
                type="button"
                onClick={() => setTabletMenuOpen(false)}
                aria-label="Close navigation menu"
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg hover:bg-[var(--site-hover)]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <nav className="mt-4 flex-1 space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = isNavActive(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      navigate(item.route);
                      setTabletMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm ${
                      active
                        ? 'bg-[var(--site-elevated)] font-semibold text-[var(--site-ink)]'
                        : 'text-[var(--site-charcoal)] hover:bg-[var(--site-hover)]'
                    }`}
                  >
                    <Icon className="h-[18px] w-[18px]" />
                    <span className="flex-1 text-left">{item.label}</span>
                    {item.badge !== undefined && (
                      <span className="text-xs text-[var(--site-muted)]">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            <button
              type="button"
              onClick={toggleSiteTheme}
              className="flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm text-[var(--site-charcoal)] hover:bg-[var(--site-hover)]"
            >
              {resolvedSiteTheme === 'cream' ? (
                <Moon className="h-4 w-4" />
              ) : (
                <Sun className="h-4 w-4" />
              )}
              <span>
                {resolvedSiteTheme === 'cream'
                  ? 'Switch to Dark site'
                  : 'Switch to Warm Cream'}
              </span>
            </button>
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div
        ref={mainScrollRef}
        data-app-scroll-container
        className={`app-content flex-1 h-full flex flex-col calm-scroll transition-[padding-left] duration-200 ${
          tabletMenuOpen ? 'overflow-y-hidden' : 'overflow-y-auto'
        } ${sidebarCollapsed ? 'lg:pl-[76px]' : 'lg:pl-[248px]'}`}
      >
        {/* Mobile & Tablet Top Bar */}
        <header className="lg:hidden sticky top-0 z-30 w-full max-w-full min-w-0 pt-safe border-b border-[var(--site-border)] bg-[var(--site-bg)]/95 backdrop-blur-sm">
          <div className="h-14 [@media(max-height:450px)]:h-12 px-3 min-[375px]:px-4 sm:px-6 flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <button
                type="button"
                onClick={() => setTabletMenuOpen(true)}
                aria-label="Open navigation menu"
                className="hidden md:inline-flex items-center justify-center h-10 w-10 rounded-lg text-[var(--site-ink)] hover:bg-[var(--site-hover)] shrink-0"
              >
                <Menu className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={() => navigate({ name: 'home' })}
                className="flex items-center gap-2 min-w-0"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--site-ink)] text-[var(--site-surface)]">
                  <BookOpen className="h-3.5 w-3.5 text-[var(--site-terracotta)]" />
                </span>
                <span className="font-editorial text-base font-semibold tracking-tight truncate">
                  ImTheReader
                </span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={toggleSiteTheme}
                aria-label="Toggle site appearance"
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[var(--site-charcoal)] hover:bg-[var(--site-hover)]"
              >
                {resolvedSiteTheme === 'cream' ? (
                  <Moon className="h-4 w-4" />
                ) : (
                  <Sun className="h-4 w-4" />
                )}
              </button>
              <button
                type="button"
                onClick={() => onOpenImport()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--site-ink)] text-[var(--site-surface)] px-3 py-2 min-h-[40px] text-xs font-medium shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Import</span>
              </button>
            </div>
          </div>
        </header>

        {/* Page Content */}
        <main className="page-container flex-1 max-w-[1360px] mx-auto px-3 min-[375px]:px-4 sm:px-6 lg:px-10 py-5 sm:py-8 pb-24 md:pb-12">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Navigation (320px - 767px) */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed inset-x-0 bottom-0 z-40 pb-safe border-t border-[var(--site-border)] bg-[var(--site-surface)]/95 backdrop-blur-md"
      >
        <div className="grid grid-cols-5 h-16 [@media(max-height:450px)]:h-13">
          {navItems.slice(0, 4).map((item) => {
            const Icon = item.icon;
            const active = isNavActive(item);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setMobileMoreOpen(false);
                  navigate(item.route);
                }}
                aria-current={active ? 'page' : undefined}
                className={`min-w-0 w-full flex flex-col items-center justify-center gap-0.5 sm:gap-1 min-h-[44px] px-0.5 text-[11px] font-medium transition-colors ${
                  active
                    ? 'text-[var(--site-terracotta-strong)]'
                    : 'text-[var(--site-charcoal)]'
                }`}
              >
                <Icon className="h-5 w-5 shrink-0" />
                <span className="truncate max-w-full leading-tight">
                  {item.shortLabel}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMobileMoreOpen((v) => !v)}
            aria-label="More options"
            aria-expanded={mobileMoreOpen}
            className={`min-w-0 w-full flex flex-col items-center justify-center gap-0.5 sm:gap-1 min-h-[44px] px-0.5 text-[11px] font-medium ${
              route.name === 'settings' || mobileMoreOpen
                ? 'text-[var(--site-terracotta-strong)]'
                : 'text-[var(--site-charcoal)]'
            }`}
          >
            <MoreHorizontal className="h-5 w-5 shrink-0" />
            <span className="truncate max-w-full leading-tight">More</span>
          </button>
        </div>
      </nav>

      {/* Mobile "More" Sheet (Stats & Settings & Import) */}
      {mobileMoreOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="More in ImTheReader"
          className="md:hidden fixed inset-0 z-50 bg-black/40 flex items-end"
          onClick={() => setMobileMoreOpen(false)}
        >
          <div
            className="w-full max-h-[85dvh] overflow-y-auto calm-scroll rounded-t-2xl bg-[var(--site-surface)] border-t border-[var(--site-border)] p-4 sm:p-5 pb-safe space-y-2"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2">
              <span className="font-editorial text-base font-semibold">
                More in ImTheReader
              </span>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                aria-label="Close menu"
                className="inline-flex h-11 w-11 items-center justify-center rounded-lg hover:bg-[var(--site-hover)]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                navigate({ name: 'stats' });
              }}
              className="w-full flex items-center gap-3 rounded-xl px-4 py-3 text-left text-sm font-medium hover:bg-[var(--site-hover)]"
            >
              <BarChart3 className="h-5 w-5 text-[var(--site-terracotta-strong)]" />
              <span>Reading Statistics</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                navigate({ name: 'settings' });
              }}
              className="w-full flex items-center gap-3 rounded-xl px-4 py-3 text-left text-sm font-medium hover:bg-[var(--site-hover)]"
            >
              <Settings className="h-5 w-5 text-[var(--site-terracotta-strong)]" />
              <span>Settings & Reading Themes</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                onOpenImport();
              }}
              className="w-full flex items-center gap-3 rounded-xl px-4 py-3 text-left text-sm font-medium bg-[var(--site-ink)] text-[var(--site-surface)]"
            >
              <Plus className="h-5 w-5" />
              <span>Import EPUB or TXT</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
