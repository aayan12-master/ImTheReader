import React from 'react';

export const PRELOAD_RELOAD_KEY = 'imthereader-preload-reload-at';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || null,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ImTheReader] Uncaught render error:', error, info.componentStack);
  }

  handleReload = (): void => {
    try {
      window.sessionStorage.removeItem(PRELOAD_RELOAD_KEY);
    } catch {
      // Ignore restricted storage errors
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.onLine &&
      'serviceWorker' in navigator
    ) {
      void navigator.serviceWorker
        .getRegistration()
        .then((reg) =>
          reg
            ? Promise.race([
                reg.update().catch(() => undefined),
                new Promise<void>((resolve) => window.setTimeout(resolve, 500)),
              ])
            : undefined
        )
        .catch(() => undefined)
        .finally(() => {
          window.location.reload();
        });
      return;
    }
    window.location.reload();
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <main
        role="alert"
        data-testid="app-error-boundary"
        className="min-h-dvh flex items-center justify-center bg-[var(--site-bg,#F6EFE7)] text-[var(--site-ink,#1F1A17)] p-6"
      >
        <div className="w-full max-w-md rounded-2xl border border-[var(--site-border,#DDD0C2)] bg-[var(--site-elevated,#FFFBF6)] p-6 shadow-sm space-y-4">
          <h1 className="text-lg font-semibold tracking-tight">
            Unable to display this view
          </h1>
          <p className="text-sm leading-relaxed text-[var(--site-charcoal,#4A403A)]">
            Something interrupted loading the page (for example, a recent app
            update). Your books, notes, highlights, bookmarks, and reading
            progress stored on this device are completely safe.
          </p>
          {this.state.errorMessage && (
            <p className="rounded-lg bg-[var(--site-bg,#F6EFE7)] px-3 py-2 text-xs text-[var(--site-muted,#6B5E55)] break-words">
              {this.state.errorMessage}
            </p>
          )}
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="rounded-xl bg-[var(--site-terracotta-strong,#9E4A2F)] px-4 py-2.5 text-sm font-medium text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Reload page
            </button>
          </div>
        </div>
      </main>
    );
  }
}
