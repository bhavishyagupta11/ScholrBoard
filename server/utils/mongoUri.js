/**
 * Extracts the database name path segment from a MongoDB connection URI
 * without exposing credentials or query parameters.
 */
export function extractMongoDatabaseName(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  try {
    const parsed = new URL(uri.trim());
    return parsed.pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    const cleaned = uri.trim().split('?')[0];
    const lastSlash = cleaned.lastIndexOf('/');
    return lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : '';
  }
}
