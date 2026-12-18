/**
 * Auth session cache helpers that cross-check cached user state against
 * the JWT claims in localStorage so stale or mismatched cache entries
 * cannot briefly expose another portal while /api/auth/me is loading.
 */

export function parseJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const json = new TextDecoder().decode(bytes);
    const payload = JSON.parse(json);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

export function isJwtExpired(payload, nowMs = Date.now()) {
  return Boolean(payload && typeof payload.exp === 'number' && payload.exp * 1000 <= nowMs);
}

export function getValidatedCachedUser(token, cachedUser, nowMs = Date.now()) {
  if (!token || typeof token !== 'string') {
    return { tokenValid: false, hasToken: false, user: null, reason: 'missing_token' };
  }
  const payload = parseJwtPayload(token);
  if (!payload || !payload.role) {
    return { tokenValid: false, hasToken: false, user: null, reason: 'malformed_token' };
  }
  if (isJwtExpired(payload, nowMs)) {
    return { tokenValid: false, hasToken: false, user: null, reason: 'expired_token' };
  }

  if (!cachedUser || typeof cachedUser !== 'object' || !cachedUser.role) {
    return { tokenValid: true, hasToken: true, user: null, reason: 'no_cached_user' };
  }

  if (cachedUser.role !== payload.role) {
    return { tokenValid: true, hasToken: true, user: null, reason: 'role_mismatch' };
  }

  const tokenUserId = payload.userId || payload._id;
  if (tokenUserId && cachedUser._id && String(cachedUser._id) !== String(tokenUserId)) {
    return { tokenValid: true, hasToken: true, user: null, reason: 'id_mismatch' };
  }

  return { tokenValid: true, hasToken: true, user: cachedUser, reason: 'matched' };
}

export function getSafeInitialAuthState(readToken, readCachedUser, clearCache, nowMs = Date.now()) {
  const token = readToken();
  const cached = token ? readCachedUser() : null;
  const validated = getValidatedCachedUser(token, cached, nowMs);
  if (!validated.tokenValid) {
    if (typeof clearCache === 'function') clearCache();
    return { user: null, loading: false, reason: validated.reason };
  }
  return { user: validated.user, loading: true, reason: validated.reason };
}
