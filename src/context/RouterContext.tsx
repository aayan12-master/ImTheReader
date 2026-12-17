import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

export type AppRoute =
  | { name: 'home' }
  | { name: 'library' }
  | { name: 'notes' }
  | { name: 'stats' }
  | { name: 'settings' }
  | { name: 'book'; bookId: string }
  | {
      name: 'reader';
      bookId: string;
      jump?: {
        cfi?: string;
        page?: number;
        chapter?: number;
        offset?: number;
        paragraph?: number;
        ratio?: number;
        highlightId?: string;
        bookmarkId?: string;
      };
    };

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseHash(rawHash: string): AppRoute {
  const cleaned = rawHash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = cleaned.split('?');
  const segments = pathPart.split('/').filter(Boolean);
  const params = new URLSearchParams(queryPart ?? '');

  if (segments.length === 0) return { name: 'home' };

  switch (segments[0]) {
    case 'library':
      return { name: 'library' };
    case 'notes':
      return { name: 'notes' };
    case 'stats':
      return { name: 'stats' };
    case 'settings':
      return { name: 'settings' };
    case 'book':
      if (segments[1]) {
        return {
          name: 'book',
          bookId: decodeURIComponent(segments[1]),
        };
      }
      return { name: 'library' };
    case 'read':
      if (segments[1]) {
        return {
          name: 'reader',
          bookId: decodeURIComponent(segments[1]),
          jump: {
            cfi: params.get('cfi') ?? undefined,
            page: parseOptionalNumber(params.get('page')),
            chapter: parseOptionalNumber(params.get('chapter')),
            offset: parseOptionalNumber(params.get('offset')),
            paragraph: parseOptionalNumber(params.get('para')),
            ratio: parseOptionalNumber(params.get('ratio')),
            highlightId: params.get('hl') ?? undefined,
            bookmarkId: params.get('bm') ?? undefined,
          },
        };
      }
      return { name: 'library' };
    default:
      return { name: 'home' };
  }
}

export function buildRouteHash(route: AppRoute): string {
  switch (route.name) {
    case 'home':
      return '#/';
    case 'library':
      return '#/library';
    case 'notes':
      return '#/notes';
    case 'stats':
      return '#/stats';
    case 'settings':
      return '#/settings';
    case 'book':
      return `#/book/${encodeURIComponent(route.bookId)}`;
    case 'reader': {
      const base = `#/read/${encodeURIComponent(route.bookId)}`;
      const qs = new URLSearchParams();
      if (route.jump?.cfi) qs.set('cfi', route.jump.cfi);
      if (route.jump?.page !== undefined) qs.set('page', String(route.jump.page));
      if (route.jump?.chapter !== undefined)
        qs.set('chapter', String(route.jump.chapter));
      if (route.jump?.offset !== undefined)
        qs.set('offset', String(route.jump.offset));
      if (route.jump?.paragraph !== undefined)
        qs.set('para', String(route.jump.paragraph));
      if (route.jump?.ratio !== undefined)
        qs.set('ratio', String(route.jump.ratio));
      if (route.jump?.highlightId) qs.set('hl', route.jump.highlightId);
      if (route.jump?.bookmarkId) qs.set('bm', route.jump.bookmarkId);
      const qStr = qs.toString();
      return qStr ? `${base}?${qStr}` : base;
    }
  }
}

interface RouterContextValue {
  route: AppRoute;
  navigate: (route: AppRoute) => void;
  goBack: () => void;
}

const RouterContext = createContext<RouterContextValue | null>(null);

export const RouterProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [route, setRoute] = useState<AppRoute>(() =>
    parseHash(window.location.hash)
  );

  useEffect(() => {
    if (/^#\/discover(?:\/|\?|$)/i.test(window.location.hash)) {
      window.history.replaceState(null, '', '#/');
      setRoute({ name: 'home' });
    }
    const syncFromHash = () => {
      if (/^#\/discover(?:\/|\?|$)/i.test(window.location.hash)) {
        window.history.replaceState(null, '', '#/');
      }
      setRoute(parseHash(window.location.hash));
      window.scrollTo({ top: 0, behavior: 'auto' });
    };
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, []);

  const navigate = useCallback((nextRoute: AppRoute) => {
    const targetHash = buildRouteHash(nextRoute);
    if (window.location.hash === targetHash) {
      setRoute((prev) =>
        buildRouteHash(prev) === targetHash ? prev : nextRoute
      );
    } else {
      window.location.hash = targetHash;
    }
  }, []);

  const goBack = useCallback(() => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      navigate({ name: 'home' });
    }
  }, [navigate]);

  const value = useMemo<RouterContextValue>(
    () => ({ route, navigate, goBack }),
    [route, navigate, goBack]
  );

  return (
    <RouterContext.Provider value={value}>
      {children}
    </RouterContext.Provider>
  );
};

export function useRouter(): RouterContextValue {
  const ctx = useContext(RouterContext);
  if (!ctx) throw new Error('useRouter must be used inside RouterProvider');
  return ctx;
}
