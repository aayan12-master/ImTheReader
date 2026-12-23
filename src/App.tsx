import React, { Suspense, lazy, useCallback, useState } from 'react';
import { RouterProvider, useRouter } from './context/RouterContext';
import { ThemeProvider } from './context/ThemeContext';
import { LibraryProvider } from './context/LibraryContext';
import { SyncProvider } from './context/SyncContext';
import { AppShell } from './components/layout/AppShell';
import { HomePage } from './pages/HomePage';

const ReaderPage = lazy(() =>
  import('./pages/ReaderPage').then((m) => ({ default: m.ReaderPage }))
);
const LibraryPage = lazy(() =>
  import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage }))
);
const BookDetailsPage = lazy(() =>
  import('./pages/BookDetailsPage').then((m) => ({ default: m.BookDetailsPage }))
);
const NotesPage = lazy(() =>
  import('./pages/NotesPage').then((m) => ({ default: m.NotesPage }))
);
const StatsPage = lazy(() =>
  import('./pages/StatsPage').then((m) => ({ default: m.StatsPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const ImportModal = lazy(() =>
  import('./components/layout/ImportModal').then((m) => ({ default: m.ImportModal }))
);

const PageFallback: React.FC<{ label?: string }> = ({ label = 'Loading view…' }) => (
  <div className="py-20 text-center text-xs uppercase tracking-widest text-[var(--site-muted)]">
    {label}
  </div>
);

const AppRouterView: React.FC = () => {
  const { route } = useRouter();
  const [importOpen, setImportOpen] = useState(false);
  const [importMounted, setImportMounted] = useState(false);
  const [queuedFiles, setQueuedFiles] = useState<File[] | null>(null);

  const handleOpenImport = useCallback((files?: File[]) => {
    setImportMounted(true);
    setQueuedFiles(files ?? null);
    setImportOpen(true);
  }, []);

  const handleOpenImportDefault = useCallback(() => {
    handleOpenImport();
  }, [handleOpenImport]);

  const handleCloseImport = useCallback(() => {
    setImportOpen(false);
    setQueuedFiles(null);
  }, []);

  if (route.name === 'reader') {
    return (
      <Suspense
        fallback={
          <div className="h-dvh flex items-center justify-center bg-[var(--site-bg)] text-sm text-[var(--site-charcoal)]">
            Opening reading room…
          </div>
        }
      >
        <ReaderPage bookId={route.bookId} jump={route.jump} />
      </Suspense>
    );
  }

  let content: React.ReactNode;
  switch (route.name) {
    case 'home':
      content = <HomePage onOpenImport={handleOpenImportDefault} />;
      break;
    case 'library':
      content = <LibraryPage onOpenImport={handleOpenImport} />;
      break;
    case 'book':
      content = <BookDetailsPage bookId={route.bookId} />;
      break;
    case 'notes':
      content = <NotesPage />;
      break;
    case 'stats':
      content = <StatsPage />;
      break;
    case 'settings':
      content = <SettingsPage />;
      break;
  }

  return (
    <>
      <AppShell onOpenImport={handleOpenImport}>
        <Suspense fallback={<PageFallback />}>{content}</Suspense>
      </AppShell>
      {importMounted && (
        <Suspense fallback={null}>
          <ImportModal
            open={importOpen}
            initialFiles={queuedFiles}
            onClose={handleCloseImport}
          />
        </Suspense>
      )}
    </>
  );
};

export const App: React.FC = () => {
  return (
    <ThemeProvider>
      <LibraryProvider>
        <SyncProvider>
          <RouterProvider>
            <AppRouterView />
          </RouterProvider>
        </SyncProvider>
      </LibraryProvider>
    </ThemeProvider>
  );
};

export default App;
