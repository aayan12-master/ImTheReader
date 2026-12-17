import type { WebsiteAppearance } from '../types';

export function resolveWebsiteTheme(
  appearance: WebsiteAppearance
): 'cream' | 'dark' {
  if (appearance === 'system') {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    ) {
      return 'dark';
    }
    return 'cream';
  }
  return appearance;
}

export function applyWebsiteDocumentAttributes(params: {
  appearance: WebsiteAppearance;
  reducedMotion: boolean;
  highContrastFocus: boolean;
  largerTouchTargets?: boolean;
}): 'cream' | 'dark' {
  const resolved = resolveWebsiteTheme(params.appearance);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.setAttribute('data-site-theme', resolved);
    root.setAttribute(
      'data-reduced-motion',
      params.reducedMotion ? 'true' : 'false'
    );
    root.setAttribute(
      'data-high-contrast-focus',
      params.highContrastFocus ? 'true' : 'false'
    );
    root.setAttribute(
      'data-larger-touch-targets',
      params.largerTouchTargets ? 'true' : 'false'
    );
  }
  return resolved;
}
