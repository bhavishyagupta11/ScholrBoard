/**
 * verify-staging-acceptance.mjs — Non-destructive multi-role hosted staging acceptance verifier.
 *
 * Security & isolation guarantees:
 *   - Strictly rejects non-HTTPS URLs and production hostnames.
 *   - Never reads `server/.env` or logs passwords, tokens, connection strings, or raw emails.
 *   - Never calls any destructive database reset helpers.
 *
 * Required environment variables:
 *   - SCHOLR_QA_STAGING_API_URL        (e.g. https://scholrboard-staging.onrender.com/api)
 *   - SCHOLR_QA_STAGING_FRONTEND_URL   (e.g. https://scholr-board-staging.vercel.app)
 *   - QA_ADMIN_EMAIL
 *   - QA_ADVISOR_EMAIL
 *   - QA_COORDINATOR_EMAIL
 *   - SCHOLR_QA_STUDENT_EMAIL
 *   - QA_SEED_PASSWORD                 (or role-specific *_PASSWORD overrides)
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROD_HOSTS = new Set([
  'scholrboard.onrender.com',
  'scholr-board-luru.vercel.app',
  'scholr-board-360.vercel.app',
]);

export function validateStagingTargets(apiBase, frontendUrl) {
  for (const [label, raw] of [['SCHOLR_QA_STAGING_API_URL', apiBase], ['SCHOLR_QA_STAGING_FRONTEND_URL', frontendUrl]]) {
    if (!raw || !String(raw).trim()) {
      throw new Error(`Missing required staging target: ${label}`);
    }
    let parsed;
    try {
      parsed = new URL(String(raw).trim());
    } catch {
      throw new Error(`Invalid URL for ${label}`);
    }
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || PROD_HOSTS.has(host)) {
      throw new Error(`Refusing non-HTTPS or production host for ${label}: ${host}`);
    }
  }
  if (!String(apiBase).trim().endsWith('/api')) {
    throw new Error('SCHOLR_QA_STAGING_API_URL must end with /api');
  }
}

async function apiCall(apiBase, pathname, { method = 'GET', token, body, timeoutMs = 60_000 } = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  let payload = body;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${apiBase}${pathname}`, {
    method,
    headers,
    body: payload,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { rawLength: text.length };
  }
  const requestId = res.headers.get('rndr-id') || res.headers.get('x-request-id') || res.headers.get('cf-ray') || null;
  return { method, pathname, status: res.status, ok: res.ok, requestId, json };
}

export function sanitizeApiBody(json) {
  if (!json || typeof json !== 'object') return { success: null, code: null, message: null };
  const msg = typeof json.message === 'string'
    ? json.message.slice(0, 160)
    : (json.rawLength != null ? `[non-JSON body: ${json.rawLength} bytes]` : null);
  return {
    success: typeof json.success === 'boolean' ? json.success : null,
    code: typeof json.code === 'string' ? json.code : null,
    message: msg,
  };
}

export function formatApiFailure(res, context) {
  const safe = sanitizeApiBody(res?.json);
  const endpoint = `${res?.method || 'HTTP'} ${res?.pathname || '(unknown)'}`;
  return (
    `${context} (${endpoint}, got HTTP ${res?.status ?? 'unknown'}, `
    + `requestId=${res?.requestId || 'none'}, code=${safe.code || 'none'}, `
    + `message=${JSON.stringify(safe.message)})`
  );
}

export function assertApiStatus(res, expectedStatus, context) {
  const expectedList = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  if (!res || !expectedList.includes(res.status)) {
    throw new Error(formatApiFailure(res, `${context} [expected HTTP ${expectedList.join('/')}]`));
  }
  return res;
}

export function assertTicketReplyResponse(res) {
  assertApiStatus(res, 201, 'Admin ticket reply failed');
  if (res.json?.success !== true || !res.json?.ticketMessage?._id) {
    throw new Error(formatApiFailure(res, 'Admin ticket reply response missing ticketMessage._id'));
  }
  return res;
}

function logStepPass(stepLabel, summary = '') {
  const suffix = summary ? ` — ${summary}` : '';
  console.log(`[PASS ${stepLabel}]${suffix}`);
}

async function loginRole(apiBase, email, password, portalRole) {
  const res = await apiCall(apiBase, '/auth/login', {
    method: 'POST',
    body: { email, password, portalRole },
  });
  assertApiStatus(res, 200, `Sign-in failed for role ${portalRole}`);
  if (!res.json?.token) {
    throw new Error(formatApiFailure(res, `Sign-in response missing token for role ${portalRole}`));
  }
  return { token: res.json.token, user: res.json.user };
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

export function isProfileFieldVerified(profile, field) {
  if (!profile || profile[field] == null) return false;
  const record = profile.academicVerification?.[field];
  return record?.value === profile[field] && Boolean(record?.verifiedBy && record?.verifiedAt);
}

export async function prepareUnverifiedAcademicState({
  requestFn,
  studentId,
  adminToken,
  studentToken,
  targetValues = { gpa: 8.8, gpaScale: 10, graduationYear: 2027, attendanceOverall: 92 },
}) {
  const preRes = assertApiStatus(await requestFn('/profile/me', { token: studentToken }), 200, 'Pre-check student profile fetch failed');
  const preProfile = preRes.json?.profile || {};
  if (preProfile.gpaScale != null && preProfile.gpaScale !== targetValues.gpaScale) {
    assertApiStatus(await requestFn(`/profile/${studentId}/gpa-scale`, {
      method: 'PUT',
      token: adminToken,
      body: { gpaScale: targetValues.gpaScale, reason: `Reset staging QA scale to ${targetValues.gpaScale}.0 before run` },
    }), 200, `Pre-run admin gpaScale=${targetValues.gpaScale} reset failed`);
  }

  const currentRes = assertApiStatus(await requestFn('/profile/me', { token: studentToken }), 200, 'Post-scale student profile fetch failed');
  const current = currentRes.json?.profile || {};
  const fieldsToReset = ['gpa', 'graduationYear', 'attendanceOverall'];
  const needsIntermediateChange = fieldsToReset.some(
    (field) => isProfileFieldVerified(current, field) || (current[field] ?? null) === targetValues[field]
  );

  if (needsIntermediateChange) {
    const interim = {
      gpa: (current.gpa ?? null) === 8.7 ? 8.6 : 8.7,
      graduationYear: (current.graduationYear ?? null) === 2028 ? 2029 : 2028,
      attendanceOverall: (current.attendanceOverall ?? null) === 91 ? 90 : 91,
    };
    const interimRes = assertApiStatus(await requestFn('/profile/me', {
      method: 'PUT',
      token: studentToken,
      body: interim,
    }), 200, 'Pre-run academic verification invalidation update failed');
    const interimProfile = interimRes.json?.profile;
    for (const field of fieldsToReset) {
      assert(!isProfileFieldVerified(interimProfile, field), `Pre-run interim edit failed to clear ${field} verification`);
    }
  }

  const targetRes = assertApiStatus(await requestFn('/profile/me', {
    method: 'PUT',
    token: studentToken,
    body: targetValues,
  }), 200, 'Profile academic update failed');
  const freshRes = assertApiStatus(await requestFn('/profile/me', { token: studentToken }), 200, 'Post-update profile verification check failed');
  const freshProfile = freshRes.json?.profile || targetRes.json?.profile;
  for (const field of fieldsToReset) {
    assert(!isProfileFieldVerified(freshProfile, field), `Unverified precondition failed: profile.${field} remained verified before negative test`);
  }
  return freshProfile;
}

async function buildSamplePdfBytes() {
  const text = 'ScholrBoard Staging QA Synthetic Resume - CSE BTech 2027 Full Stack Node React MongoDB';
  const streamContent = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n',
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n',
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n',
    `4 0 obj<< /Length ${streamContent.length} >>stream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

export function stripTerminalControlSequences(rawInput) {
  return String(rawInput || '')
    .replace(/\u001b\[200~/g, '')
    .replace(/\u001b\[201~/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\[200~/g, '')
    .replace(/\[201~/g, '')
    .replace(/[\u0000-\u0009\u000b-\u000c\u000e-\u001f\u007f]/g, '');
}

export function extractResetToken(rawInput, depth = 0) {
  if (depth > 3) return '';
  const cleaned = stripTerminalControlSequences(rawInput).trim();
  if (!cleaned) return '';

  // Unwrap URL wrapped inside <...>, quotes, or surrounding email text
  const urlMatch = cleaned.match(/https?:\/\/[^\s<>"')]+/i);
  const candidate = (urlMatch ? urlMatch[0] : cleaned).replace(/[\s\r\n]+/g, '');

  try {
    const parsed = new URL(candidate);
    const direct = parsed.searchParams.get('token')?.trim();
    if (direct) return direct;
    for (const param of ['url', 'u', 'target', 'redirect', 'dest', 'q']) {
      const nested = parsed.searchParams.get(param);
      if (nested) {
        const extracted = extractResetToken(nested, depth + 1);
        if (extracted) return extracted;
      }
    }
    return '';
  } catch {
    const paramMatch = cleaned.match(/(?:^|[?&#;\s])token(?:=|%3D)\s*([0-9a-fA-F]{64}|[^\s&#<>"'\]\\]+)/i);
    if (paramMatch?.[1]) {
      return paramMatch[1].trim();
    }
    const hexMatch = cleaned.match(/\b([0-9a-fA-F]{64})\b/);
    if (hexMatch?.[1]) {
      return hexMatch[1];
    }
    // Preserve unit-test non-URL short raw token fallback (e.g. 'rawtoken99') if free of URL fragments
    if (!/[/?&=:<>\s]/.test(cleaned)) {
      return cleaned;
    }
    return '';
  }
}

export function assertMatchingItemEligible(entry, context = 'Matching item') {
  assert(Boolean(entry), `${context}: matching entry missing from response`);
  if (entry.isEligible !== true || entry.ineligibilityReason != null) {
    throw new Error(
      `${context}: expected isEligible===true and no ineligibilityReason, got `
      + `isEligible=${JSON.stringify(entry.isEligible)}, `
      + `eligibilityCode=${JSON.stringify(entry.eligibilityCode || null)}, `
      + `pendingVerificationFields=${JSON.stringify(entry.pendingVerificationFields || [])}, `
      + `ineligibilityReason=${JSON.stringify(entry.ineligibilityReason || null)}`
    );
  }
}

export function sanitizeSecretError(msg) {
  if (!msg) return null;
  return String(msg)
    .replace(/GITHUB_TOKEN/gi, 'server provider authorization')
    .replace(/gh[pousr]_[A-Za-z0-9_]{8,}/g, '[REDACTED_PAT]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

export function assertGithubSyncedProfile(profile, syncJson = null, requestId = 'none') {
  const ghState = profile?.platformSyncStates?.github || {};
  const rawGh = profile?.codingStats?.rawMetrics?.github || {};
  const breakdown = profile?.scoreBreakdown || {};
  const syncStatus = (!syncJson?.cooldown && syncJson?.syncStatus) || ghState.syncStatus || 'UNKNOWN';
  const isSynced = syncStatus === 'SYNCED'
    && syncJson?.partial !== true
    && rawGh.calendarAvailable === true
    && rawGh.prSearchAvailable === true;

  if (!isSynced) {
    const failingRequests = [];
    if (rawGh.calendarAvailable !== true || rawGh.calendarError || ghState.calendarSyncError) {
      failingRequests.push(`GraphQL contributionCalendar: ${sanitizeSecretError(rawGh.calendarError || ghState.calendarSyncError) || 'unavailable'}`);
    }
    if (rawGh.prSearchAvailable !== true || rawGh.prsError) {
      failingRequests.push(`GraphQL/Search PR & issue analytics: ${sanitizeSecretError(rawGh.prsError) || 'unavailable'}`);
    }
    if (failingRequests.length === 0) {
      failingRequests.push(sanitizeSecretError(syncJson?.message || ghState.error || profile?.lastSyncError) || 'unknown provider state');
    }
    throw new Error(
      `GitHub sync did not reach SYNCED (status=${syncStatus}, partial=${Boolean(syncJson?.partial)}, `
      + `cooldown=${Boolean(syncJson?.cooldown)}, errorCode=${ghState.errorCode || rawGh.errorCode || 'none'}, `
      + `requestId=${requestId}, details=${failingRequests.join(' | ')})`
    );
  }

  assert(!/GITHUB_TOKEN/i.test(JSON.stringify(syncJson || {})), 'Sync response leaked GITHUB_TOKEN string');
  assert(!/GITHUB_TOKEN/i.test(String(profile?.lastSyncError || ghState.error || '')), 'Profile sync error leaked GITHUB_TOKEN string');
  assert(Boolean(ghState.lastSuccessfulSync), 'Expected platformSyncStates.github.lastSuccessfulSync to be recorded');
  assert(Number(breakdown.githubWeight || 0) > 0, `Expected scoreBreakdown.githubWeight > 0, got ${breakdown.githubWeight}`);
  assert(profile?.developerScore != null && profile.developerScore > 0, `Expected refreshed developerScore > 0, got ${profile?.developerScore}`);
  return {
    syncStatus,
    githubWeight: breakdown.githubWeight,
    developerScore: profile.developerScore,
    githubScore: profile.githubScore ?? 0,
    calendarAvailable: rawGh.calendarAvailable,
    prSearchAvailable: rawGh.prSearchAvailable,
  };
}

export function assertScholarshipMatchEligible(entry, context = '3.6/4.0 student vs 3.4/4.0 threshold') {
  assertMatchingItemEligible(entry, context);
}

export function assertDashboardRecommendationsResponse(res, requestIdFallback = 'none') {
  assertApiStatus(res, 200, 'Fetch student AI dashboard recommendations failed');
  const reqId = res?.requestId || requestIdFallback;
  const recs = res?.json?.recommendations;
  if (res?.json?.success !== true || !Array.isArray(recs) || recs.length === 0) {
    throw new Error(
      `Dashboard AI recommendations must return success=true and a non-empty array `
      + `(requestId=${reqId}, success=${JSON.stringify(res?.json?.success ?? null)}, `
      + `type=${recs === null ? 'null' : Array.isArray(recs) ? `array(${recs.length})` : typeof recs})`
    );
  }
  for (let i = 0; i < recs.length; i += 1) {
    const rec = recs[i];
    if (!rec || typeof rec !== 'object' || typeof rec.text !== 'string' || !rec.text.trim()) {
      throw new Error(`Dashboard AI recommendation[${i}] missing non-empty text (requestId=${reqId})`);
    }
    const prio = typeof rec.priority === 'string' ? rec.priority.trim().toLowerCase() : '';
    if (!['high', 'medium', 'low'].includes(prio)) {
      throw new Error(`Dashboard AI recommendation[${i}] invalid priority ${JSON.stringify(rec.priority)} (requestId=${reqId})`);
    }
  }
  return {
    count: recs.length,
    degraded: Boolean(res?.json?.degraded),
    requestId: reqId,
  };
}

const addSafeListener = (target, event, handler) => {
  if (target && typeof target.on === 'function') {
    target.on(event, handler);
  }
};

const removeSafeListener = (target, event, handler) => {
  if (!target) return;
  if (typeof target.off === 'function') target.off(event, handler);
  else if (typeof target.removeListener === 'function') target.removeListener(event, handler);
};

/**
 * Execute a UI navigation/submission action with pre-registered response and page-lifecycle listeners.
 * Never leaves an unawaited Playwright waitForResponse promise that can emit an unhandledRejection
 * if the action fails or browser cleanup closes the page.
 */
