/**
 * geminiModels.js — Pure Gemini model constants and allowlist/deprecation policy.
 *
 * Kept free of dotenv/startup side effects so controllers and unit tests can
 * share a single source of truth without mutating process.env during imports.
 */
export const DEPRECATED_GEMINI_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-2.0-flash',
  'gemini-2.5-flash-lite', // Retired (HTTP 404 Not Found)
  'gemini-3.5-flash', // Deprecated per Google docs: auto-routed to gemini-3.6-flash
  'gemini-flash-lite-latest',
]);

export const DEFAULT_GEMINI_PRIMARY_MODEL = 'gemini-3.8-flash';
export const DEFAULT_GEMINI_FALLBACK_MODELS =
  'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.1-flash-lite-preview,gemini-3-flash-preview,gemini-3.6-flash';
