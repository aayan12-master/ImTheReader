import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/index.css';
import App from './App';
import { ErrorBoundary, PRELOAD_RELOAD_KEY } from './components/layout/ErrorBoundary';

const PRELOAD_RELOAD_COOLDOWN_MS = 60_000;

window.addEventListener('vite:preloadError', (event) => {
  let lastReloadAt = 0;
  try {
    lastReloadAt = Number(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY) || '0');
  } catch {
    return;
  }

  const now = Date.now();
  if (Number.isFinite(lastReloadAt) && now - lastReloadAt < PRELOAD_RELOAD_COOLDOWN_MS) {
    // Already reloaded once recently; let the error reject into ErrorBoundary instead of looping.
    return;
  }

  try {
    window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now));
  } catch {
    return;
  }

  event.preventDefault();
  window.location.reload();
});

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .catch(() => undefined);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
