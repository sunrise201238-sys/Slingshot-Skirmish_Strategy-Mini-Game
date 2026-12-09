// Registers the offline service worker (see client/public/sw.js) so the
// offline modes (VS Bot / Hotseat) load without waking the online server.
// Registration is production-only: in dev the Vite server streams modules that
// change constantly, and a cache-first worker would serve stale code.
export function registerOfflineSupport(): void {
  if (!import.meta.env.PROD) return;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // The page opens from the worker's cache, so after a deploy it is the old
  // build, while the new one downloads behind it; sw.js then takes over open
  // pages at once. Reload onto the new build then, unless the player has
  // already touched the page: their game is never cut short, and the new build
  // opens next time instead. A page no worker controlled at load is a first
  // visit, already the newest build.
  const openedFromCache = navigator.serviceWorker.controller !== null;
  let touched = false;
  const markTouched = () => {
    touched = true;
  };
  window.addEventListener('pointerdown', markTouched, { capture: true, once: true });
  window.addEventListener('keydown', markTouched, { capture: true, once: true });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (openedFromCache && !touched) {
      window.location.reload();
    }
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Offline support unavailable:', error);
    });
  });
}
