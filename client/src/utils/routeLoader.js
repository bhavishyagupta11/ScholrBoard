import { lazy } from 'react';

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
];

export function isChunkLoadError(error) {
  const message = String(error?.message || error || '');
  const name = String(error?.name || '');
  return (
    name === 'ChunkLoadError' ||
    CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message))
  );
}

/**
 * Wraps React.lazy with single-flight caching, one transient retry, and a
 * safe `.preload()` helper so navigation targets can be warmed on idle or hover.
 */
export function lazyWithPreload(importer) {
  let inflightPromise = null;

  const loadWithRetry = async () => {
    try {
      return await importer();
    } catch (firstErr) {
      if (!isChunkLoadError(firstErr)) {
        throw firstErr;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
      try {
        return await importer();
      } catch (secondErr) {
        inflightPromise = null;
        throw secondErr;
      }
    }
  };

  const load = () => {
    if (!inflightPromise) {
      inflightPromise = loadWithRetry().catch((err) => {
        inflightPromise = null;
        throw err;
      });
    }
    return inflightPromise;
  };

  const Component = lazy(load);
  Component.preload = () => load().catch(() => null);
  return Component;
}

/**
 * Schedules a non-urgent prefetch task using requestIdleCallback when available.
 */
export function scheduleIdlePrefetch(callback, timeout = 100) {
  if (typeof window === 'undefined') return () => {};
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback, { timeout });
    return () => window.cancelIdleCallback(id);
  }
  const timerId = window.setTimeout(callback, 16);
  return () => window.clearTimeout(timerId);
}
