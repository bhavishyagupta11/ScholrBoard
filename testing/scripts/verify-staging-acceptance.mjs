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

async function apiCall(apiBase, pathname, { method = 'GET', token, body } = {}) {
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
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, ok: res.ok, json };
}

async function loginRole(apiBase, email, password, portalRole) {
  const res = await apiCall(apiBase, '/auth/login', {
    method: 'POST',
    body: { email, password, portalRole },
  });
  if (!res.ok || !res.json?.token) {
    throw new Error(`Sign-in failed for role ${portalRole} (HTTP ${res.status})`);
  }
  return { token: res.json.token, user: res.json.user };
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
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

export function extractResetToken(rawInput) {
  const value = String(rawInput || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    return parsed.searchParams.get('token')?.trim() || '';
  } catch {
    return value;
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

export function assertScholarshipMatchEligible(entry, context = '3.6/4.0 student vs 3.4/4.0 threshold') {
  assertMatchingItemEligible(entry, context);
}

async function promptHiddenLine(questionText) {
  if (!process.stdin.isTTY) return '';
  process.stdout.write(questionText);
  return await new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let value = '';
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
      for (const ch of String(chunk)) {
        if (settled) return;
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          settled = true;
          cleanup();
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          settled = true;
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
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

async function openStagingUiSession(chromium, frontendUrl, apiBase, runUiFlow) {
  const explicitRules = process.env.PW_HOST_RESOLVER_RULES;
  const attempts = [explicitRules ? [`--host-resolver-rules=${explicitRules}`] : []];
  let lastErr;
  for (let i = 0; i < 2; i += 1) {
    const args = attempts[i];
    if (!args) break;
    const browser = await chromium.launch({ headless: true, args });
    try {
      return await runUiFlow(browser);
    } catch (err) {
      lastErr = err;
      if (i === 0 && !explicitRules && String(err.message || '').includes('ERR_CONNECTION_RESET')) {
        const host = new URL(frontendUrl).hostname;
        const ipv4 = await resolveFrontendIpv4(host).catch(() => null);
        if (ipv4) {
          attempts.push([`--host-resolver-rules=MAP ${host} ${ipv4}`]);
          continue;
        }
      }
      throw err;
    } finally {
      await browser.close();
    }
  }
  throw lastErr;
}

export async function runAcceptance() {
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

  for (const [k, v] of Object.entries({ adminEmail, advisorEmail, coordinatorEmail, studentEmail, adminPass, advisorPass, coordinatorPass, studentPass })) {
    if (!v) throw new Error(`Missing required QA acceptance credential env: ${k}`);
  }

  const ts = Date.now();
  const report = { ts, checks: {} };

  // 1. Multi-role logins
  const admin = await loginRole(apiBase, adminEmail, adminPass, 'admin');
  const advisor = await loginRole(apiBase, advisorEmail, advisorPass, 'faculty');
  const coordinator = await loginRole(apiBase, coordinatorEmail, coordinatorPass, 'faculty');
  const student = await loginRole(apiBase, studentEmail, studentPass, 'student');
  report.checks.multiRoleLogins = 'PASS';

  // 2. Tracks & personalization
  const tracksRes = await apiCall(apiBase, '/tracks', { token: student.token });
  assert(tracksRes.status === 200 && Array.isArray(tracksRes.json?.tracks) && tracksRes.json.tracks.length >= 2, 'Expected >= 2 seeded engineering tracks');
  const sweTrack = tracksRes.json.tracks.find((t) => t.slug === 'software_engineering') || tracksRes.json.tracks[0];
  const setTrackRes = await apiCall(apiBase, '/tracks/set', { method: 'PATCH', token: student.token, body: { trackId: sweTrack._id } });
  assert(setTrackRes.status === 200, 'Student track selection failed');
  report.checks.tracks = { count: tracksRes.json.tracks.length, selected: sweTrack.slug };

  // 3. Ensure student has an active staging resume URL + unverified academic profile values
  let profileRes = await apiCall(apiBase, '/profile/me', { token: student.token });
  let resumeUrl = profileRes.json?.profile?.resumeUrl;
  if (!resumeUrl) {
    const pdfBytes = await buildSamplePdfBytes();
    const form = new FormData();
    form.append('resume', new Blob([pdfBytes], { type: 'application/pdf' }), `qa-staging-resume-${ts}.pdf`);
    const upRes = await apiCall(apiBase, '/upload/resume', { method: 'POST', token: student.token, body: form });
    assert(upRes.status === 201 && upRes.json?.fileUrl, `Resume upload failed (${upRes.status})`);
    resumeUrl = upRes.json.fileUrl;
  }

  const preProfileRes = await apiCall(apiBase, '/profile/me', { token: student.token });
  assert(preProfileRes.status === 200, `Pre-check student profile fetch failed (${preProfileRes.status})`);
  const preProfile = preProfileRes.json?.profile || {};
  if (preProfile.gpaScale && preProfile.gpaScale !== 10) {
    const resetScaleRes = await apiCall(apiBase, `/profile/${student.user._id}/gpa-scale`, {
      method: 'PUT',
      token: admin.token,
      body: { gpaScale: 10, reason: 'Reset staging QA scale to 10.0 before run' },
    });
    assert(resetScaleRes.status === 200, `Pre-run admin gpaScale=10 reset failed (${resetScaleRes.status})`);
  }
  if (preProfile.gpa === 8.8 && (preProfile.gpaScale ?? 10) === 10 && preProfile.academicVerification?.gpa?.status === 'verified') {
    const nudgeRes = await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: { gpa: 8.7 } });
    assert(nudgeRes.status === 200, `Pre-run academic verification nudge failed (${nudgeRes.status})`);
  }

  const acadPayload = { gpa: 8.8, gpaScale: 10, graduationYear: 2027, attendanceOverall: 92 };
  const updRes = await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: acadPayload });
  assert(updRes.status === 200, `Profile academic update failed (${updRes.status})`);

  // 4. Admin creates + publishes Placement Drive and Scholarships (GPA-gated + Non-GPA)
  const deadline = new Date(Date.now() + 7 * 86400000).toISOString();
  const oppRes = await apiCall(apiBase, '/opportunities', {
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
  });
  assert(oppRes.status === 201 && oppRes.json?.opportunity?._id, `Create placement failed (${oppRes.status})`);
  const oppId = oppRes.json.opportunity._id;
  const pubOpp = await apiCall(apiBase, `/opportunities/${oppId}/publish`, { method: 'PUT', token: admin.token });
  assert(pubOpp.status === 200, `Publish placement failed (${pubOpp.status})`);

  const schGpaRes = await apiCall(apiBase, '/scholarships', {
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
  });
  assert(schGpaRes.status === 201 && schGpaRes.json?.scholarship?._id, `Create GPA scholarship failed (${schGpaRes.status})`);
  const schGpaId = schGpaRes.json.scholarship._id;
  assert((await apiCall(apiBase, `/scholarships/${schGpaId}/publish`, { method: 'PUT', token: admin.token })).status === 200, 'Publish GPA scholarship failed');

  const schOpenRes = await apiCall(apiBase, '/scholarships', {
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
  });
  assert(schOpenRes.status === 201 && schOpenRes.json?.scholarship?._id, `Create non-GPA scholarship failed (${schOpenRes.status})`);
  const schOpenId = schOpenRes.json.scholarship._id;
  assert((await apiCall(apiBase, `/scholarships/${schOpenId}/publish`, { method: 'PUT', token: admin.token })).status === 200, 'Publish open scholarship failed');

  // Unverified student must be blocked from GPA/academic-gated placement & scholarship, yet allowed on non-GPA scholarship
  const unverifiedApplyOpp = await apiCall(apiBase, `/applications/opportunity/${oppId}/apply`, { method: 'POST', token: student.token, body: { resumeUrl } });
  assert(unverifiedApplyOpp.status === 400 && unverifiedApplyOpp.json?.code === 'VERIFICATION_REQUIRED', `Expected VERIFICATION_REQUIRED on unverified placement apply, got ${unverifiedApplyOpp.status} ${JSON.stringify(unverifiedApplyOpp.json)}`);

  const unverifiedApplySch = await apiCall(apiBase, `/scholarships/${schGpaId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } });
  assert(unverifiedApplySch.status === 400 && unverifiedApplySch.json?.code === 'VERIFICATION_REQUIRED', `Expected VERIFICATION_REQUIRED on unverified GPA scholarship apply, got ${unverifiedApplySch.status}`);

  const unverifiedOpenSch = await apiCall(apiBase, `/scholarships/${schOpenId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } });
  assert(unverifiedOpenSch.status === 201, `Non-GPA scholarship should allow unverified student, got ${unverifiedOpenSch.status}`);

  // Coordinator must receive 403 trying to verify academics
  const coordVerify = await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, {
    method: 'PUT',
    token: coordinator.token,
    body: { values: acadPayload },
  });
  assert(coordVerify.status === 403, `Coordinator verification must return 403, got ${coordVerify.status}`);

  // Assigned advisor lists advisee and verifies academics
  const advisees = await apiCall(apiBase, '/users/advisor/students', { token: advisor.token });
  assert(advisees.status === 200 && advisees.json?.students?.some((s) => String(s._id) === String(student.user._id)), 'Assigned QA student missing from advisor roster');

  const advisorVerify = await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, {
    method: 'PUT',
    token: advisor.token,
    body: { values: acadPayload },
  });
  assert(advisorVerify.status === 200, `Assigned advisor academic verification failed (${advisorVerify.status})`);

  // Verified student now succeeds on placement and GPA scholarship
  const matchOpp10 = await apiCall(apiBase, '/opportunities/matching', { token: student.token });
  const matchedOpp10 = matchOpp10.json?.opportunities?.find((o) => String(o._id) === String(oppId));
  assertMatchingItemEligible(matchedOpp10, '8.8/10.0 verified student vs 7.5/10.0 placement threshold');
  const verifiedApplyOpp = await apiCall(apiBase, `/applications/opportunity/${oppId}/apply`, { method: 'POST', token: student.token, body: { resumeUrl } });
  assert(verifiedApplyOpp.status === 201, `Verified placement apply failed (${verifiedApplyOpp.status})`);
  const verifiedApplySch = await apiCall(apiBase, `/scholarships/${schGpaId}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } });
  assert(verifiedApplySch.status === 201, `Verified GPA scholarship apply failed (${verifiedApplySch.status})`);

  // Admin GPA scale switch (10 -> 4) & threshold equivalence check, plus dedicated 4.0-scale scholarship application
  assert((await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: { gpa: 3.6 } })).status === 200, 'Lower GPA pre-scale check failed');
  const scale4 = await apiCall(apiBase, `/profile/${student.user._id}/gpa-scale`, { method: 'PUT', token: admin.token, body: { gpaScale: 4, reason: 'Staging QA 4.0 scale check' } });
  assert(scale4.status === 200, `Admin gpaScale=4 update failed (${scale4.status})`);
  const unverifiedMatch4 = await apiCall(apiBase, '/scholarships/matching', { token: student.token });
  const unverifiedEntry4 = unverifiedMatch4.json?.scholarships?.find((s) => String(s._id) === String(schGpaId));
  assert(unverifiedEntry4?.isEligible === false && unverifiedEntry4?.eligibilityCode === 'VERIFICATION_REQUIRED', 'Expected 4.0 scale switch to require advisor re-verification');

  const verifyScale4 = await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, { method: 'PUT', token: advisor.token, body: { values: { gpa: 3.6, gpaScale: 4 } } });
  assert(verifyScale4.status === 200, `Re-verify 4.0 scale failed (${verifyScale4.status})`);
  const match4 = await apiCall(apiBase, '/scholarships/matching', { token: student.token });
  const matchedEntry = match4.json?.scholarships?.find((s) => String(s._id) === String(schGpaId));
  assertScholarshipMatchEligible(matchedEntry);

  const sch4Create = await apiCall(apiBase, '/scholarships', {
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
  });
  assert(sch4Create.status === 201, `Create 4.0-scale scholarship failed (${sch4Create.status})`);
  const schScale4Id = sch4Create.json?.scholarship?._id;
  assert(Boolean(schScale4Id), 'Missing created 4.0-scale scholarship id');
  assert((await apiCall(apiBase, `/scholarships/${schScale4Id}/publish`, { method: 'PUT', token: admin.token })).status === 200, 'Publish 4.0-scale scholarship failed');
  const applyScale4 = await apiCall(apiBase, `/scholarships/${schScale4Id}/apply`, { method: 'POST', token: student.token, body: { annualIncome: 100000 } });
  assert(applyScale4.status === 201, `4.0-scale scholarship apply failed (${applyScale4.status})`);
  const snap4 = applyScale4.json?.application?.eligibilitySnapshot;
  assert(snap4?.gpaScale === 4 && snap4?.cgpa === 3.6, `Expected 4.0-scale snapshot (3.6/4), got ${JSON.stringify(snap4)}`);

  for (const closePath of [`/opportunities/${oppId}/close`, `/scholarships/${schGpaId}/close`, `/scholarships/${schScale4Id}/close`]) {
    assert((await apiCall(apiBase, closePath, { method: 'PUT', token: admin.token })).status === 200, `Close temporary QA item failed: ${closePath}`);
  }

  assert((await apiCall(apiBase, `/profile/${student.user._id}/gpa-scale`, { method: 'PUT', token: admin.token, body: { gpaScale: 10, reason: 'Restore staging QA 10.0 scale' } })).status === 200);
  assert((await apiCall(apiBase, '/profile/me', { method: 'PUT', token: student.token, body: acadPayload })).status === 200);
  assert((await apiCall(apiBase, `/profile/${student.user._id}/academic-verification`, { method: 'PUT', token: advisor.token, body: { values: acadPayload } })).status === 200);
  report.checks.academicAndEligibility = 'PASS';

  // 5. Assigned-advisor OD Approval
  const odCreate = await apiCall(apiBase, '/od/request', {
    method: 'POST',
    token: student.token,
    body: { eventName: `QA Tech Symposium ${ts}`, eventDate: new Date(Date.now() + 86400000).toISOString() },
  });
  assert(odCreate.status === 201 && odCreate.json?.odRequest?._id, `OD submit failed (${odCreate.status})`);
  const odId = odCreate.json.odRequest._id;

  const coordApprove = await apiCall(apiBase, `/od/review/${odId}`, {
    method: 'PUT',
    token: coordinator.token,
    body: { status: 'Approved', remarks: 'Unauthorized reviewer check' },
  });
  assert(coordApprove.status === 403, `Expected 403 for unassigned reviewer on OD, got ${coordApprove.status}`);

  const advisorApprove = await apiCall(apiBase, `/od/review/${odId}`, {
    method: 'PUT',
    token: advisor.token,
    body: { status: 'Approved', remarks: 'Verified by assigned staging advisor' },
  });
  assert(advisorApprove.status === 200, `Assigned advisor OD approval failed (${advisorApprove.status})`);
  const myOds = await apiCall(apiBase, '/od/my', { token: student.token });
  assert(myOds.json?.ods?.some((o) => String(o._id) === String(odId) && o.status === 'Approved'), 'Student OD view did not reflect Approved status');
  report.checks.assignedAdvisorOdApproval = 'PASS';

  // 6. Staff / Support Workflows
  const tktRes = await apiCall(apiBase, '/tickets', {
    method: 'POST',
    token: student.token,
    body: { subject: `QA Multi-Role Ticket ${ts}`, description: 'Verify staff triage and resolution on staging.', category: 'Academic', priority: 'medium', targetRole: 'admin' },
  });
  assert(tktRes.status === 201 && tktRes.json?.ticket?._id, `Support ticket create failed (${tktRes.status})`);
  const tktId = tktRes.json.ticket._id;
  assert((await apiCall(apiBase, '/tickets/all', { token: admin.token })).status === 200, 'Admin /tickets/all failed');
  assert((await apiCall(apiBase, `/tickets/${tktId}/assign`, { method: 'PATCH', token: admin.token, body: { assignedToId: admin.user._id } })).status === 200, 'Admin ticket assign failed');
  assert((await apiCall(apiBase, `/tickets/${tktId}/reply`, { method: 'POST', token: admin.token, body: { message: 'Staging QA staff acknowledgment.' } })).status === 200, 'Admin ticket reply failed');
  assert((await apiCall(apiBase, `/tickets/${tktId}/status`, { method: 'PATCH', token: admin.token, body: { status: 'resolved', resolutionNote: 'Verified cleanly in staging QA.' } })).status === 200, 'Admin ticket resolve failed');
  const contactList = await apiCall(apiBase, '/support/contact', { token: admin.token });
  assert(contactList.status === 200 && Array.isArray(contactList.json?.messages || contactList.json?.contactMessages), 'Admin contact inbox list failed');
  report.checks.staffAndSupport = 'PASS';

  // 7. Browser UI check on Admin & Faculty portals
  const pwUrl = pathToFileURL(path.resolve(process.cwd(), 'testing/node_modules/playwright/index.mjs')).href;
  const { chromium } = await import(pwUrl);
  const { sawStagingApi, sawProdApi, uiErrors } = await openStagingUiSession(chromium, frontendUrl, apiBase, async (browser) => {
    const errors = [];
    let sawStg = false;
    let sawPrd = false;
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      if (req.url().startsWith(apiBase)) sawStg = true;
      if (req.url().includes('scholrboard.onrender.com')) sawPrd = true;
    });

    await page.goto(`${frontendUrl}/login/faculty`, { waitUntil: 'networkidle' });
    await page.locator('#faculty-login-email').fill(advisorEmail);
    await page.locator('#faculty-login-password').fill(advisorPass);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname.startsWith('/faculty'), { timeout: 25_000 });
    await page.goto(`${frontendUrl}/faculty/od-approvals`, { waitUntil: 'networkidle' });

    await page.evaluate(() => localStorage.clear());
    await page.goto(`${frontendUrl}/login/admin`, { waitUntil: 'networkidle' });
    await page.locator('#admin-login-email').fill(adminEmail);
    await page.locator('#admin-login-password').fill(adminPass);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname.startsWith('/admin'), { timeout: 25_000 });
    await page.goto(`${frontendUrl}/admin/support`, { waitUntil: 'networkidle' });
    return { sawStagingApi: sawStg, sawProdApi: sawPrd, uiErrors: errors };
  });
  assert(sawStagingApi && !sawProdApi && uiErrors.length === 0, `UI portal check failed (staging=${sawStagingApi}, prod=${sawProdApi}, errors=${uiErrors.length})`);
  report.checks.facultyAdminPortalUi = 'PASS';

  // 8. Allowlisted student password-reset delivery & optional browser reset-link consumption
  const triggerReset = process.argv.includes('--trigger-reset') || process.argv.includes('--interactive-reset');
  if (triggerReset) {
    const fpRes = await apiCall(apiBase, '/auth/forgot-password', {
      method: 'POST',
      body: { email: studentEmail, portalRole: 'student' },
    });
    assert(fpRes.status === 200, `Allowlisted student forgot-password returned ${fpRes.status}`);
    report.checks.allowlistedForgotPasswordTrigger = 'PASS';
  }

  let resetInput = (process.env.QA_RESET_LINK_OR_TOKEN || '').trim();
  if (!resetInput && process.argv.includes('--interactive-reset')) {
    resetInput = await promptHiddenLine('\nStaging password-reset email sent. Paste the reset URL or token from your inbox (hidden, Enter to skip): ');
  }
  const resetToken = extractResetToken(resetInput);
  if (resetToken) {
    const rotatedPassword = `QaReset#${ts}x!`;
    await openStagingUiSession(chromium, frontendUrl, apiBase, async (browser) => {
      const page = await browser.newPage();
      await page.goto(`${frontendUrl}/reset-password?token=${encodeURIComponent(resetToken)}`, { waitUntil: 'networkidle' });
      await page.locator('#new-password').fill(rotatedPassword);
      await page.locator('#confirm-new-password').fill(rotatedPassword);
      const resetRespPromise = page.waitForResponse((r) => r.url().endsWith('/api/auth/reset-password') && r.request().method() === 'POST', { timeout: 30_000 });
      await page.getByRole('button', { name: 'Reset Password' }).click();
      const resetResp = await resetRespPromise;
      assert(resetResp.status() === 200, `Browser /reset-password API returned ${resetResp.status()}`);
      await page.getByText('Password reset successful').waitFor({ state: 'visible', timeout: 15_000 });
    });

    const oldLogin = await apiCall(apiBase, '/auth/login', { method: 'POST', body: { email: studentEmail, password: studentPass, portalRole: 'student' } });
    assert(oldLogin.status === 401, `Expected old password rejected with 401 after reset, got ${oldLogin.status}`);

    const newLogin = await loginRole(apiBase, studentEmail, rotatedPassword, 'student');
    assert(Boolean(newLogin.token), 'Expected new rotated password login to succeed');

    const reuseRes = await apiCall(apiBase, '/auth/reset-password', { method: 'POST', body: { token: resetToken, password: `Another#${ts}!` } });
    assert(reuseRes.status === 400, `Expected consumed reset token reuse rejected with 400, got ${reuseRes.status}`);

    report.checks.passwordRecoveryConsumption = 'PASS';
    report.note = 'Student QA password rotated via reset-link verification; update SCHOLR_QA_STUDENT_PASSWORD or re-seed if preserving original password.';
  } else if (triggerReset) {
    report.checks.passwordRecoveryConsumption = 'PENDING_INBOX_TOKEN';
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