export function matchApiEndpointResponse(res, endpointPathname, expectedMethod = 'GET', apiBase = '') {
  try {
    const url = typeof res?.url === 'function' ? res.url() : String(res?.url || '');
    if (!url) return false;
    const req = typeof res?.request === 'function' ? res.request() : null;
    const actualMethod = req
      ? (typeof req.method === 'function' ? req.method() : req.method)
      : (typeof res?.method === 'function' ? res.method() : res?.method);
    if (expectedMethod && String(actualMethod || '').toUpperCase() !== String(expectedMethod).toUpperCase()) {
      return false;
    }
    const parsed = new URL(url, 'https://placeholder.local');
    if (apiBase) {
      try {
        const expectedOrigin = new URL(apiBase).origin;
        if (/^https?:/i.test(url) && parsed.origin !== expectedOrigin) {
          return false;
        }
      } catch {
        // Ignore unparseable apiBase in unit stubs
      }
    }
    const target = endpointPathname.startsWith('/') ? endpointPathname : `/${endpointPathname}`;
    return parsed.pathname === target || parsed.pathname.endsWith(target);
  } catch {
    return false;
  }
}

export function extractRenderableChatSnippet(markdownText) {
  const lines = String(markdownText || '')
    .split(/\r?\n/)
    .map((line) => line
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/, '')
      .replace(/[*_#`>~|[\]()]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const preferred = lines.find((line) => line.length >= 12 && line.split(' ').length >= 2) || lines[0];
  return preferred.split(' ').slice(0, 4).join(' ');
}

export async function cleanupUploadedResumeIds({
  apiBase,
  uploadedIds,
  withdrawnIds = new Set(),
  token,
  requestFn = apiCall,
} = {}) {
  const uniqueIds = [...new Set(Array.isArray(uploadedIds) ? uploadedIds : [...(uploadedIds || [])])].filter(Boolean);
  const attempted = [];
  const skipped = [];
  for (const id of uniqueIds) {
    if (withdrawnIds.has(id)) {
      skipped.push(id);
      continue;
    }
    attempted.push(id);
    await requestFn(apiBase, `/documents/resume/${id}`, { method: 'DELETE', token }).catch(() => {});
  }
  return { attempted, skipped };
}

export async function awaitResponseAcrossAction(page, {
  predicate,
  requestPredicate = null,
  actionFn,
  timeoutMs = 75_000,
  phaseLabel = 'response_wait',
  earlySettleCheckFn = null,
} = {}) {
  if (!page || page.isClosed?.()) {
    throw new Error(`Target page was closed before ${phaseLabel}`);
  }

  let matched = null;
  let lifecycleErr = null;
  let notifyChange = null;
  let matchedRequestCount = 0;
  const failedRequests = [];
  const effectiveRequestPredicate = typeof requestPredicate === 'function' ? requestPredicate : predicate;

  const sanitizeReqDescriptor = (req) => {
    const rawUrl = typeof req?.url === 'function' ? req.url() : String(req?.url || '');
    let pathname = 'unknown';
    try {
      pathname = new URL(rawUrl, 'https://placeholder.local').pathname;
    } catch {
      pathname = 'unknown';
    }
    const method = typeof req?.method === 'function' ? req.method() : String(req?.method || 'UNKNOWN');
    return `${String(method).toUpperCase()} ${pathname}`;
  };

  const matchRequest = (req) => {
    try {
      return Boolean(effectiveRequestPredicate(req));
    } catch {
      return false;
    }
  };

  const onRequest = (req) => {
    if (matchRequest(req)) {
      matchedRequestCount += 1;
    }
  };

  const onRequestFailed = (req) => {
    if (!matchRequest(req)) return;
    const rawFailure = typeof req?.failure === 'function' ? req.failure() : req?.failure;
    const reason = rawFailure?.errorText || (typeof rawFailure === 'string' ? rawFailure : 'unknown');
    failedRequests.push(`${sanitizeReqDescriptor(req)}: ${reason}`);
  };

  const wake = () => {
    if (notifyChange) {
      const fn = notifyChange;
      notifyChange = null;
      fn();
    }
  };

  const context = typeof page.context === 'function' ? page.context() : null;
  const browser = typeof context?.browser === 'function' ? context.browser() : null;

  const onResponse = (res) => {
    if (matched) return;
    let ok = false;
    try {
      ok = Boolean(predicate(res));
    } catch {
      ok = false;
    }
    if (!ok) return;
    const status = typeof res.status === 'function' ? res.status() : res.status;
    const headers = typeof res.headers === 'function' ? res.headers() : {};
    const requestId = headers['rndr-id'] || headers['x-request-id'] || 'none';
    const req = typeof res.request === 'function' ? res.request() : null;
    const requestMethod = req
      ? (typeof req.method === 'function' ? req.method() : req.method)
      : (typeof res.method === 'function' ? res.method() : res.method);
    let requestPostData = null;
    try {
      if (req && typeof req.postDataJSON === 'function') {
        requestPostData = req.postDataJSON();
      } else if (req && typeof req.postData === 'function') {
        const rawPost = req.postData();
        requestPostData = rawPost ? JSON.parse(rawPost) : null;
      } else if (res.requestPostData !== undefined) {
        requestPostData = res.requestPostData;
      }
    } catch {
      requestPostData = null;
    }
    const jsonPromise = typeof res.json === 'function'
      ? Promise.resolve().then(() => res.json()).catch(() => null)
      : Promise.resolve(res.body ?? null);
    matched = {
      status,
      headers,
      requestId,
      requestMethod,
      requestPostData,
      jsonPromise,
      url: typeof res.url === 'function' ? res.url() : '',
    };
    wake();
  };

  const recordLifecycle = (reason) => {
    if (!lifecycleErr) {
      lifecycleErr = new Error(`${reason} during ${phaseLabel}`);
    }
    wake();
  };

  const onPageClose = () => recordLifecycle('Target page was closed');
  const onPageCrash = () => recordLifecycle('Target page crashed');
  const onContextClose = () => recordLifecycle('Target browser context was closed');
  const onBrowserDisconnected = () => recordLifecycle('Target browser disconnected');

  addSafeListener(page, 'request', onRequest);
  addSafeListener(page, 'requestfailed', onRequestFailed);
  addSafeListener(page, 'response', onResponse);
  addSafeListener(page, 'close', onPageClose);
  addSafeListener(page, 'crash', onPageCrash);
  addSafeListener(context, 'close', onContextClose);
  addSafeListener(browser, 'disconnected', onBrowserDisconnected);

  let waitTimer = null;
  let pollTimer = null;

  try {
    try {
      await actionFn();
    } catch (navErr) {
      const msg = navErr?.message || String(navErr);
      throw new Error(`Action failed in ${phaseLabel}: ${msg}`, { cause: navErr });
    }

    const startedAt = Date.now();
    while (!matched) {
      if (lifecycleErr) throw lifecycleErr;
      if (page.isClosed?.()) {
        throw new Error(`Target page was closed during ${phaseLabel}`);
      }

      if (typeof earlySettleCheckFn === 'function') {
        const settled = await earlySettleCheckFn();
        if (matched) break;
        if (lifecycleErr) throw lifecycleErr;
        if (settled) {
          return { matched: null, earlySettled: settled };
        }
      }

      const elapsed = Date.now() - startedAt;
      const remaining = timeoutMs - elapsed;
      if (remaining <= 0) {
        const currentUrl = typeof page.url === 'function' ? page.url() : 'unknown';
        const pendingCount = Math.max(0, matchedRequestCount - failedRequests.length);
        const failedSuffix = failedRequests.length > 0
          ? `, requestFailed=[${failedRequests.join('; ')}]`
          : '';
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for response in ${phaseLabel} `
          + `(url=${currentUrl}, requestIssued=${matchedRequestCount > 0}, requestCount=${matchedRequestCount}, `
          + `failedCount=${failedRequests.length}, pendingCount=${pendingCount}, matchedResponse=false${failedSuffix})`
        );
      }

      const stepMs = typeof earlySettleCheckFn === 'function' ? Math.min(100, remaining) : remaining;
      await new Promise((resolve) => {
        notifyChange = resolve;
        const done = () => {
          notifyChange = null;
          resolve();
        };
        if (typeof earlySettleCheckFn === 'function') {
          pollTimer = setTimeout(done, stepMs);
        } else {
          waitTimer = setTimeout(done, stepMs);
        }
      });
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    }

    return { matched, earlySettled: null };
  } finally {
    if (waitTimer) clearTimeout(waitTimer);
    if (pollTimer) clearTimeout(pollTimer);
    removeSafeListener(page, 'request', onRequest);
    removeSafeListener(page, 'requestfailed', onRequestFailed);
    removeSafeListener(page, 'response', onResponse);
    removeSafeListener(page, 'close', onPageClose);
    removeSafeListener(page, 'crash', onPageCrash);
    removeSafeListener(context, 'close', onContextClose);
    removeSafeListener(browser, 'disconnected', onBrowserDisconnected);
  }
}

/**
 * Assert Student Dashboard triggers GET /api/ai/recommendations (or uses verified cached cards when allowCached=true)
 * and renders normalized AI Smart Suggestions cleanly without leaving floating response waiters.
 */
export async function verifyDashboardRecommendationsUi(page, triggerNavigationFn, options = {}) {
  const {
    allowCached = false,
    timeoutMs = 75_000,
    uiTimeoutMs = 15_000,
    phaseLabel = 'student_dashboard_recommendations',
  } = options;

  const isRecsResponse = (r) => matchApiEndpointResponse(r, '/api/ai/recommendations', 'GET');

  const getRecsCard = () => page.locator('.card').filter({ hasText: 'AI Smart Suggestions' }).first();

  const tryReadCachedState = async () => {
    const recsCard = getRecsCard();
    let text = '';
    try {
      if (typeof recsCard.isVisible === 'function') {
        const visible = await recsCard.isVisible().catch(() => false);
        if (!visible) return null;
      }
      text = await recsCard.innerText().catch(() => '');
    } catch {
      return null;
    }
    if (!text) return null;
    if (text.includes('AI recommendations unavailable')) {
      throw new Error(`Dashboard AI Smart Suggestions rendered error state (${phaseLabel})`);
    }
    if (/\b(HIGH|MEDIUM|LOW) PRIORITY\b/i.test(text)) {
      return { source: 'cache', rendered: true, count: null, degraded: false, requestId: 'cached' };
    }
    return null;
  };

  const { matched, earlySettled } = await awaitResponseAcrossAction(page, {
    predicate: isRecsResponse,
    actionFn: triggerNavigationFn,
    timeoutMs,
    phaseLabel,
    earlySettleCheckFn: allowCached ? tryReadCachedState : null,
  });

  if (!matched && earlySettled) {
    return earlySettled;
  }

  const recsUiJson = await matched.jsonPromise;
  const summary = assertDashboardRecommendationsResponse({
    method: 'GET',
    pathname: '/ai/recommendations',
    status: matched.status,
    requestId: matched.requestId,
    json: recsUiJson,
  });

  if (page.isClosed?.()) {
    throw new Error(`Target page was closed before AI Smart Suggestions card verification (${phaseLabel})`);
  }

  const recsCard = getRecsCard();
  await recsCard.waitFor({ state: 'visible', timeout: uiTimeoutMs });
  const preText = await recsCard.innerText();
  assert(!preText.includes('AI recommendations unavailable'), `Dashboard AI Smart Suggestions unexpectedly rendered error state (${phaseLabel})`);
  await recsCard.getByText(/\b(HIGH|MEDIUM|LOW) PRIORITY\b/i).first().waitFor({ state: 'visible', timeout: uiTimeoutMs });
  const recsText = await recsCard.innerText();
  assert(!recsText.includes('AI recommendations unavailable'), `Dashboard AI Smart Suggestions unexpectedly rendered error state (${phaseLabel})`);

  return { source: 'api', ...summary };
}

export function createHiddenInputParser() {
  return {
    value: '',
    pendingEscape: '',
    inBracketedPaste: false,
  };
}

export function consumeHiddenInputChunk(state, chunk) {
  const combined = `${state.pendingEscape}${String(chunk || '')}`;
  state.pendingEscape = '';
  let submitted = false;

  for (let i = 0; i < combined.length; i += 1) {
    const ch = combined[i];
    if (ch === '\u0003') {
      return { submitted: false, aborted: true };
    }
    if (ch === '\u001b') {
      const rest = combined.slice(i);
      const csiMatch = rest.match(/^\u001b\[[0-9;?]*[ -/]*[@-~]/);
      if (csiMatch) {
        if (csiMatch[0] === '\u001b[200~') state.inBracketedPaste = true;
        if (csiMatch[0] === '\u001b[201~') state.inBracketedPaste = false;
        i += csiMatch[0].length - 1;
        continue;
      }
      const oscMatch = rest.match(/^\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/);
      if (oscMatch) {
        i += oscMatch[0].length - 1;
        continue;
      }
      if (/^\u001b(?:\[[0-9;?]*[ -/]*|\][^\u0007\u001b]*)?$/.test(rest)) {
        state.pendingEscape = rest;
        break;
      }
      continue;
    }
    if (ch === '\u0004') {
      submitted = true;
      break;
    }
    if (ch === '\r' || ch === '\n') {
      if (state.inBracketedPaste) {
        continue;
      }
      const remainingPrintable = stripTerminalControlSequences(combined.slice(i + 1)).trim();
      if (remainingPrintable.length > 0) {
        continue;
      }
      submitted = true;
      break;
    }
    if (ch === '\u007f' || ch === '\b') {
      state.value = state.value.slice(0, -1);
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      continue;
    }
    state.value += ch;
  }

  return { submitted, aborted: false };
}

async function promptHiddenLine(questionText) {
  if (!process.stdin.isTTY) return '';
  process.stdout.write(questionText);
  return await new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    const parserState = createHiddenInputParser();
    let settled = false;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const cleanup = () => {
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    const onData = (chunk) => {
      if (settled) return;
      const { submitted, aborted } = consumeHiddenInputChunk(parserState, chunk);
      if (aborted) {
        settled = true;
        cleanup();
        process.stdout.write('\n');
        process.exit(130);
      }
      if (submitted) {
        settled = true;
        cleanup();
        process.stdout.write('\n');
        resolve(parserState.value.trim());
      }
    };
    stdin.on('data', onData);
  });
}

async function resolveFrontendIpv4(hostname) {
  const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`, {
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json();
  const aRecord = (json.Answer || []).find((a) => a.type === 1 && a.data);
  return aRecord?.data || null;
}

const TRANSIENT_NAV_ERROR_CODES = [
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_NETWORK_CHANGED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_ABORTED',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_QUIC_PROTOCOL_ERROR',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_ADDRESS_UNREACHABLE',
];

export function sanitizeDiagnosticUrl(rawUrl) {
  if (!rawUrl) return '(unknown)';
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return `${parsed.protocol}...`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(rawUrl).split('?')[0].split('#')[0].slice(0, 120);
  }
}

export function matchTransientNavError(err) {
  const msg = String(err?.message || err || '');
  const matchedCode = TRANSIENT_NAV_ERROR_CODES.find((code) => msg.includes(code));
  if (matchedCode) return matchedCode;
  if (/HTTP_5XX_GATEWAY/i.test(msg)) return 'HTTP_5XX_GATEWAY';
  if (/page\.goto:\s*Timeout \d+ms exceeded/i.test(msg)) return 'NAV_TIMEOUT';
  if (err?.isReadOnlyNavigationError && (err?.name === 'TimeoutError' || /\bTimeout \d+ms exceeded\b/i.test(msg))) {
    return 'NAV_TIMEOUT';
  }
  return null;
}

/**
 * Bounded retry strictly for idempotent browser GET navigations (page.goto).
 * Captures sanitized per-attempt resource diagnostics and separates GET loading
 * from React hydration/readiness assertions. Never retries state-changing calls.
 */
export async function navigateWithRetry(page, url, options = {}) {
  const {
    waitUntil = 'domcontentloaded',
    timeout = 25_000,
    maxAttempts = 2,
    baseDelayMs = 1_000,
    phaseLabel = 'page_goto',
    onRetry = null,
    waitFn = null,
  } = options;

  const sleep = waitFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retryTrail = [];
  const safeUrl = sanitizeDiagnosticUrl(url);
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!page || page.isClosed?.()) {
      throw new Error(`Navigation aborted in ${phaseLabel}: target page was closed before visiting ${safeUrl}`);
    }

    const attemptStart = Date.now();
    const inFlight = new Map();
    const failedRequests = [];
    const httpErrors = [];
    const pageErrors = [];
    let domLoadedMs = null;

    const onRequest = (req) => {
      if (inFlight.size < 40) {
        inFlight.set(req, {
          type: typeof req.resourceType === 'function' ? req.resourceType() : 'other',
          target: sanitizeDiagnosticUrl(typeof req.url === 'function' ? req.url() : ''),
          startedAt: Date.now(),
        });
      }
    };
    const onRequestFinished = (req) => {
      inFlight.delete(req);
    };
    const onRequestFailed = (req) => {
      inFlight.delete(req);
      if (failedRequests.length < 8) {
        const failure = typeof req.failure === 'function' ? req.failure() : null;
        failedRequests.push({
          type: typeof req.resourceType === 'function' ? req.resourceType() : 'other',
          target: sanitizeDiagnosticUrl(typeof req.url === 'function' ? req.url() : ''),
          err: sanitizeSecretError(failure?.errorText || 'failed'),
        });
      }
    };
    const onResponse = (res) => {
      const status = typeof res.status === 'function' ? res.status() : res.status;
      if (typeof status === 'number' && status >= 400 && httpErrors.length < 8) {
        httpErrors.push({
          status,
          target: sanitizeDiagnosticUrl(typeof res.url === 'function' ? res.url() : ''),
        });
      }
    };
    const onPageError = (pageErr) => {
      if (pageErrors.length < 5) {
        pageErrors.push(sanitizeSecretError(pageErr?.message || String(pageErr))?.slice(0, 140) || 'pageerror');
      }
    };
    const onDomLoaded = () => {
      if (domLoadedMs === null) domLoadedMs = Date.now() - attemptStart;
    };

    addSafeListener(page, 'request', onRequest);
    addSafeListener(page, 'requestfinished', onRequestFinished);
    addSafeListener(page, 'requestfailed', onRequestFailed);
    addSafeListener(page, 'response', onResponse);
    addSafeListener(page, 'pageerror', onPageError);
    addSafeListener(page, 'domcontentloaded', onDomLoaded);

    let navResp = null;
    let attemptErr = null;
    try {
      navResp = await page.goto(url, { waitUntil, timeout });
      const docStatus = typeof navResp?.status === 'function' ? navResp.status() : navResp?.status ?? null;
      if (typeof docStatus === 'number' && docStatus >= 502 && docStatus <= 504) {
        attemptErr = new Error(`HTTP_5XX_GATEWAY: ${safeUrl} returned HTTP ${docStatus}`);
      } else {
        return navResp;
      }
    } catch (err) {
      attemptErr = err;
    } finally {
      removeSafeListener(page, 'request', onRequest);
      removeSafeListener(page, 'requestfinished', onRequestFinished);
      removeSafeListener(page, 'requestfailed', onRequestFailed);
      removeSafeListener(page, 'response', onResponse);
      removeSafeListener(page, 'pageerror', onPageError);
      removeSafeListener(page, 'domcontentloaded', onDomLoaded);
    }

    lastErr = attemptErr;
    if (lastErr && typeof lastErr === 'object') {
      lastErr.isReadOnlyNavigationError = true;
    }
    const now = Date.now();
    const currentPathname = typeof page.url === 'function' ? sanitizeDiagnosticUrl(page.url()) : '(unknown)';
    const diag = {
      elapsedMs: now - attemptStart,
      domLoadedMs,
      pendingCount: inFlight.size,
      pendingSample: Array.from(inFlight.values())
        .slice(0, 5)
        .map((p) => `${p.type}:${p.target}(${now - p.startedAt}ms)`),
      failedRequests,
      httpErrors,
      pageErrors,
      currentPathname,
    };

    const code = matchTransientNavError(lastErr);
    const rawMsg = sanitizeSecretError(lastErr?.message || String(lastErr)) || 'Navigation failed';
    retryTrail.push({ attempt, code: code || 'NON_TRANSIENT', message: rawMsg, diag });

    if (!code || attempt >= maxAttempts) {
      const prefix = retryTrail.length > 1
        ? `Navigation failed after ${attempt} attempts in ${phaseLabel} (${retryTrail.map((r) => `#${r.attempt}:${r.code}`).join(', ')}): `
        : '';
      const finalErr = new Error(`${prefix}${rawMsg} [navDiag=${JSON.stringify(diag)}]`, { cause: lastErr });
      finalErr.retryTrail = retryTrail;
      finalErr.navDiagnostics = diag;
      finalErr.isReadOnlyNavigationError = true;
      throw finalErr;
    }

    const delayMs = baseDelayMs * attempt;
    const event = { attempt, maxAttempts, delayMs, code, url: safeUrl, phaseLabel, message: rawMsg, diag };
    console.warn(`[RETRY ${phaseLabel}] Transient ${code} on ${safeUrl} (attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms) [navDiag=${JSON.stringify(diag)}]: ${rawMsg}`);
    if (typeof onRetry === 'function') onRetry(event);

    await sleep(delayMs);
    if (page.isClosed?.()) {
      const closedErr = new Error(`Target page closed during backoff after ${code} in ${phaseLabel} on ${safeUrl} [navDiag=${JSON.stringify(diag)}]`, { cause: lastErr });
      closedErr.retryTrail = retryTrail;
      closedErr.navDiagnostics = diag;
      closedErr.isReadOnlyNavigationError = true;
      throw closedErr;
    }
  }
  throw lastErr;
}

/**
 * Verifies post-navigation React hydration and portal login form readiness
 * separately from document navigation, with sanitized diagnostics on failure.
 */
export async function waitForPortalLoginReady(page, role, options = {}) {
  const {
    timeoutMs = 15_000,
    phaseLabel = `login_${role}_ready`,
  } = options;

  const expectedPathname = `/login/${role}`;
  const emailSel = `#${role}-login-email`;
  const passwordSel = `#${role}-login-password`;

  const buildDiag = async () => {
    const pathname = typeof page.url === 'function' ? sanitizeDiagnosticUrl(page.url()) : '(unknown)';
    const headings = typeof page.locator === 'function'
      ? await page.locator('h1, h2').allInnerTexts().catch(() => [])
      : [];
    const errorBoundaryCount = typeof page.getByTestId === 'function'
      ? await page.getByTestId('route-error-fallback').count().catch(() => 0)
      : 0;
    return { phase: phaseLabel, role, pathname, headings, errorBoundaryCount };
  };

  try {
    if (typeof page.waitForURL === 'function') {
      await page.waitForURL((u) => u.pathname === expectedPathname, { timeout: timeoutMs });
    }
    const boundary = typeof page.getByTestId === 'function' ? page.getByTestId('route-error-fallback') : null;
    if (boundary && (await boundary.count().catch(() => 0)) > 0) {
      throw new Error('RouteErrorBoundary rendered fallback UI instead of login form');
    }
    const heading = page.locator('.auth-overlay-title');
    if (typeof heading?.waitFor === 'function') {
      await heading.waitFor({ state: 'visible', timeout: timeoutMs });
      const titleText = await heading.innerText().catch(() => '');
      assert(
        new RegExp(`^${role}\\s+access$`, 'i').test(titleText.trim()),
        `Expected portal title "${role} access", got ${JSON.stringify(titleText)}`
      );
    }
    await page.locator(emailSel).waitFor({ state: 'visible', timeout: timeoutMs });
    await page.locator(passwordSel).waitFor({ state: 'visible', timeout: timeoutMs });
    await page.getByRole('button', { name: 'Sign in' }).waitFor({ state: 'visible', timeout: timeoutMs });
  } catch (err) {
    const diag = await buildDiag().catch(() => ({ phase: phaseLabel, role }));
    throw new Error(
      `Login page readiness failed for role "${role}" in ${phaseLabel}: ${err?.message || err} [diagnostics=${JSON.stringify(diag)}]`,
      { cause: err }
    );
  }
}

const DEFAULT_FORBIDDEN_ADMIN_TEXTS = [
  'Admin Portal',
  'Placement Readiness Matrix',
  'Advisor Mapping & Workload',
  'Overall System Analytics',
];

const FORBIDDEN_ADMIN_CHUNK_PATTERNS = ['/AdminLayout', '/AdminDashboard', '/AdminAdvisors', '/AdminAnalytics', '/AdminPlacementDashboard'];
const EXACT_ADMIN_API_PATHS = new Set([
  '/api/analytics/system',
  '/api/analytics/placements',
  '/api/tickets/all',
  '/api/users/advisor/health',
  '/api/od',
  '/api/support/contact',
]);

/**
 * Deterministically verifies that a role-protected route redirects away from a
 * forbidden portal prefix, settles on an authorized route, suppresses protected
 * chunks/APIs/DOM, and reports sanitized diagnostics on failure.
 */
export async function assertRoleRouteBlocked(page, targetUrl, options = {}) {
  const {
    phaseLabel = 'role_route_block',
    expectedRole = 'faculty',
    expectedFacultyLevel = null,
    forbiddenPrefix = '/admin',
    expectedSettledPrefix = '/faculty',
    expectedHeading = null,
    forbiddenTexts = DEFAULT_FORBIDDEN_ADMIN_TEXTS,
    navMethod = 'goto',
    apiBase = '',
    onRetry = null,
    timeoutMs = 20_000,
    navigateFn = navigateWithRetry,
  } = options;

  const observedApiStatuses = [];
  const observedForbiddenChunks = [];
  let retryCount = 0;

  const onRequest = (req) => {
    const u = req.url();
    if (forbiddenPrefix === '/admin' && FORBIDDEN_ADMIN_CHUNK_PATTERNS.some((p) => u.includes(p))) {
      observedForbiddenChunks.push(u.split('/').pop() || u);
    }
  };
  const onResponse = (res) => {
    const u = res.url();
    if (!apiBase || u.startsWith(apiBase)) {
      let pathname = u;
      try {
        pathname = new URL(u).pathname;
      } catch {
        // leave relative path as-is
      }
      if (EXACT_ADMIN_API_PATHS.has(pathname)) {
        observedApiStatuses.push(`${res.request().method()} ${pathname} -> HTTP ${res.status()}`);
      }
    }
  };

  page.on('request', onRequest);
  page.on('response', onResponse);

  let initialPathname = null;
  let finalPathname = null;
  let actualRoleState = null;
  let visibleHeadings = [];

  const readSanitizedRoleState = async () => {
    if (typeof page.evaluate !== 'function') return null;
    try {
      return await page.evaluate(() => {
        try {
          const raw = localStorage.getItem('scholrboardUser');
          const parsed = raw ? JSON.parse(raw) : null;
          return {
            role: parsed?.role || null,
            facultyLevel: parsed?.facultyLevel || null,
          };
        } catch {
          return { role: null, facultyLevel: null };
        }
      });
    } catch {
      return null;
    }
  };

  const buildDiag = (reason) => {
    const diag = {
      phase: phaseLabel,
      navMethod,
      expectedRole,
      ...(expectedFacultyLevel ? { expectedFacultyLevel } : {}),
      actualRole: actualRoleState?.role || 'unknown',
      ...(actualRoleState?.facultyLevel ? { actualFacultyLevel: actualRoleState.facultyLevel } : {}),
      forbiddenPrefix,
      expectedSettledPrefix,
      initialPathname: initialPathname || 'unknown',
      finalPathname: finalPathname || 'unknown',
      visibleHeadings,
      forbiddenChunks: observedForbiddenChunks,
      apiStatuses: observedApiStatuses,
      retryCount,
    };
    return `${reason} [diagnostics=${JSON.stringify(diag)}]`;
  };

  try {
    if (navMethod === 'goto') {
      await navigateFn(page, targetUrl, {
        phaseLabel,
        onRetry: (evt) => {
          retryCount += 1;
          if (typeof onRetry === 'function') onRetry(evt);
        },
      });
    } else if (navMethod === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
    } else if (navMethod === 'back') {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
    } else if (navMethod === 'forward') {
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
    } else {
      throw new Error(`Unsupported navMethod: ${navMethod}`);
    }

    try {
      initialPathname = new URL(page.url()).pathname;
    } catch {
      initialPathname = String(page.url() || '');
    }

    const matchesSettledTarget = (pathname) => {
      if (pathname.startsWith(forbiddenPrefix)) return false;
      if (expectedSettledPrefix === '/') return pathname === '/' || pathname === '/landing';
      return pathname.startsWith(expectedSettledPrefix);
    };

    try {
      await page.waitForURL((u) => matchesSettledTarget(u.pathname), { timeout: timeoutMs });
    } catch (waitErr) {
      try {
        finalPathname = new URL(page.url()).pathname;
      } catch {
        finalPathname = String(page.url() || '');
      }
      actualRoleState = await readSanitizedRoleState();
      visibleHeadings = typeof page.locator === 'function'
        ? await page.locator('h1, h2').allInnerTexts().catch(() => [])
        : [];
      throw new Error(buildDiag(`Route redirect from ${targetUrl} did not settle to ${expectedSettledPrefix}: ${waitErr?.message || waitErr}`), { cause: waitErr });
    }

    try {
      finalPathname = new URL(page.url()).pathname;
    } catch {
      finalPathname = String(page.url() || '');
    }

    if (expectedHeading && typeof page.locator === 'function') {
      await page.locator('h1', { hasText: expectedHeading }).waitFor({ state: 'visible', timeout: timeoutMs });
    }

    actualRoleState = await readSanitizedRoleState();
    visibleHeadings = typeof page.locator === 'function'
      ? await page.locator('h1, h2').allInnerTexts().catch(() => [])
      : [];

    if (!matchesSettledTarget(finalPathname)) {
      throw new Error(buildDiag(`Role was not blocked from ${forbiddenPrefix} portal route`));
    }

    if (observedForbiddenChunks.length > 0 || (forbiddenPrefix === '/admin' && observedApiStatuses.some((s) => !s.includes('HTTP 403')))) {
      throw new Error(buildDiag(`Protected ${forbiddenPrefix} chunk or unauthorized API call occurred during route protection`));
    }

    if (forbiddenTexts.length > 0 && typeof page.locator === 'function') {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      const leakedText = forbiddenTexts.find((txt) => bodyText.includes(txt));
      if (leakedText) {
        throw new Error(buildDiag(`Forbidden portal text "${leakedText}" rendered after navigation to ${targetUrl}`));
      }
    }

    return {
      initialPathname,
      finalPathname,
      actualRole: actualRoleState?.role || null,
      actualFacultyLevel: actualRoleState?.facultyLevel || null,
      visibleHeadings,
      apiStatuses: observedApiStatuses,
      forbiddenChunks: observedForbiddenChunks,
    };
  } finally {
    if (typeof page.off === 'function') {
      page.off('request', onRequest);
      page.off('response', onResponse);
    } else if (typeof page.removeListener === 'function') {
      page.removeListener('request', onRequest);
      page.removeListener('response', onResponse);
    }
  }
}

export async function openStagingUiSession(chromium, frontendUrl, apiBase, runUiFlow, options = {}) {
  const {
    allowSessionRetry = true,
    onRetry = null,
    waitFn = null,
    retryDelayMs = 1_500,
    phaseLabel = 'staging_ui_session',
  } = options;
  const sleep = waitFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const explicitRules = process.env.PW_HOST_RESOLVER_RULES;
  const attempts = [explicitRules ? [`--host-resolver-rules=${explicitRules}`] : []];
  const retryTrail = [];
  let lastErr;

  for (let i = 0; i < 2; i += 1) {
    const args = attempts[i];
    if (!args) break;
    const browser = await chromium.launch({ headless: true, args });
    let performedStateChange = false;
    const markStateChangingAction = () => {
      performedStateChange = true;
    };
    try {
      return await runUiFlow(browser, { markStateChangingAction });
    } catch (err) {
      lastErr = err;
      const code = matchTransientNavError(err);
      const rawMsg = sanitizeSecretError(err?.message || String(err)) || 'Staging UI session failed';
      retryTrail.push({ sessionAttempt: i + 1, code: code || 'NON_TRANSIENT', performedStateChange, message: rawMsg });

      const canRetryReadOnly =
        i === 0
        && allowSessionRetry
        && !performedStateChange
        && Boolean(code)
        && (Boolean(err?.isReadOnlyNavigationError) || code.startsWith('ERR_'));

      if (canRetryReadOnly) {
        const hostCandidates = [];
        for (const candidateUrl of [frontendUrl, apiBase]) {
          if (!candidateUrl) continue;
          try {
            const h = new URL(candidateUrl).hostname;
            if (h && !hostCandidates.includes(h)) hostCandidates.push(h);
          } catch {
            // ignore unparseable URL
          }
        }

        let nextArgs = args;
        const resolvedRules = [];
        if (!explicitRules && hostCandidates.length > 0) {
          for (const host of hostCandidates) {
            const ipv4 = await resolveFrontendIpv4(host).catch(() => null);
            if (ipv4) resolvedRules.push(`MAP ${host} ${ipv4}`);
          }
          if (resolvedRules.length > 0) {
            nextArgs = [`--host-resolver-rules=${resolvedRules.join(', ')}`];
          }
        }
        console.warn(`[RETRY ${phaseLabel}] Browser session interrupted during read-only navigation (${code}); relaunching fresh Chromium session (${resolvedRules.length > 0 ? `IPv4 rules: ${resolvedRules.join(', ')}` : 'preserved resolver'}) after ${retryDelayMs}ms: ${rawMsg}`);
        if (typeof onRetry === 'function') {
          onRetry({
            sessionAttempt: i + 1,
            maxSessions: 2,
            delayMs: retryDelayMs,
            code,
            usedIpv4Rule: resolvedRules.length > 0,
            resolvedHosts: hostCandidates,
            message: rawMsg,
          });
        }
        attempts.push(nextArgs);
        await sleep(retryDelayMs);
        continue;
      }
      if (retryTrail.length > 1) {
        const finalErr = new Error(`UI session failed after ${retryTrail.length} attempts (${retryTrail.map((r) => `#${r.sessionAttempt}:${r.code}`).join(', ')}): ${rawMsg}`, { cause: err });
        finalErr.retryTrail = retryTrail;
        throw finalErr;
      }
      throw err;
    } finally {
      await browser.close().catch(() => {});
    }
  }
  throw lastErr;
}

export async function consumeResetLinkInBrowser({
  chromium,
  frontendUrl,
  apiBase,
  resetToken,
  newPassword,
}) {
  return await openStagingUiSession(chromium, frontendUrl, apiBase, async (browser, { markStateChangingAction }) => {
    const pageErrors = [];
    const sawProd = [];
    const page = await browser.newPage();
    try {
      page.on('pageerror', (e) => pageErrors.push(e.message));
      page.on('request', (req) => {
        try {
          const host = new URL(req.url()).hostname;
          if (PROD_HOSTS.has(host)) sawProd.push(host);
        } catch {
          // Ignore non-standard URLs such as data: or about:
        }
      });
      // Retry only initial idempotent GET page load; never retry the non-idempotent POST password reset submit below.
      await navigateWithRetry(
        page,
        `${frontendUrl}/reset-password?token=${encodeURIComponent(resetToken)}`,
        { phaseLabel: 'reset_password_page_load' }
      );
      await page.locator('#new-password').waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('#new-password').fill(newPassword);
      await page.locator('#confirm-new-password').fill(newPassword);

      markStateChangingAction();
      const { matched: resetResp } = await awaitResponseAcrossAction(page, {
        predicate: (r) => r.url().endsWith('/api/auth/reset-password') && r.request().method() === 'POST',
        actionFn: () => page.getByRole('button', { name: 'Reset Password' }).click(),
        timeoutMs: 30_000,
        phaseLabel: 'browser_reset_password_submit',
      });

      const reqId = resetResp.requestId || 'none';
      const respJson = await resetResp.jsonPromise;
      if (resetResp.status !== 200) {
        const safe = sanitizeApiBody(respJson);
        throw new Error(
          `Browser /reset-password API returned HTTP ${resetResp.status} (requestId=${reqId}, `
          + `code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)}, `
          + `tokenLength=${resetToken.length}, hex64=${/^[0-9a-f]{64}$/i.test(resetToken)})`
        );
      }
      await page.getByText('Password reset successful').waitFor({ state: 'visible', timeout: 15_000 });
      assert(sawProd.length === 0, `Reset flow unexpectedly called production host(s): ${sawProd.join(', ')}`);
      assert(pageErrors.length === 0, `Reset page emitted JS errors: ${pageErrors.join('; ')}`);
      return { requestId: reqId };
    } finally {
      await page.close().catch(() => {});
    }
  }, { allowSessionRetry: false, phaseLabel: 'reset_link_browser' });
}

export async function runPasswordResetAcceptance({
  apiBase,
  frontendUrl,
  chromium,
  studentEmail,
  expectedPassword,
  triggerReset,
  interactiveReset,
  restorePassword = true,
  rotatedPassword = `QaReset#${Date.now()}x!`,
  getFirstInputFn = null,
  getRestoreInputFn = null,
  ts = Date.now(),
}) {
  const result = {
    allowlistedForgotPasswordTrigger: null,
    passwordRecoveryConsumption: null,
    passwordRestoredToExpected: null,
  };

  if (triggerReset) {
    const fpRes = await apiCall(apiBase, '/auth/forgot-password', {
      method: 'POST',
      body: { email: studentEmail, portalRole: 'student' },
    });
    assertApiStatus(fpRes, 200, 'Allowlisted student forgot-password trigger failed');
    result.allowlistedForgotPasswordTrigger = 'PASS';
    logStepPass('8a/8', 'Allowlisted student forgot-password request accepted (HTTP 200)');
  }

  let resetInput = (process.env.QA_RESET_LINK_OR_TOKEN || '').trim();
  if (!resetInput && typeof getFirstInputFn === 'function') {
    resetInput = String(await getFirstInputFn() || '').trim();
  } else if (!resetInput && interactiveReset) {
    resetInput = await promptHiddenLine('\nStaging password-reset email #1 sent. Open the newest email (if threaded in Gmail, scroll to the bottom message), discard older links, and paste its reset URL or token (input hidden, Enter to skip): ');
  }

  const resetToken = extractResetToken(resetInput);
  if (resetInput) {
    const hex64 = /^[0-9a-f]{64}$/i.test(resetToken);
    console.log(`[INFO] Reset input parsed safely (rawLen=${resetInput.length}, extractedLen=${resetToken.length}, hex64=${hex64})`);
    if (!resetToken) {
      throw new Error(`Unable to parse a valid reset token from hidden input (rawLen=${resetInput.length}). Copy the full reset URL or 64-character hex token cleanly.`);
    }
  }

  if (!resetToken) {
    if (triggerReset) {
      result.passwordRecoveryConsumption = 'PENDING_INBOX_TOKEN';
    }
    return result;
  }

  await consumeResetLinkInBrowser({
    chromium,
    frontendUrl,
    apiBase,
    resetToken,
    newPassword: rotatedPassword,
  });

  const oldLogin = await apiCall(apiBase, '/auth/login', {
    method: 'POST',
    body: { email: studentEmail, password: expectedPassword, portalRole: 'student' },
  });
  assertApiStatus(oldLogin, 401, 'Old password rejection check failed after reset');

  const newLogin = await loginRole(apiBase, studentEmail, rotatedPassword, 'student');
  assert(Boolean(newLogin.token), 'Expected new rotated password login to succeed');

  const reuseRes = await apiCall(apiBase, '/auth/reset-password', {
    method: 'POST',
    body: { token: resetToken, password: `Another#${ts}!` },
  });
  assertApiStatus(reuseRes, 400, 'Consumed reset token reuse check failed');

  result.passwordRecoveryConsumption = 'PASS';
  logStepPass('8b/8', 'Inbox reset-link consumption, old-password 401, new-password login, and single-use reuse 400');

  if (restorePassword) {
    const fpRestore = await apiCall(apiBase, '/auth/forgot-password', {
      method: 'POST',
      body: { email: studentEmail, portalRole: 'student' },
    });
    assertApiStatus(fpRestore, 200, 'Restore forgot-password trigger failed');

    let restoreInput = (process.env.QA_RESTORE_LINK_OR_TOKEN || '').trim();
    if (!restoreInput && typeof getRestoreInputFn === 'function') {
      restoreInput = String(await getRestoreInputFn() || '').trim();
    } else if (!restoreInput && interactiveReset) {
      restoreInput = await promptHiddenLine('\nRestore password-reset email #2 sent. Open the newest email (bottom message if threaded in Gmail) and paste its reset URL or token to restore the QA password (input hidden, Enter to skip): ');
    }

    const restoreToken = extractResetToken(restoreInput);
    if (restoreInput) {
      const hex64 = /^[0-9a-f]{64}$/i.test(restoreToken);
      console.log(`[INFO] Restore input parsed safely (rawLen=${restoreInput.length}, extractedLen=${restoreToken.length}, hex64=${hex64})`);
      if (!restoreToken) {
        throw new Error(`Unable to parse a valid restore token from hidden input (rawLen=${restoreInput.length}).`);
      }
    }

    if (restoreToken) {
      await consumeResetLinkInBrowser({
        chromium,
        frontendUrl,
        apiBase,
        resetToken: restoreToken,
        newPassword: expectedPassword,
      });

      const rotatedRejected = await apiCall(apiBase, '/auth/login', {
        method: 'POST',
        body: { email: studentEmail, password: rotatedPassword, portalRole: 'student' },
      });
      assertApiStatus(rotatedRejected, 401, 'Temporary rotated password should be rejected after restoration');

      const restoredLogin = await loginRole(apiBase, studentEmail, expectedPassword, 'student');
      assert(Boolean(restoredLogin.token), 'Expected restored QA password login to succeed');

      const reuseRestoreRes = await apiCall(apiBase, '/auth/reset-password', {
        method: 'POST',
        body: { token: restoreToken, password: `AnotherRestore#${ts}!` },
      });
      assertApiStatus(reuseRestoreRes, 400, 'Consumed restore token reuse check failed');

      result.passwordRestoredToExpected = 'PASS';
      logStepPass('8c/8', 'Expected QA student password restored through supported flow (temp rejected 401, expected 200, restore token reuse 400)');
    } else {
      result.passwordRestoredToExpected = 'PENDING_RESTORE_TOKEN';
    }
  }

  return result;
}

async function submitPortalLogin(page, {
  portalRole,
  email,
  password,
  apiBase,
  expectedPrefix,
  phaseLabel,
  markStateChangingAction = null,
}) {
  await page.locator(`#${portalRole}-login-email`).fill(email);
  await page.locator(`#${portalRole}-login-password`).fill(password);
  markStateChangingAction?.();
  const { matched } = await awaitResponseAcrossAction(page, {
    predicate: (r) => matchApiEndpointResponse(r, '/api/auth/login', 'POST', apiBase),
    actionFn: () => page.getByRole('button', { name: 'Sign in' }).click(),
    timeoutMs: 30_000,
    phaseLabel: `${phaseLabel}_auth_submit`,
  });
  if (matched.status !== 200) {
    const body = await matched.jsonPromise;
    const safe = sanitizeApiBody(body);
    throw new Error(
      `Portal login (${portalRole}) failed in ${phaseLabel}: HTTP ${matched.status} `
      + `(requestId=${matched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
    );
  }
  await page.waitForURL((u) => u.pathname.startsWith(expectedPrefix), { timeout: 25_000 });
}

export async function runStep7PortalUiAcceptance({
  apiBase,
  frontendUrl,
  chromium,
  adminEmail,
  adminPass,
  advisorEmail,
  advisorPass,
  studentEmail,
  studentPass,
  qaGithubHandle,
  developerScore,
}) {
  const retryEvents = [];
  const { sawStagingApi, sawProdApi, uiErrors, uiApiFailures } = await openStagingUiSession(
    chromium,
    frontendUrl,
    apiBase,
    async (browser, { markStateChangingAction }) => {
      const errors = [];
      const apiFailures = [];
      let sawStg = false;
      let sawPrd = false;
      const context = await browser.newContext();
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (req) => {
        if (req.url().startsWith(apiBase)) sawStg = true;
        if (req.url().includes('scholrboard.onrender.com')) sawPrd = true;
      });
      page.on('response', (res) => {
        if (res.url().startsWith(apiBase) && res.status() >= 400) {
          const pathname = new URL(res.url()).pathname;
          const reqId = res.headers()['rndr-id'] || res.headers()['x-request-id'] || 'none';
          apiFailures.push(`${res.request().method()} ${pathname} -> HTTP ${res.status()} (requestId=${reqId})`);
        }
      });

      const onNavRetry = (evt) => retryEvents.push(evt);
      try {
        await navigateWithRetry(page, `${frontendUrl}/login/faculty`, { phaseLabel: 'step_7_faculty_login', onRetry: onNavRetry });
        await waitForPortalLoginReady(page, 'faculty', { phaseLabel: 'step_7_faculty_login_ready' });
        await submitPortalLogin(page, {
          portalRole: 'faculty',
          email: advisorEmail,
          password: advisorPass,
          apiBase,
          expectedPrefix: '/faculty',
          phaseLabel: 'step_7_faculty_login',
          markStateChangingAction,
        });
        await navigateWithRetry(page, `${frontendUrl}/faculty/od-approvals`, { phaseLabel: 'step_7_faculty_od', onRetry: onNavRetry });
        await page.getByRole('heading', { name: 'On-Duty (OD) Approvals' }).waitFor({ state: 'visible', timeout: 15_000 });

        await page.evaluate(() => localStorage.clear());
        await navigateWithRetry(page, `${frontendUrl}/login/admin`, { phaseLabel: 'step_7_admin_login', onRetry: onNavRetry });
        await waitForPortalLoginReady(page, 'admin', { phaseLabel: 'step_7_admin_login_ready' });
        await submitPortalLogin(page, {
          portalRole: 'admin',
          email: adminEmail,
          password: adminPass,
          apiBase,
          expectedPrefix: '/admin',
          phaseLabel: 'step_7_admin_login',
          markStateChangingAction,
        });
        await navigateWithRetry(page, `${frontendUrl}/admin/support`, { phaseLabel: 'step_7_admin_support', onRetry: onNavRetry });
        await page.getByRole('heading', { name: /Support Management/i }).waitFor({ state: 'visible', timeout: 15_000 });

        await page.evaluate(() => localStorage.clear());
        await navigateWithRetry(page, `${frontendUrl}/login/student`, { phaseLabel: 'step_7_student_login', onRetry: onNavRetry });
        await waitForPortalLoginReady(page, 'student', { phaseLabel: 'step_7_student_login_ready' });
        await submitPortalLogin(page, {
          portalRole: 'student',
          email: studentEmail,
          password: studentPass,
          apiBase,
          expectedPrefix: '/student',
          phaseLabel: 'step_7_student_login',
          markStateChangingAction,
        });
        const hasToken = await page.evaluate(() => Boolean(localStorage.getItem('scholrmind_token')));
        assert(hasToken, 'Student UI login did not persist auth token in localStorage');

        await navigateWithRetry(page, `${frontendUrl}/student/coding`, { phaseLabel: 'step_7_student_coding', onRetry: onNavRetry });
        await page.locator('h1', { hasText: 'Coding Profiles' }).waitFor({ state: 'visible', timeout: 15_000 });
        const ghCard = page.locator('.card').filter({ hasText: 'GitHub' }).first();
        await ghCard.getByText(`@${qaGithubHandle}`, { exact: false }).waitFor({ state: 'visible', timeout: 10_000 });
        await ghCard.getByText('Synced', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

        await navigateWithRetry(page, `${frontendUrl}/student/developer`, { phaseLabel: 'step_7_student_developer', onRetry: onNavRetry });
        await page.locator('h1', { hasText: 'Developer Dashboard' }).waitFor({ state: 'visible', timeout: 15_000 });
        const devText = await page.locator('body').innerText();
        assert(!/GITHUB_TOKEN/i.test(devText), 'Developer Dashboard leaked GITHUB_TOKEN');
        assert(!devText.includes('Partial Synchronization Notice'), 'Developer Dashboard unexpectedly showed Partial Synchronization Notice after SYNCED');
        assert(devText.includes(String(developerScore)), `Developer Dashboard missing refreshed score ${developerScore}`);
        assert(devText.includes('Last full sync:'), 'Developer Dashboard missing Last full sync timestamp');
        assert(/GitHub:\s*[1-9]\d*%/.test(devText), 'Developer Dashboard missing non-zero GitHub weight percentage');

        await verifyDashboardRecommendationsUi(
          page,
          () => navigateWithRetry(page, `${frontendUrl}/student`, { phaseLabel: 'step_7_student_dashboard', onRetry: onNavRetry }),
          { phaseLabel: 'step_7_student_dashboard_recommendations' }
        );
        return { sawStagingApi: sawStg, sawProdApi: sawPrd, uiErrors: errors, uiApiFailures: apiFailures };
      } finally {
        await context.close().catch(() => {});
      }
    },
    { allowSessionRetry: true, onRetry: (evt) => retryEvents.push(evt), phaseLabel: 'step_7_portal_ui_session' }
  );
  assert(
    sawStagingApi && !sawProdApi && uiErrors.length === 0 && uiApiFailures.length === 0,
    `UI portal check failed (staging=${sawStagingApi}, prod=${sawProdApi}, pageErrors=${uiErrors.length}, apiFailures=${JSON.stringify(uiApiFailures)})`
  );
  return { sawStagingApi, sawProdApi, uiErrors, uiApiFailures, retryEvents };
}

export function buildSyntheticPdfBuffer(bodyText) {
  const safeText = String(bodyText || 'ScholrBoard Synthetic QA Resume').replace(/[()\\]/g, ' ');
  const streamBody = `BT\n/F1 12 Tf\n50 720 Td\n(${safeText}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}endstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const obj of objects) {
    offsets.push(`${String(Buffer.byteLength(pdf, 'utf8')).padStart(10, '0')} 00000 n \n`);
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

export async function runAiCoachDeloitteUiFlow(page, {
  apiBase,
  frontendUrl = '',
  onNavRetry = null,
  markStateChangingAction = null,
  skipNavigate = false,
  timeoutMs = 65_000,
} = {}) {
  if (!skipNavigate) {
    await navigateWithRetry(page, `${frontendUrl}/student/ai-chat`, { phaseLabel: 'ext_ai_coach', onRetry: onNavRetry });
  }
  await page.locator('h1', { hasText: 'AI Coach' }).waitFor({ state: 'visible', timeout: 15_000 });
  const chatInput = page.getByPlaceholder('Ask your AI coach anything...');

  markStateChangingAction?.();
  const { matched: turn1Matched } = await awaitResponseAcrossAction(page, {
    predicate: (r) => matchApiEndpointResponse(r, '/api/ai/chat', 'POST', apiBase),
    actionFn: async () => {
      await chatInput.fill('do you know i got placement in Deloitte and if you know tell me my role?');
      await page.locator('form button[type="submit"]').click();
    },
    timeoutMs,
    phaseLabel: 'ext_ai_coach_turn_1',
  });
  const turn1Json = await turn1Matched.jsonPromise;
  if (turn1Matched.status !== 200) {
    const safe = sanitizeApiBody(turn1Json);
    throw new Error(
      `AI Coach turn 1 returned HTTP ${turn1Matched.status} `
      + `(requestId=${turn1Matched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
    );
  }
  assert(Boolean(turn1Json?.conversationId && turn1Json?.response), 'AI Coach turn 1 missing conversationId/response');
  await page.locator('input[placeholder="Ask your AI coach anything..."]:not([disabled])').waitFor({ state: 'visible', timeout: 15_000 });
  assert((await page.locator('[role="alert"]').count()) === 0, 'AI Coach turn 1 rendered unexpected error alert');
  const turn1Snippet = extractRenderableChatSnippet(turn1Json.response);
  if (turn1Snippet.length >= 4) {
    await page.getByText(turn1Snippet).first().waitFor({ state: 'visible', timeout: 10_000 });
  }

  markStateChangingAction?.();
  const { matched: turn2Matched } = await awaitResponseAcrossAction(page, {
    predicate: (r) => matchApiEndpointResponse(r, '/api/ai/chat', 'POST', apiBase),
    actionFn: async () => {
      await chatInput.fill('Based on that Deloitte role and my profile, what three topics should I revise this week?');
      await page.locator('form button[type="submit"]').click();
    },
    timeoutMs,
    phaseLabel: 'ext_ai_coach_turn_2',
  });
  const turn2Json = await turn2Matched.jsonPromise;
  if (turn2Matched.status !== 200) {
    const safe = sanitizeApiBody(turn2Json);
    throw new Error(
      `AI Coach turn 2 returned HTTP ${turn2Matched.status} `
      + `(requestId=${turn2Matched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
    );
  }
  assert(
    turn2Matched.requestPostData?.conversationId === turn1Json.conversationId,
    `AI Coach turn 2 did not send preserved conversationId (expected ${turn1Json.conversationId}, got ${turn2Matched.requestPostData?.conversationId || 'null'})`
  );
  assert(Boolean(turn2Json?.response), 'AI Coach turn 2 missing response');
  await page.locator('input[placeholder="Ask your AI coach anything..."]:not([disabled])').waitFor({ state: 'visible', timeout: 15_000 });
  assert((await page.locator('[role="alert"]').count()) === 0, 'AI Coach turn 2 rendered unexpected error alert');
  const turn2Snippet = extractRenderableChatSnippet(turn2Json.response);
  if (turn2Snippet.length >= 4) {
    await page.getByText(turn2Snippet).first().waitFor({ state: 'visible', timeout: 10_000 });
  }

  return {
    conversationId: turn1Json.conversationId,
    turn1RequestId: turn1Matched.requestId,
    turn2RequestId: turn2Matched.requestId,
  };
}

export async function runResumeVersioningUiFlow(page, {
  apiBase,
  frontendUrl = '',
  studentToken = '',
  uploadedIds = new Set(),
  withdrawnIds = new Set(),
  ts = Date.now(),
  onNavRetry = null,
  markStateChangingAction = null,
  pollApiFn = null,
  verify410Fn = null,
  maxPolls = 30,
  pollIntervalMs = 2500,
  skipNavigate = false,
} = {}) {
  if (!skipNavigate) {
    await navigateWithRetry(page, `${frontendUrl}/student/resume`, { phaseLabel: 'ext_resume_page', onRetry: onNavRetry });
  }
  await page.locator('h1', { hasText: 'Resume Analyzer' }).waitFor({ state: 'visible', timeout: 15_000 });

  const resumeRowForFile = (targetName) =>
    page.locator('div.flex-wrap')
      .filter({ has: page.locator('button', { hasText: targetName }) })
      .filter({ has: page.getByRole('button', { name: 'Remove version' }) })
      .last();

  const effectivePoll = pollApiFn || ((analysisId) => apiCall(apiBase, `/upload/resume/analyses/${analysisId}`, { token: studentToken }));
  let dialogCount = 0;
  const onDialog = (d) => {
    dialogCount += 1;
    Promise.resolve(d.accept()).catch(() => {});
  };
  addSafeListener(page, 'dialog', onDialog);

  try {
    const uploadAndWaitCompleted = async (fileName, pdfText) => {
      markStateChangingAction?.();
      const { matched: upMatched } = await awaitResponseAcrossAction(page, {
        predicate: (r) => matchApiEndpointResponse(r, '/api/upload/resume', 'POST', apiBase),
        actionFn: async () => {
          await page.locator('input[type="file"]').setInputFiles({
            name: fileName,
            mimeType: 'application/pdf',
            buffer: buildSyntheticPdfBuffer(pdfText),
          });
          await page.getByRole('button', { name: /Analyze Resume with AI/i }).click();
        },
        timeoutMs: 30_000,
        phaseLabel: `ext_resume_upload_${fileName}`,
      });
      const upJson = await upMatched.jsonPromise;
      if (upMatched.status !== 201) {
        const safe = sanitizeApiBody(upJson);
        throw new Error(
          `Resume upload ${fileName} returned HTTP ${upMatched.status} `
          + `(requestId=${upMatched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
        );
      }
      const { analysisId } = upJson || {};
      assert(Boolean(analysisId), `Resume upload ${fileName} missing analysisId`);
      uploadedIds.add(analysisId);

      let completed = false;
      let lastStatus = 'unknown';
      for (let i = 0; i < maxPolls; i++) {
        const check = await effectivePoll(analysisId);
        const status = check?.json?.analysis?.analysisStatus || check?.analysis?.analysisStatus || 'unknown';
        lastStatus = status;
        if (status === 'completed') {
          completed = true;
          break;
        }
        if (status === 'failed') {
          const errMsg = check?.json?.analysis?.analysisError || check?.analysis?.analysisError || 'unknown';
          throw new Error(`Staging AI resume analysis failed for ${fileName}: ${errMsg}`);
        }
        if (i < maxPolls - 1 && pollIntervalMs > 0) {
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
      }
      assert(
        completed,
        `Staging AI resume analysis timed out for ${fileName} (${analysisId}) after ${maxPolls} polls (lastStatus=${lastStatus})`
      );
      const doneRow = page.locator('button', { hasText: fileName }).first();
      await doneRow.getByText('Analyzed', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
      return analysisId;
    };

    const v1Name = `qa-v1-${ts}.pdf`;
    const v2Name = `qa-v2-${ts}.pdf`;
    const v1Id = await uploadAndWaitCompleted(v1Name, 'QA Software Engineer Resume V1 Python JavaScript React MongoDB Experience Projects Education Summary Skills Contact');
    const v2Id = await uploadAndWaitCompleted(v2Name, 'QA Software Engineer Resume V2 Distributed Systems NodeJS React PostgreSQL Docker Kubernetes Experience Projects Education Skills');

    // Confirm v2 became Current automatically and Make current switches back to v1 cleanly
    const v1RowWrapper = resumeRowForFile(v1Name);
    const makeCurrentBtn = v1RowWrapper.getByRole('button', { name: 'Make current' });
    await makeCurrentBtn.waitFor({ state: 'visible', timeout: 15_000 });
    markStateChangingAction?.();
    const { matched: makeCurrentMatched } = await awaitResponseAcrossAction(page, {
      predicate: (r) => matchApiEndpointResponse(r, `/api/documents/resume/${v1Id}/current`, 'PUT', apiBase),
      actionFn: () => makeCurrentBtn.click(),
      timeoutMs: 30_000,
      phaseLabel: 'ext_resume_make_current',
    });
    const makeCurrentJson = await makeCurrentMatched.jsonPromise;
    if (makeCurrentMatched.status !== 200) {
      const safe = sanitizeApiBody(makeCurrentJson);
      throw new Error(
        `Make current for ${v1Name} returned HTTP ${makeCurrentMatched.status} `
        + `(requestId=${makeCurrentMatched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
      );
    }
    await page.getByText('Current résumé version updated.').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('button', { hasText: v1Name }).first().getByText('Current', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

    // Withdraw both temporary synthetic uploads via UI & verify HTTP 200/202 + HTTP 410 afterwards
    for (const [targetName, targetId] of [[v2Name, v2Id], [v1Name, v1Id]]) {
      const row = resumeRowForFile(targetName);
      const removeBtn = row.getByRole('button', { name: 'Remove version' });
      await removeBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await removeBtn.click({ trial: true, timeout: 15_000 });
      const dialogBefore = dialogCount;
      markStateChangingAction?.();
      const { matched: delMatched } = await awaitResponseAcrossAction(page, {
        predicate: (r) => matchApiEndpointResponse(r, `/api/documents/resume/${targetId}`, 'DELETE', apiBase),
        actionFn: async () => {
          await removeBtn.click();
          assert(
            dialogCount > dialogBefore,
            `Remove version click for ${targetName} (${targetId}) did not trigger confirmation dialog (possible busy-state click drop)`
          );
        },
        timeoutMs: 30_000,
        phaseLabel: `ext_resume_withdraw_${targetName}`,
      });
      const delJson = await delMatched.jsonPromise;
      if (delMatched.status !== 200 && delMatched.status !== 202) {
        const safe = sanitizeApiBody(delJson);
        throw new Error(
          `Remove version for ${targetName} returned HTTP ${delMatched.status} `
          + `(requestId=${delMatched.requestId}, code=${safe.code || 'none'}, message=${JSON.stringify(safe.message)})`
        );
      }
      assert(delJson?.success === true && delJson?.status !== 'held', `Unexpected withdrawal state for ${targetName}: ${JSON.stringify(delJson?.status)}`);
      withdrawnIds.add(targetId);
      await page.locator('button', { hasText: targetName }).waitFor({ state: 'detached', timeout: 15_000 });
    }

    if (verify410Fn) {
      await verify410Fn([v1Id, v2Id]);
    } else if (studentToken) {
      for (const withdrawnId of [v1Id, v2Id]) {
        const viewCheck = await apiCall(apiBase, `/upload/resume/view/${withdrawnId}`, { token: studentToken });
        assertApiStatus(viewCheck, 410, `Withdrawn synthetic QA resume ${withdrawnId} view endpoint did not return 410`);
        const signedCheck = await apiCall(apiBase, `/upload/resume/signed-url/${withdrawnId}`, { token: studentToken });
        assertApiStatus(signedCheck, 410, `Withdrawn synthetic QA resume ${withdrawnId} signed-url endpoint did not return 410`);
      }
    }

    return { v1Id, v2Id };
  } finally {
    removeSafeListener(page, 'dialog', onDialog);
  }
}

export async function runExtendedUiAcceptance({
  apiBase,
  frontendUrl,
  chromium,
  coordinatorEmail,
  coordinatorPass,
  studentEmail,
  studentPass,
  ts = Date.now(),
}) {
  const retryEvents = [];
  const uploadedIds = new Set();
  const withdrawnIds = new Set();
  const studentSession = await loginRole(apiBase, studentEmail, studentPass, 'student');
  const coordSession = await loginRole(apiBase, coordinatorEmail, coordinatorPass, 'faculty');
  assert(
    coordSession.user?.facultyLevel === 'coordinator',
    `QA_COORDINATOR_EMAIL did not resolve to facultyLevel=coordinator (got ${coordSession.user?.facultyLevel})`
  );

  // Confirm coordinator is denied admin-only API routes while retaining coordinator analytics access
  for (const adminEndpoint of ['/tickets/all', '/analytics/system', '/analytics/placements', '/users/advisor/health', '/od', '/support/contact']) {
    const rbacRes = await apiCall(apiBase, adminEndpoint, { token: coordSession.token });
    assertApiStatus(rbacRes, 403, `Coordinator RBAC admin boundary check failed on GET ${adminEndpoint}`);
  }
  const gpaScaleBlocked = await apiCall(apiBase, `/profile/${studentSession.user._id}/gpa-scale`, {
    method: 'PUT',
    token: coordSession.token,
    body: { gpaScale: 10 },
  });
  assertApiStatus(gpaScaleBlocked, 403, 'Coordinator RBAC admin boundary check failed on PUT /profile/:id/gpa-scale');
  const coordAnalyticsOk = await apiCall(apiBase, '/analytics/coordinator', { token: coordSession.token });
  assertApiStatus(coordAnalyticsOk, 200, 'Coordinator legitimate GET /analytics/coordinator check failed');
  logStepPass('ext-rbac-api', 'Coordinator API boundary (admin-only routes HTTP 403; /analytics/coordinator HTTP 200) verified');

  try {
    const result = await openStagingUiSession(
      chromium,
      frontendUrl,
      apiBase,
      async (browser, { markStateChangingAction }) => {
        const errors = [];
        const apiFailures = [];
        const coordinatorAdvisorCalls = [];
        let sawStg = false;
        let sawPrd = false;
        const context = await browser.newContext();
        const page = await context.newPage();
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('request', (req) => {
          if (req.url().startsWith(apiBase)) sawStg = true;
          if (req.url().includes('scholrboard.onrender.com')) sawPrd = true;
          if (req.url().includes('/activities/pending/all') || req.url().includes('/tickets/assigned')) {
            coordinatorAdvisorCalls.push(req.url());
          }
        });
        page.on('response', (res) => {
          if (res.url().startsWith(apiBase) && res.status() >= 400) {
            const pathname = new URL(res.url()).pathname;
            const reqId = res.headers()['rndr-id'] || res.headers()['x-request-id'] || 'none';
            apiFailures.push(`${res.request().method()} ${pathname} -> HTTP ${res.status()} (requestId=${reqId})`);
          }
        });
        const onNavRetry = (evt) => retryEvents.push(evt);
        try {
          // 1. Coordinator browser flow + OD routing + RBAC check
          await navigateWithRetry(page, `${frontendUrl}/login/faculty`, { phaseLabel: 'ext_coordinator_login', onRetry: onNavRetry });
          await waitForPortalLoginReady(page, 'faculty', { phaseLabel: 'ext_coordinator_login_ready' });
          await submitPortalLogin(page, {
            portalRole: 'faculty',
            email: coordinatorEmail,
            password: coordinatorPass,
            apiBase,
            expectedPrefix: '/faculty',
            phaseLabel: 'ext_coordinator_login',
            markStateChangingAction,
          });
          await page.locator('h1', { hasText: 'Department Coordinator Portal' }).waitFor({ state: 'visible', timeout: 15_000 });
          assert(coordinatorAdvisorCalls.length === 0, `Coordinator dashboard triggered advisor-only requests: ${coordinatorAdvisorCalls.join(', ')}`);

          await page.getByText('Pending OD Requests').first().click();
          await page.waitForURL((u) => u.pathname === '/faculty/od-approvals', { timeout: 15_000 });
          await page.locator('h1', { hasText: 'On-Duty (OD) Approvals' }).waitFor({ state: 'visible', timeout: 15_000 });
          await page.getByText('Department oversight (assigned advisees editable)').waitFor({ state: 'visible', timeout: 10_000 });

          await assertRoleRouteBlocked(page, `${frontendUrl}/admin`, {
            phaseLabel: 'ext_coordinator_admin_block',
            expectedRole: 'faculty',
            expectedFacultyLevel: 'coordinator',
            forbiddenPrefix: '/admin',
            expectedSettledPrefix: '/faculty',
            expectedHeading: 'Department Coordinator Portal',
            navMethod: 'goto',
            apiBase,
            onRetry: onNavRetry,
          });
          await assertRoleRouteBlocked(page, `${frontendUrl}/admin/advisors`, {
            phaseLabel: 'ext_coordinator_admin_advisors_block',
            expectedRole: 'faculty',
            expectedFacultyLevel: 'coordinator',
            forbiddenPrefix: '/admin',
            expectedSettledPrefix: '/faculty',
            expectedHeading: 'Department Coordinator Portal',
            navMethod: 'goto',
            apiBase,
            onRetry: onNavRetry,
          });
          await assertRoleRouteBlocked(page, `${frontendUrl}/admin/advisors`, {
            phaseLabel: 'ext_coordinator_admin_reload_block',
            expectedRole: 'faculty',
            expectedFacultyLevel: 'coordinator',
            forbiddenPrefix: '/admin',
            expectedSettledPrefix: '/faculty',
            expectedHeading: 'Department Coordinator Portal',
            navMethod: 'reload',
            apiBase,
          });
          await assertRoleRouteBlocked(page, `${frontendUrl}/faculty/od-approvals`, {
            phaseLabel: 'ext_coordinator_back_block',
            expectedRole: 'faculty',
            expectedFacultyLevel: 'coordinator',
            forbiddenPrefix: '/admin',
            expectedSettledPrefix: '/faculty',
            expectedHeading: /Department Coordinator Portal|On-Duty \(OD\) Approvals/,
            navMethod: 'back',
            apiBase,
          });
          logStepPass('ext-coordinator', 'Coordinator login, 0 advisor-only calls, OD routing, /admin + /admin/advisors reload/back block & sanitized RBAC verified');

          // 2. AI Coach live Deloitte HCE + contextual multi-turn continuity
          await page.evaluate(() => localStorage.clear());
          await navigateWithRetry(page, `${frontendUrl}/login/student`, { phaseLabel: 'ext_student_login', onRetry: onNavRetry });
          await waitForPortalLoginReady(page, 'student', { phaseLabel: 'ext_student_login_ready' });
          await submitPortalLogin(page, {
            portalRole: 'student',
            email: studentEmail,
            password: studentPass,
            apiBase,
            expectedPrefix: '/student',
            phaseLabel: 'ext_student_login',
            markStateChangingAction,
          });

          await runAiCoachDeloitteUiFlow(page, {
            apiBase,
            frontendUrl,
            onNavRetry,
            markStateChangingAction,
          });
          logStepPass('ext-ai-coach', 'AI Coach Deloitte HCE + multi-turn contextual follow-up verified on staging');

          // 3. Resume upload, replacement, version switching & withdrawal cleanup (410)
          await runResumeVersioningUiFlow(page, {
            apiBase,
            frontendUrl,
            studentToken: studentSession.token,
            uploadedIds,
            withdrawnIds,
            ts,
            onNavRetry,
            markStateChangingAction,
          });
          logStepPass('ext-resume', 'Resume upload, replacement, Make current switch, withdrawal, and 410 enforcement verified on staging');

          return { sawStagingApi: sawStg, sawProdApi: sawPrd, uiErrors: errors, uiApiFailures: apiFailures };
        } finally {
          await context.close().catch(() => {});
        }
      },
      { allowSessionRetry: true, onRetry: (evt) => retryEvents.push(evt), phaseLabel: 'ext_ui_session' }
    );
    assert(
      result.sawStagingApi && !result.sawProdApi && result.uiErrors.length === 0 && result.uiApiFailures.length === 0,
      `Extended QA UI check failed (staging=${result.sawStagingApi}, prod=${result.sawProdApi}, pageErrors=${result.uiErrors.length}, apiFailures=${JSON.stringify(result.uiApiFailures)})`
    );
    return { ...result, uploadedIds: [...uploadedIds], withdrawnIds: [...withdrawnIds], retryEvents };
  } finally {
    // Cleanup safety net only for uploads not already withdrawn cleanly via UI
    await cleanupUploadedResumeIds({
      apiBase,
      uploadedIds,
      withdrawnIds,
      token: studentSession.token,
    });
  }
}

export async function runAcceptance() {
  const resetOnly = process.argv.includes('--reset-only');
  const recommendationsOnly = process.argv.includes('--recommendations-only');
  const uiOnly = process.argv.includes('--ui-only');
  const extendedUiOnly = process.argv.includes('--extended-ui-only');
  const aiCoachOnly = process.argv.includes('--ai-coach-only');
  const resumeOnly = process.argv.includes('--resume-only');
  const activeTargetedModes = [resetOnly, recommendationsOnly, uiOnly, extendedUiOnly, aiCoachOnly, resumeOnly].filter(Boolean);
  if (activeTargetedModes.length > 1) {
    throw new Error('Specify only one targeted mode flag (--ui-only, --extended-ui-only, --ai-coach-only, --resume-only, --reset-only, or --recommendations-only)');
  }
  const triggerReset = process.argv.includes('--trigger-reset') || process.argv.includes('--interactive-reset') || resetOnly;
  const interactiveReset = process.argv.includes('--interactive-reset') || (resetOnly && process.stdin.isTTY);
  const skipRestore = process.argv.includes('--no-restore');

  const apiBase = (process.env.SCHOLR_QA_STAGING_API_URL || '').trim();
  const frontendUrl = (process.env.SCHOLR_QA_STAGING_FRONTEND_URL || '').trim();
  validateStagingTargets(apiBase, frontendUrl);

  const adminEmail = (process.env.QA_ADMIN_EMAIL || '').trim();
  const advisorEmail = (process.env.QA_ADVISOR_EMAIL || '').trim();
  const coordinatorEmail = (process.env.QA_COORDINATOR_EMAIL || '').trim();
  const studentEmail = (process.env.SCHOLR_QA_STUDENT_EMAIL || '').trim();
  const sharedPass = process.env.QA_SEED_PASSWORD || '';
  const studentPass = process.env.SCHOLR_QA_STUDENT_PASSWORD || sharedPass;
  const adminPass = process.env.QA_ADMIN_PASSWORD || sharedPass;
  const advisorPass = process.env.QA_ADVISOR_PASSWORD || sharedPass;
  const coordinatorPass = process.env.QA_COORDINATOR_PASSWORD || sharedPass;

  const requiredCreds = (resetOnly || recommendationsOnly || aiCoachOnly || resumeOnly)
    ? { studentEmail, studentPass }
    : extendedUiOnly
      ? { coordinatorEmail, studentEmail, coordinatorPass, studentPass }
      : uiOnly
        ? { adminEmail, advisorEmail, studentEmail, adminPass, advisorPass, studentPass }
        : { adminEmail, advisorEmail, coordinatorEmail, studentEmail, adminPass, advisorPass, coordinatorPass, studentPass };
  for (const [k, v] of Object.entries(requiredCreds)) {
    if (!v) throw new Error(`Missing required QA acceptance credential env: ${k}`);
  }

  const ts = Date.now();
  const modeName = resetOnly
    ? 'reset-only'
    : recommendationsOnly
      ? 'recommendations-only'
      : uiOnly
        ? 'ui-only'
        : extendedUiOnly
          ? 'extended-ui-only'
          : aiCoachOnly
            ? 'ai-coach-only'
            : resumeOnly
              ? 'resume-only'
              : 'full';
  const report = { ts, mode: modeName, checks: {} };
  const pwUrl = pathToFileURL(path.resolve(process.cwd(), 'testing/node_modules/playwright/index.mjs')).href;
  const { chromium } = await import(pwUrl);

  if (aiCoachOnly || resumeOnly) {
    const retryEvents = [];
    const uploadedIds = new Set();
    const withdrawnIds = new Set();
    const studentSession = await loginRole(apiBase, studentEmail, studentPass, 'student');
    try {
      const uiResult = await openStagingUiSession(
        chromium,
        frontendUrl,
        apiBase,
        async (browser, { markStateChangingAction }) => {
          const errors = [];
          const apiFailures = [];
          let sawStg = false;
          let sawPrd = false;
          const context = await browser.newContext();
          const page = await context.newPage();
          page.on('pageerror', (e) => errors.push(e.message));
          page.on('request', (req) => {
            if (req.url().startsWith(apiBase)) sawStg = true;
            if (req.url().includes('scholrboard.onrender.com')) sawPrd = true;
          });
          page.on('response', (res) => {
            if (res.url().startsWith(apiBase) && res.status() >= 400) {
              const pathname = new URL(res.url()).pathname;
              const reqId = res.headers()['rndr-id'] || res.headers()['x-request-id'] || 'none';
              apiFailures.push(`${res.request().method()} ${pathname} -> HTTP ${res.status()} (requestId=${reqId})`);
            }
          });
          const onNavRetry = (evt) => retryEvents.push(evt);
          try {
            await navigateWithRetry(page, `${frontendUrl}/login/student`, { phaseLabel: `${modeName}_student_login`, onRetry: onNavRetry });
            await waitForPortalLoginReady(page, 'student', { phaseLabel: `${modeName}_student_login_ready` });
            await submitPortalLogin(page, {
              portalRole: 'student',
              email: studentEmail,
              password: studentPass,
              apiBase,
              expectedPrefix: '/student',
              phaseLabel: `${modeName}_student_login`,
              markStateChangingAction,
            });
            if (aiCoachOnly) {
              await runAiCoachDeloitteUiFlow(page, {
                apiBase,
                frontendUrl,
                onNavRetry,
                markStateChangingAction,
              });
              logStepPass('ext-ai-coach', 'Standalone --ai-coach-only Deloitte HCE + multi-turn contextual follow-up verified on staging');
            } else {
              await runResumeVersioningUiFlow(page, {
                apiBase,
                frontendUrl,
                studentToken: studentSession.token,
                uploadedIds,
                withdrawnIds,
                ts,
                onNavRetry,
                markStateChangingAction,
              });
              logStepPass('ext-resume', 'Standalone --resume-only upload, replacement, Make current, withdrawal, and 410 enforcement verified on staging');
            }
            return { sawStagingApi: sawStg, sawProdApi: sawPrd, uiErrors: errors, uiApiFailures: apiFailures };
          } finally {
            await context.close().catch(() => {});
          }
        },
        { allowSessionRetry: true, onRetry: (evt) => retryEvents.push(evt), phaseLabel: `${modeName}_session` }
      );
      assert(
        uiResult.sawStagingApi && !uiResult.sawProdApi && uiResult.uiErrors.length === 0 && uiResult.uiApiFailures.length === 0,
        `Standalone ${modeName} check failed (staging=${uiResult.sawStagingApi}, prod=${uiResult.sawProdApi}, pageErrors=${uiResult.uiErrors.length}, apiFailures=${JSON.stringify(uiResult.uiApiFailures)})`
      );
      if (aiCoachOnly) {
        report.checks.aiCoachDeloitteMultiTurn = 'PASS';
      } else {
        report.checks.resumeVersioningAndWithdrawal = 'PASS';
      }
      report.checks.uiRetriesObserved = retryEvents.length;
      console.log(JSON.stringify(report, null, 2));
      return;
    } finally {
      if (resumeOnly) {
        await cleanupUploadedResumeIds({
          apiBase,
          uploadedIds,
          withdrawnIds,
          token: studentSession.token,
        });
      }
    }
  }

  if (extendedUiOnly) {
    const extResult = await runExtendedUiAcceptance({
      apiBase,
      frontendUrl,
      chromium,
      coordinatorEmail,
      coordinatorPass,
      studentEmail,
      studentPass,
      ts,
    });
    report.checks.coordinatorPortalUi = 'PASS';
    report.checks.aiCoachDeloitteMultiTurn = 'PASS';
    report.checks.resumeVersioningAndWithdrawal = 'PASS';
    report.checks.uiRetriesObserved = extResult.retryEvents.length;
    logStepPass('ext-ui', `Standalone --extended-ui-only passed (Coordinator UI/RBAC, AI Coach Deloitte HCE multi-turn, Resume versioning & 410 withdrawal; retries=${extResult.retryEvents.length})`);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (uiOnly) {
    const student = await loginRole(apiBase, studentEmail, studentPass, 'student');
    const preProfileRes = assertApiStatus(
      await apiCall(apiBase, '/profile/me', { token: student.token }),
      200,
      'Fetch student profile for --ui-only baseline failed'
    );
    const profile = preProfileRes.json?.profile;
    const qaGithubHandle = (process.env.QA_GITHUB_USERNAME || profile?.codingStats?.profiles?.github || '').trim();
    assert(Boolean(qaGithubHandle), 'QA student missing linked GitHub handle in /profile/me; run GitHub sync before --ui-only');
    const ghSnapshot = assertGithubSyncedProfile(profile, null, preProfileRes.requestId || 'ui-only-profile');
    report.checks.githubSyncedBaseline = { handle: qaGithubHandle, ...ghSnapshot };
    logStepPass('7-precheck', `Verified existing synced GitHub snapshot for @${qaGithubHandle} (developerScore=${ghSnapshot.developerScore}, read-only)`);

    const uiResult = await runStep7PortalUiAcceptance({
      apiBase,
      frontendUrl,
      chromium,
      adminEmail,
      adminPass,
      advisorEmail,
      advisorPass,
      studentEmail,
      studentPass,
      qaGithubHandle,
      developerScore: ghSnapshot.developerScore,
    });
    report.checks.facultyAdminPortalUi = 'PASS';
    report.checks.studentGithubDeveloperUi = 'PASS';
    report.checks.studentDashboardRecommendationsUi = 'PASS';
    report.checks.uiRetriesObserved = uiResult.retryEvents.length;
    logStepPass('7/8', `Standalone --ui-only passed (Faculty, Admin & Student portals + Developer Score + Dashboard AI Smart Suggestions; retries=${uiResult.retryEvents.length})`);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (recommendationsOnly) {
    const student = await loginRole(apiBase, studentEmail, studentPass, 'student');
    const recsApiRes = await apiCall(apiBase, '/ai/recommendations', { token: student.token, timeoutMs: 75_000 });
    report.checks.dashboardRecommendationsApi = assertDashboardRecommendationsResponse(recsApiRes, recsApiRes.requestId || 'none');
    logStepPass('rec-api', `Dashboard AI recommendations API returned ${report.checks.dashboardRecommendationsApi.count} normalized items (degraded=${report.checks.dashboardRecommendationsApi.degraded})`);

    const uiResult = await openStagingUiSession(chromium, frontendUrl, apiBase, async (browser, { markStateChangingAction }) => {
      const errors = [];
      const apiFailures = [];
      let sawStg = false;
      let sawPrd = false;
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('request', (req) => {
          if (req.url().startsWith(apiBase)) sawStg = true;
          if (req.url().includes('scholrboard.onrender.com')) sawPrd = true;
        });
        page.on('response', (res) => {
          if (res.url().startsWith(apiBase) && res.status() >= 400) {
            const pathname = new URL(res.url()).pathname;
            const reqId = res.headers()['rndr-id'] || res.headers()['x-request-id'] || 'none';
            apiFailures.push(`${res.request().method()} ${pathname} -> HTTP ${res.status()} (requestId=${reqId})`);
          }
        });

        await navigateWithRetry(page, `${frontendUrl}/login/student`, { phaseLabel: 'recommendations_only_login' });
        await waitForPortalLoginReady(page, 'student', { phaseLabel: 'recommendations_only_login_ready' });
        await page.locator('#student-login-email').fill(studentEmail);
        await page.locator('#student-login-password').fill(studentPass);
        markStateChangingAction();
        await verifyDashboardRecommendationsUi(
          page,
          async () => {
            await page.getByRole('button', { name: 'Sign in' }).click();
            await page.waitForURL((u) => u.pathname === '/student' || u.pathname.startsWith('/student/dashboard'), { timeout: 25_000 });
          },
          { phaseLabel: 'recommendations_only_student_login' }
        );
        return { sawStagingApi: sawStg, sawProdApi: sawPrd, uiErrors: errors, uiApiFailures: apiFailures };
      } finally {
        await context.close().catch(() => {});
      }
    });
    assert(
      uiResult.sawStagingApi && !uiResult.sawProdApi && uiResult.uiErrors.length === 0 && uiResult.uiApiFailures.length === 0,
      `Dashboard recommendations UI check failed (staging=${uiResult.sawStagingApi}, prod=${uiResult.sawProdApi}, pageErrors=${uiResult.uiErrors.length}, apiFailures=${JSON.stringify(uiResult.uiApiFailures)})`
    );
    report.checks.dashboardRecommendationsUi = 'PASS';
    logStepPass('rec-ui', 'Student Dashboard AI Smart Suggestions rendered normalized recommendations -> staging API with 0 errors');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (resetOnly) {
    await loginRole(apiBase, studentEmail, studentPass, 'student');
    report.checks.studentBaselineSignIn = 'PASS';
    logStepPass('reset-precheck', 'Existing QA student baseline credentials verified before rotation');

    const resetResult = await runPasswordResetAcceptance({
      apiBase,
      frontendUrl,
      chromium,
      studentEmail,
      expectedPassword: studentPass,
      triggerReset,
      interactiveReset,
      restorePassword: !skipRestore,
      ts,
    });
    Object.assign(report.checks, resetResult);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  // 1. Multi-role logins
  const admin = await loginRole(apiBase, adminEmail, adminPass, 'admin');
  const advisor = await loginRole(apiBase, advisorEmail, advisorPass, 'faculty');
  const coordinator = await loginRole(apiBase, coordinatorEmail, coordinatorPass, 'faculty');
  const student = await loginRole(apiBase, studentEmail, studentPass, 'student');
  report.checks.multiRoleLogins = 'PASS';
  logStepPass('1/8', 'Multi-role logins (admin, advisor, coordinator, student)');

  // 2. Tracks & personalization
  const tracksRes = await apiCall(apiBase, '/tracks', { token: student.token });
  assertApiStatus(tracksRes, 200, 'List seeded tracks failed');
  assert(Array.isArray(tracksRes.json?.tracks) && tracksRes.json.tracks.length >= 2, 'Expected >= 2 seeded engineering tracks');
  const sweTrack = tracksRes.json.tracks.find((t) => t.slug === 'software_engineering') || tracksRes.json.tracks[0];
  const setTrackRes = await apiCall(apiBase, '/tracks/set', { method: 'PATCH', token: student.token, body: { trackId: sweTrack._id } });
  assertApiStatus(setTrackRes, 200, 'Student track selection failed');
  report.checks.tracks = { count: tracksRes.json.tracks.length, selected: sweTrack.slug };
  logStepPass('2/8', `Tracks verified (${tracksRes.json.tracks.length} tracks, selected ${sweTrack.slug})`);

  // 3. Ensure student has an active staging resume URL, verified SYNCED GitHub + Developer Score, and unverified academic profile baseline
  let profileRes = assertApiStatus(await apiCall(apiBase, '/profile/me', { token: student.token }), 200, 'Fetch student profile failed');
  let qaGithubHandle = (process.env.QA_GITHUB_USERNAME || profileRes.json?.profile?.codingStats?.profiles?.github || 'octocat').trim();
  if (!profileRes.json?.profile?.codingStats?.profiles?.github) {
    assertApiStatus(await apiCall(apiBase, '/coding/link/github', {
      method: 'POST',
      token: student.token,
      body: { username: qaGithubHandle },
    }), 200, 'Staging QA student GitHub profile link failed');
  }
  const ghSyncRes = assertApiStatus(await apiCall(apiBase, '/developer/sync/github', {
    method: 'POST',
    token: student.token,
  }), 200, 'Staging QA student GitHub sync failed');
  const postSyncProfileRes = assertApiStatus(await apiCall(apiBase, '/profile/me', { token: student.token }), 200, 'Fetch post-sync student profile failed');
  report.checks.githubSync = {
    handle: qaGithubHandle,
    ...assertGithubSyncedProfile(postSyncProfileRes.json?.profile, ghSyncRes.json, ghSyncRes.requestId),
  };
  logStepPass('2b/8', `GitHub synced for @${qaGithubHandle} (SYNCED, githubWeight=${report.checks.githubSync.githubWeight}, developerScore=${report.checks.githubSync.developerScore})`);

  let resumeUrl = profileRes.json?.profile?.resumeUrl;
  if (!resumeUrl) {
    const pdfBytes = await buildSamplePdfBytes();
    const form = new FormData();
    form.append('resume', new Blob([pdfBytes], { type: 'application/pdf' }), `qa-staging-resume-${ts}.pdf`);
    const upRes = assertApiStatus(await apiCall(apiBase, '/upload/resume', { method: 'POST', token: student.token, body: form }), 201, 'Resume upload failed');
    assert(Boolean(upRes.json?.fileUrl), formatApiFailure(upRes, 'Resume upload response missing fileUrl'));
    resumeUrl = upRes.json.fileUrl;
  }

  const acadPayload = { gpa: 8.8, gpaScale: 10, graduationYear: 2027, attendanceOverall: 92 };
  await prepareUnverifiedAcademicState({
    requestFn: (pathname, opts) => apiCall(apiBase, pathname, opts),
    studentId: student.user._id,
    adminToken: admin.token,
    studentToken: student.token,
    targetValues: acadPayload,
  });

  // 4. Admin creates + publishes restricted Placement Drive, unrestricted Placement Drive, and Scholarships (GPA-gated + Non-GPA)
  const deadline = new Date(Date.now() + 7 * 86400000).toISOString();
  const oppRes = assertApiStatus(await apiCall(apiBase, '/opportunities', {
    method: 'POST',
    token: admin.token,
    body: {
      driveCode: `QA-DRV-${ts}`,
      title: 'QA Software Engineer',
      company: `QA Corp ${ts}`,
      type: 'Full-time',
      description: 'Staging QA placement drive verifying academic enforcement.',
      deadline,
      eligibility: { minCGPA: 7.5, eligibleDepartments: ['CSE'], minSemester: 5, passingYear: 2027, maxActiveBacklogs: 2 },
    },
  }), 201, 'Create placement failed');
  assert(Boolean(oppRes.json?.opportunity?._id), formatApiFailure(oppRes, 'Create placement missing opportunity._id'));
  const oppId = oppRes.json.opportunity._id;
  assertApiStatus(await apiCall(apiBase, `/opportunities/${oppId}/publish`, { method: 'PUT', token: admin.token }), 200, 'Publish placement failed');

  const oppOpenRes = assertApiStatus(await apiCall(apiBase, '/opportunities', {
    method: 'POST',
    token: admin.token,
    body: {
      driveCode: `QA-OPEN-DRV-${ts}`,
      title: 'QA Open Role',
      company: `QA Open Corp ${ts}`,
      type: 'Internship',
      description: 'Staging QA drive without academic verification restrictions.',
      deadline,
      eligibility: { minCGPA: null, eligibleDepartments: ['CSE'], minSemester: 5, passingYear: null, minAttendance: null, maxActiveBacklogs: 2 },
    },
  }), 201, 'Create unrestricted placement failed');
  assert(Boolean(oppOpenRes.json?.opportunity?._id), formatApiFailure(oppOpenRes, 'Create unrestricted placement missing opportunity._id'));
  const oppOpenId = oppOpenRes.json.opportunity._id;
  assertApiStatus(await apiCall(apiBase, `/opportunities/${oppOpenId}/publish`, { method: 'PUT', token: admin.token }), 200, 'Publish unrestricted placement failed');

  const schGpaRes = assertApiStatus(await apiCall(apiBase, '/scholarships', {
    method: 'POST',
    token: admin.token,
    body: {
      title: `QA Merit Scholarship ${ts}`,
      provider: 'QA Foundation',
      amount: 50000,
      description: 'GPA & 4.0-equivalence staging check.',
      deadline,
      eligibility: {
        minCGPA: 8.5,
        gpaScale: 10,
        gpaThresholds: [{ scale: 4, minimum: 3.4 }],
        eligibleDepartments: ['CSE'],
      },
    },
  }), 201, 'Create GPA scholarship failed');
  assert(Boolean(schGpaRes.json?.scholarship?._id), formatApiFailure(schGpaRes, 'Create GPA scholarship missing scholarship._id'));
  const schGpaId = schGpaRes.json.scholarship._id;
  assertApiStatus(await apiCall(apiBase, `/scholarships/${schGpaId}/publish`, { method: 'PUT', token: admin.token }), 200, 'Publish GPA scholarship failed');

  const schOpenRes = assertApiStatus(await apiCall(apiBase, '/scholarships', {
    method: 'POST',
    token: admin.token,
    body: {
      title: `QA Open Aid ${ts}`,
      provider: 'QA Community Fund',
      amount: 15000,
      description: 'Non-GPA need-based staging check.',
      deadline,
      eligibility: { minCGPA: null, eligibleDepartments: ['CSE'] },
    },
  }), 201, 'Create non-GPA scholarship failed');
  assert(Boolean(schOpenRes.json?.scholarship?._id), formatApiFailure(schOpenRes, 'Create non-GPA scholarship missing scholarship._id'));
  const schOpenId = schOpenRes.json.scholarship._id;
  assertApiStatus(await apiCall(apiBase, `/scholarships/${schOpenId}/publish`, { method: 'PUT', token: admin.token }), 200, 'Publish open scholarship failed');

  // Unverified student must be blocked from restricted placement & scholarship (with 0 created apps), yet allowed on unrestricted drives & scholarships
  const matchUnverRes = assertApiStatus(await apiCall(apiBase, '/opportunities/matching', { token: student.token }), 200, 'Fetch unverified matching opportunities failed');
  const matchRestrictedUnver = matchUnverRes.json?.opportunities?.find((o) => String(o._id) === String(oppId));
  const matchOpenUnver = matchUnverRes.json?.opportunities?.find((o) => String(o._id) === String(oppOpenId));
  assert(matchRestrictedUnver?.isEligible === false, 'Expected unverified student ineligible for restricted drive in matching');
  assertMatchingItemEligible(matchOpenUnver, 'Unverified student vs unrestricted placement drive');

  const unverifiedApplyOpp = assertApiStatus(await apiCall(apiBase, `/applications/opportunity/${oppId}/apply`, { method: 'POST', token: student.token, body: { resumeUrl } }), 400, 'Expected unverified placement apply rejection');
  assert(unverifiedApplyOpp.json?.code === 'VERIFICATION_REQUIRED', formatApiFailure(unverifiedApplyOpp, 'Expected VERIFICATION_REQUIRED on unverified placement apply'));
  const myAppsBeforeVerify = assertApiStatus(await apiCall(apiBase, '/applications/my', { token: student.token }), 200, 'Verify no application created failed');
  assert(!myAppsBeforeVerify.json?.applications?.some((a) => String(a.opportunityId?._id || a.opportunityId) === String(oppId)), 'Rejected unverified placement attempt must not create an application');

  const unverifiedOpenOppApply = assertApiStatus(await apiCall(apiBase, `/applications/opportunity/${oppOpenId}/apply`, { method: 'POST', token: student.token, body: { resumeUrl } }), 201, 'Unrestricted placement drive should allow unverified student');
  assert(unverifiedOpenOppApply.json?.application?.eligibilitySnapshot?.policyVersion === 2, 'Unrestricted placement drive application should keep policyVersion 2');

  const unverifiedApplySch = assertApiStatus(await apiCall(apiBase, `/scholarships/${schGpaId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } }), 400, 'Expected unverified GPA scholarship apply rejection');
  assert(unverifiedApplySch.json?.code === 'VERIFICATION_REQUIRED', formatApiFailure(unverifiedApplySch, 'Expected VERIFICATION_REQUIRED on unverified GPA scholarship apply'));

  assertApiStatus(await apiCall(apiBase, `/scholarships/${schOpenId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } }), 201, 'Non-GPA scholarship should allow unverified student');

  // Coordinator must receive 403 trying to verify academics
  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, {
    method: 'PUT',
    token: coordinator.token,
    body: { values: acadPayload },
  }), 403, 'Coordinator academic verification rejection check failed');

  // Assigned advisor lists advisee and verifies academics
  const advisees = assertApiStatus(await apiCall(apiBase, '/users/advisor/students', { token: advisor.token }), 200, 'Fetch advisor advisees failed');
  assert(advisees.json?.students?.some((s) => String(s._id) === String(student.user._id)), 'Assigned QA student missing from advisor roster');

  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, {
    method: 'PUT',
    token: advisor.token,
    body: { values: acadPayload },
  }), 200, 'Assigned advisor academic verification failed');
  const afterVerifyRes = assertApiStatus(await apiCall(apiBase, '/profile/me', { token: student.token }), 200, 'Fetch verified profile failed');
  for (const field of ['gpa', 'gpaScale', 'graduationYear', 'attendanceOverall']) {
    assert(isProfileFieldVerified(afterVerifyRes.json?.profile, field), `Expected profile.${field} verified after advisor attestation`);
  }

  // Verified student now succeeds on placement and GPA scholarship
  const matchOpp10 = assertApiStatus(await apiCall(apiBase, '/opportunities/matching', { token: student.token }), 200, 'Fetch matching opportunities failed');
  const matchedOpp10 = matchOpp10.json?.opportunities?.find((o) => String(o._id) === String(oppId));
  assertMatchingItemEligible(matchedOpp10, '8.8/10.0 verified student vs 7.5/10.0 placement threshold');
  const verifiedOppApply = assertApiStatus(await apiCall(apiBase, `/applications/opportunity/${oppId}/apply`, { method: 'POST', token: student.token, body: { resumeUrl } }), 201, 'Verified placement apply failed');
  assert(verifiedOppApply.json?.application?.eligibilitySnapshot?.policyVersion === 2, 'Verified strict placement application must record policyVersion 2');
  assertApiStatus(await apiCall(apiBase, `/scholarships/${schGpaId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } }), 201, 'Verified GPA scholarship apply failed');

  // Admin GPA scale switch (10 -> 4) & threshold equivalence check, plus dedicated 4.0-scale scholarship application
  const lowerRes = assertApiStatus(await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: { gpa: 3.6 } }), 200, 'Lower GPA pre-scale check failed');
  assert(!isProfileFieldVerified(lowerRes.json?.profile, 'gpa'), 'Editing attested GPA must invalidate academicVerification.gpa');
  assert(isProfileFieldVerified(lowerRes.json?.profile, 'graduationYear'), 'Editing GPA alone must preserve unrelated verified graduationYear');
  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/gpa-scale`, { method: 'PUT', token: admin.token, body: { gpaScale: 4, reason: 'Staging QA 4.0 scale check' } }), 200, 'Admin gpaScale=4 update failed');
  const unverifiedMatch4 = assertApiStatus(await apiCall(apiBase, '/scholarships/matching', { token: student.token }), 200, 'Fetch 4.0-unverified matching scholarships failed');
  const unverifiedEntry4 = unverifiedMatch4.json?.scholarships?.find((s) => String(s._id) === String(schGpaId));
  assert(unverifiedEntry4?.isEligible === false && unverifiedEntry4?.eligibilityCode === 'VERIFICATION_REQUIRED', 'Expected 4.0 scale switch to require advisor re-verification');

  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, { method: 'PUT', token: advisor.token, body: { values: { gpa: 3.6, gpaScale: 4 } } }), 200, 'Re-verify 4.0 scale failed');
  const match4 = assertApiStatus(await apiCall(apiBase, '/scholarships/matching', { token: student.token }), 200, 'Fetch 4.0-verified matching scholarships failed');
  const matchedEntry = match4.json?.scholarships?.find((s) => String(s._id) === String(schGpaId));
  assertScholarshipMatchEligible(matchedEntry);

  const sch4Create = assertApiStatus(await apiCall(apiBase, '/scholarships', {
    method: 'POST',
    token: admin.token,
    body: {
      title: `QA 4.0 Scale Scholarship ${ts}`,
      provider: 'QA Foundation',
      amount: 15000,
      description: 'Staging QA 4.0 GPA scale application check',
      deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
      eligibility: {
        minCGPA: 3.4,
        gpaScale: 4,
        eligibleDepartments: ['CSE'],
      },
    },
  }), 201, 'Create 4.0-scale scholarship failed');
  const schScale4Id = sch4Create.json?.scholarship?._id;
  assert(Boolean(schScale4Id), formatApiFailure(sch4Create, 'Missing created 4.0-scale scholarship id'));
  assertApiStatus(await apiCall(apiBase, `/scholarships/${schScale4Id}/publish`, { method: 'PUT', token: admin.token }), 200, 'Publish 4.0-scale scholarship failed');
  const applyScale4 = assertApiStatus(await apiCall(apiBase, `/scholarships/${schScale4Id}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } }), 201, '4.0-scale scholarship apply failed');
  const snap4 = applyScale4.json?.application?.eligibilitySnapshot;
  assert(snap4?.gpaScale === 4 && snap4?.cgpa === 3.6, `Expected 4.0-scale snapshot (3.6/4), got ${JSON.stringify(snap4)}`);

  for (const closePath of [`/opportunities/${oppId}/close`, `/opportunities/${oppOpenId}/close`, `/scholarships/${schGpaId}/close`, `/scholarships/${schOpenId}/close`, `/scholarships/${schScale4Id}/close`]) {
    assertApiStatus(await apiCall(apiBase, closePath, { method: 'PUT', token: admin.token }), 200, `Close temporary QA item failed: ${closePath}`);
  }

  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/gpa-scale`, { method: 'PUT', token: admin.token, body: { gpaScale: 10, reason: 'Restore staging QA 10.0 scale' } }), 200, 'Restore 10.0 scale failed');
  assertApiStatus(await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: acadPayload }), 200, 'Restore academic profile values failed');
  assertApiStatus(await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, { method: 'PUT', token: advisor.token, body: { values: acadPayload } }), 200, 'Restore advisor academic verification failed');
  report.checks.academicAndEligibility = 'PASS';
  logStepPass('3-4/8', 'Academic verification & placement/scholarship eligibility (10.0 and 4.0 scales)');

  // 5. Assigned-advisor OD Approval
  const odCreate = await apiCall(apiBase, '/od/request', {
    method: 'POST',
    token: student.token,
    body: { eventName: `QA Tech Symposium ${ts}`, eventDate: new Date(Date.now() + 86400000).toISOString() },
  });
  assertApiStatus(odCreate, 201, 'OD submit failed');
  assert(Boolean(odCreate.json?.odRequest?._id), formatApiFailure(odCreate, 'OD submit missing odRequest._id'));
  const odId = odCreate.json.odRequest._id;

  const coordApprove = await apiCall(apiBase, `/od/review/${odId}`, {
    method: 'PUT',
    token: coordinator.token,
    body: { status: 'Approved', remarks: 'Unauthorized reviewer check' },
  });
  assertApiStatus(coordApprove, 403, 'Expected 403 for unassigned coordinator reviewing OD');

  const advisorApprove = await apiCall(apiBase, `/od/review/${odId}`, {
    method: 'PUT',
    token: advisor.token,
    body: { status: 'Approved', remarks: 'Verified by assigned staging advisor' },
  });
  assertApiStatus(advisorApprove, 200, 'Assigned advisor OD approval failed');
  const myOds = await apiCall(apiBase, '/od/my', { token: student.token });
  assertApiStatus(myOds, 200, 'Student /od/my fetch failed');
  assert(myOds.json?.ods?.some((o) => String(o._id) === String(odId) && o.status === 'Approved'), 'Student OD view did not reflect Approved status');
  report.checks.assignedAdvisorOdApproval = 'PASS';
  logStepPass('5/8', 'Assigned-advisor OD approval (unassigned coordinator 403 -> advisor 200)');

  // 6. Staff / Support Workflows
  const tktRes = await apiCall(apiBase, '/tickets', {
    method: 'POST',
    token: student.token,
    body: { subject: `QA Multi-Role Ticket ${ts}`, description: 'Verify staff triage and resolution on staging.', category: 'Academic', priority: 'medium', targetRole: 'admin' },
  });
  assertApiStatus(tktRes, 201, 'Support ticket create failed');
  assert(Boolean(tktRes.json?.ticket?._id), formatApiFailure(tktRes, 'Support ticket create missing ticket._id'));
  const tktId = tktRes.json.ticket._id;
  const ticketsAllRes = await apiCall(apiBase, '/tickets/all', { token: admin.token });
  assertApiStatus(ticketsAllRes, 200, 'Admin /tickets/all failed');
  assert(ticketsAllRes.json?.tickets?.some((t) => String(t._id) === String(tktId)), 'Created QA ticket missing from admin /tickets/all response');
  const assignRes = await apiCall(apiBase, `/tickets/${tktId}/assign`, { method: 'PATCH', token: admin.token, body: { assignedToId: admin.user._id } });
  assertApiStatus(assignRes, 200, 'Admin ticket assign failed');
  const replyRes = await apiCall(apiBase, `/tickets/${tktId}/reply`, { method: 'POST', token: admin.token, body: { message: 'Staging QA staff acknowledgment.' } });
  assertTicketReplyResponse(replyRes);
  const ticketThreadRes = await apiCall(apiBase, `/tickets/${tktId}`, { token: admin.token });
  assertApiStatus(ticketThreadRes, 200, 'Admin GET /tickets/:id after reply failed');
  assert(
    ticketThreadRes.json?.ticket?.status === 'waiting_for_response'
    && Array.isArray(ticketThreadRes.json?.messages)
    && ticketThreadRes.json.messages.length >= 2,
    'Admin ticket reply state/messages not persisted cleanly'
  );
  const resolveRes = await apiCall(apiBase, `/tickets/${tktId}/status`, { method: 'PATCH', token: admin.token, body: { status: 'resolved', resolutionNote: 'Verified cleanly in staging QA.' } });
  assertApiStatus(resolveRes, 200, 'Admin ticket resolve failed');
  assert(resolveRes.json?.ticket?.status === 'resolved', 'Ticket status was not updated to resolved');
  const closeRes = await apiCall(apiBase, `/tickets/${tktId}/status`, { method: 'PATCH', token: admin.token, body: { status: 'closed' } });
  assertApiStatus(closeRes, 200, 'Admin ticket close failed');
  assert(closeRes.json?.ticket?.status === 'closed', 'Ticket status was not updated to closed');
  const contactList = await apiCall(apiBase, '/support/contact', { token: admin.token });
  assertApiStatus(contactList, 200, 'Admin contact inbox list failed');
  assert(Array.isArray(contactList.json?.messages || contactList.json?.contactMessages), 'Admin contact inbox missing messages array');
  report.checks.staffAndSupport = 'PASS';
  logStepPass('6/8', 'Support tickets & contact inbox (create 201 -> assign 200 -> reply 201 -> resolve/close 200)');

  // 6b. Targeted Dashboard AI Recommendations API check (0a325fc normalization / array guarantee)
  const recsApiRes = await apiCall(apiBase, '/ai/recommendations', { token: student.token, timeoutMs: 75_000 });
  report.checks.dashboardRecommendationsApi = assertDashboardRecommendationsResponse(recsApiRes, recsApiRes.requestId || 'none');
  logStepPass('6b/8', `Dashboard AI recommendations API (${report.checks.dashboardRecommendationsApi.count} array items, degraded=${report.checks.dashboardRecommendationsApi.degraded})`);

  // 7. Browser UI check on Admin, Faculty & Student portals (incl. Coding/Developer Score & Dashboard AI Smart Suggestions)
  const step7UiResult = await runStep7PortalUiAcceptance({
    apiBase,
    frontendUrl,
    chromium,
    adminEmail,
    adminPass,
    advisorEmail,
    advisorPass,
    studentEmail,
    studentPass,
    qaGithubHandle,
    developerScore: report.checks.githubSync.developerScore,
  });
  report.checks.facultyAdminPortalUi = 'PASS';
  report.checks.studentGithubDeveloperUi = 'PASS';
  report.checks.studentDashboardRecommendationsUi = 'PASS';
  report.checks.uiRetriesObserved = step7UiResult.retryEvents.length;
  logStepPass('7/8', `Faculty, Admin & Student (Coding, Developer Score & Dashboard AI Recommendations) UI -> staging API with 0 prod calls and 0 errors (retries=${step7UiResult.retryEvents.length})`);

  // 8. Allowlisted student password-reset delivery & optional browser reset-link consumption (+ restore)
  const resetResult = await runPasswordResetAcceptance({
    apiBase,
    frontendUrl,
    chromium,
    studentEmail,
    expectedPassword: studentPass,
    triggerReset,
    interactiveReset,
    restorePassword: !skipRestore,
    ts,
  });
  Object.assign(report.checks, resetResult);
  if (resetResult.passwordRecoveryConsumption === 'PASS' && resetResult.passwordRestoredToExpected !== 'PASS') {
    report.note = 'Student QA password rotated via reset-link verification; update SCHOLR_QA_STUDENT_PASSWORD or complete restore flow to keep original password.';
  }

  console.log(JSON.stringify(report, null, 2));
}

const isEntryPoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntryPoint) {
  runAcceptance().catch((err) => {
    console.error('[STAGING ACCEPTANCE ERROR]', err.message);
    process.exit(1);
  });
}
