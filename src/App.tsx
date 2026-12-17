import React, { Suspense, lazy, useState } from 'react';
import { RouterProvider, useRouter } from './context/RouterContext';
import { ThemeProvider } from './context/ThemeContext';
import { LibraryProvider } from './context/LibraryContext';
import { AppShell } from './components/layout/AppShell';
import { ImportModal } from './components/layout/ImportModal';
import { HomePage } from './pages/HomePage';
import { LibraryPage } from './pages/LibraryPage';
import { BookDetailsPage } from './pages/BookDetailsPage';
import { NotesPage } from './pages/NotesPage';
import { StatsPage } from './pages/StatsPage';
import { SettingsPage } from './pages/SettingsPage';

const ReaderPage = lazy(() =>
  import('./pages/ReaderPage').then((m) => ({ default: m.ReaderPage }))
);

const AppRouterView: React.FC = () => {
  const { route } = useRouter();
  const [importOpen, setImportOpen] = useState(false);
  const [queuedFiles, setQueuedFiles] = useState<File[] | null>(null);

  const handleOpenImport = (files?: File[]) => {
    setQueuedFiles(files ?? null);
    setImportOpen(true);
  };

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
      content = <HomePage onOpenImport={() => handleOpenImport()} />;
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
      <AppShell onOpenImport={handleOpenImport}>{content}</AppShell>
      <ImportModal
        open={importOpen}
        initialFiles={queuedFiles}
        onClose={() => {
          setImportOpen(false);
          setQueuedFiles(null);
        }}
      />
    </>
  );
};

export const App: React.FC = () => {
  return (
    <ThemeProvider>
      <LibraryProvider>
        <RouterProvider>
          <AppRouterView />
        </RouterProvider>
      </LibraryProvider>
    </ThemeProvider>
  );
};

export default App;
