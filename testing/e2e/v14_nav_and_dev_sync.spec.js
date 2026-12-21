import { test, expect } from '@playwright/test';
import { loginViaUI, loadTestUsers } from '../helpers/auth.js';
import {
  createHiddenInputParser,
  consumeHiddenInputChunk,
  extractResetToken,
  verifyDashboardRecommendationsUi,
  navigateWithRetry,
  waitForPortalLoginReady,
  assertRoleRouteBlocked,
  runAiCoachDeloitteUiFlow,
  runResumeVersioningUiFlow,
  cleanupUploadedResumeIds,
} from '../scripts/verify-staging-acceptance.mjs';

const API_BASE = process.env.E2E_API_URL || 'http://localhost:5000/api';

test.describe('V14 Navigation Responsiveness, Fault Isolation & Developer Sync Regressions', () => {
  test('AI Coach -> Certificates updates URL, sidebar, and main view immediately even with pending AI chat and 5s chunk delay', async ({ page }) => {
    await loginViaUI(page, 'student');

    // Hold AI chat response 5000ms
    await page.route('**/api/ai/chat', async (route) => {
      await new Promise((r) => setTimeout(r, 5000));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, response: 'Late AI response', conversationId: 'conv1' }),
      });
    });

    await page.goto('/student/ai-chat');
    await expect(page.locator('h1', { hasText: 'AI Coach' })).toBeVisible();
    await page.getByPlaceholder('Ask your AI coach anything...').fill('What skills should I prioritize?');
    await page.locator('form button[type="submit"]').click();
    await expect(page.getByText('Analyzing profile and generating response...')).toBeVisible();

    // Click Certificates while AI Coach call is in flight -> AI Coach must unmount immediately
    const t0 = Date.now();
    await page.locator('aside a[href="/student/certificates"]').click();
    await expect(page).toHaveURL(/\/student\/certificates/);
    await expect(page.locator('aside a[href="/student/certificates"]')).toHaveClass(/nav-item-active/);
    await expect(page.locator('h1', { hasText: 'Certificates' })).toBeVisible({ timeout: 5000 });
    expect(Date.now() - t0).toBeLessThan(1500);
    await expect(page.getByPlaceholder('Ask your AI coach anything...')).toHaveCount(0);
  });

  test('Delayed route chunk shows in-shell skeleton immediately and rapid subsequent navigation wins without late overwrite', async ({ page }) => {
    await loginViaUI(page, 'student');

    // Navigate from dashboard so student shell is loaded cleanly; intercept Certificates module with 3.5s delay
    await page.goto('/student/ai-chat');
    await expect(page.locator('h1', { hasText: 'AI Coach' })).toBeVisible();

    await page.route('**/CertificatesPage*', async (route) => {
      await new Promise((r) => setTimeout(r, 3500));
      await route.continue();
    });

    await page.route('**/api/opportunities/matching', async (route) => {
      await new Promise((r) => setTimeout(r, 2500));
      await route.continue();
    });

    // Click Certificates -> URL & sidebar must flip & AI Coach must disappear immediately (never left frozen on screen)
    await page.locator('aside a[href="/student/certificates"]').click();
    await expect(page).toHaveURL(/\/student\/certificates/);
    await expect(page.locator('aside a[href="/student/certificates"]')).toHaveClass(/nav-item-active/);
    await expect(page.getByPlaceholder('Ask your AI coach anything...')).toHaveCount(0);

    // Click Placements shortly after -> Placements must win and never get overwritten when delayed Certificates finishes
    await page.locator('aside a[href="/student/placements"]').click();
    await expect(page).toHaveURL(/\/student\/placements/);
    await expect(page.locator('h1', { hasText: 'Placements' })).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(3800);
    await expect(page).toHaveURL(/\/student\/placements/);
    await expect(page.locator('h1', { hasText: 'Placements' })).toBeVisible();
  });

  test('Chunk load failure stays isolated inside the route outlet and recovers cleanly when navigating away', async ({ page }) => {
    await loginViaUI(page, 'student');
    await page.goto('/student/ai-chat');
    await expect(page.locator('h1', { hasText: 'AI Coach' })).toBeVisible();

    await page.route('**/DeveloperDashboard*', (route) => route.abort('failed'));
    await page.locator('aside a[href="/student/developer"]').click();

    await expect(page.getByTestId('route-error-fallback')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('aside')).toBeVisible();

    await page.unroute('**/DeveloperDashboard*');
    await page.locator('aside a[href="/student/certificates"]').click();
    await expect(page).toHaveURL(/\/student\/certificates/);
    await expect(page.locator('h1', { hasText: 'Certificates' })).toBeVisible({ timeout: 5000 });
  });

  test('Public Landing, modal portal switching, Escape close, mobile drawer, and multi-role sidebars transition cleanly', async ({ page }) => {
    // Public landing & modal role switcher
    await page.goto('/');
    await page.locator('a[href="/login/student"]').first().click();
    await expect(page.locator('.auth-overlay-dialog')).toBeVisible();
    await page.locator('.auth-overlay-dialog a[href="/login/faculty"]').click();
    await expect(page).toHaveURL(/\/login\/faculty/);
    await expect(page.locator('.auth-overlay-title')).toContainText(/Faculty/i);
    await page.locator('.auth-overlay-dialog a[href="/login/admin"]').click();
    await expect(page).toHaveURL(/\/login\/admin/);
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL('/');

    // Mobile Student drawer navigation
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUI(page, 'student');
    await page.goto('/student/ai-chat');
    await page.locator('header button').first().click();
    const mobCerts = page.locator('aside a[href="/student/certificates"]');
    await expect(mobCerts).toBeVisible();
    await mobCerts.click();
    await expect(page).toHaveURL(/\/student\/certificates/);
    await expect(page.locator('h1', { hasText: 'Certificates' })).toBeVisible();

    // Faculty & Admin desktop transitions (clean session per role so active student session doesn't redirect /login/*)
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Logout' }).click().catch(async () => {
      await page.evaluate(() => localStorage.clear());
    });
    await loginViaUI(page, 'faculty');
    await page.locator('aside a[href="/faculty/od-approvals"]').click();
    await expect(page.locator('h1', { hasText: 'On-Duty' })).toBeVisible();

    await page.getByRole('button', { name: 'Logout' }).click().catch(async () => {
      await page.evaluate(() => localStorage.clear());
    });
    await loginViaUI(page, 'admin');
    await page.locator('aside a[href="/admin/advisors"]').click();
    await expect(page.locator('h1', { hasText: 'Advisor Mappings' })).toBeVisible();
  });

  test('Developer Dashboard and Coding Page display partial GitHub weights consistently without exposing GITHUB_TOKEN', async ({ page }) => {
    const { users } = loadTestUsers();
    const studentToken = users.student.token;

    await page.route(`${API_BASE}/profile/me`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.profile = {
        ...(json.profile || {}),
        lastSyncStatus: 'success',
        lastSyncError: 'GITHUB_TOKEN is not configured on the server',
        githubScore: 44,
        dsaScore: 89,
        cpScore: 1,
        developerScore: 81,
        scoreBreakdown: {
          dsaScore: 89,
          dsaWeight: 0.3,
          cpScore: 1,
          cpWeight: 0.15,
          repoQualityScore: 18,
          repoQualityWeight: 0.2,
          breadthScore: 96,
          breadthWeight: 0.1,
          engActivityScore: null,
          engActivityWeight: 0,
          githubWeight: 0.3,
          totalEffectiveWeight: 0.75,
        },
        developerScoreMeta: { score: 81, coverage: 75, confidence: 'High', freshness: 'Fresh' },
        codingStats: {
          ...(json.profile?.codingStats || {}),
          profiles: { github: 'octocat', leetcode: 'leetcode_qa', codeforces: '' },
          githubRepos: 12,
          githubContributions: 0,
          lastSyncedAt: null,
          githubLastSyncedAt: new Date().toISOString(),
          rawMetrics: {
            github: { publicRepos: 12, stars: 8, forks: 2, activeDaysLast365: null, prsError: 'unavailable', calendarAvailable: false, prSearchAvailable: false },
          },
        },
        githubContributionCalendar: { weeks: [], syncStatus: 'UNAVAILABLE' },
        platformSyncStates: {
          github: { connectionStatus: 'LINKED', syncStatus: 'PARTIAL', lastSyncAttempt: new Date().toISOString(), lastSuccessfulSync: null, error: 'GITHUB_TOKEN is not configured on the server' },
          leetcode: { connectionStatus: 'LINKED', syncStatus: 'SYNCED', lastSuccessfulSync: new Date().toISOString() },
        },
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
    });

    expect(studentToken).toBeTruthy();
    await loginViaUI(page, 'student');
    await page.goto('/student/developer');
    await expect(page.locator('h1', { hasText: 'Developer Dashboard' })).toBeVisible();

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toMatch(/GITHUB_TOKEN/i);
    await expect(page.getByText('Partial Synchronization Notice')).toBeVisible();
    await expect(page.getByText(/GitHub:\s*40%/)).toBeVisible();
    await expect(page.getByText(/Public sync attempt:/)).toBeVisible();

    await page.getByRole('button', { name: /Why is my score 81/i }).click();
    await expect(page.getByText(/Unavailable \(contribution calendar could not be verified\)/)).toBeVisible();
    await expect(page.getByText(/Unavailable \(PR analytics could not be verified\)/)).toBeVisible();

    await page.goto('/student/coding');
    await expect(page.locator('h1', { hasText: 'Coding Profiles' })).toBeVisible();
    await expect(page.getByText('Partial').first()).toBeVisible();
  });

  test('ResetPasswordPage rejects malformed tokens with HTTP 400 and clean bracketed-paste parsing recovers gracefully', async ({ page }) => {
    await page.goto('/reset-password?token=malformed_bad_token_123');
    await page.locator('#new-password').fill('ResetCheck#2026!');
    await page.locator('#confirm-new-password').fill('ResetCheck#2026!');
    const resetRespPromise = page.waitForResponse((r) => r.url().endsWith('/api/auth/reset-password') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Reset Password' }).click();
    const resetResp = await resetRespPromise;
    expect(resetResp.status()).toBe(400);
    await expect(page.getByText('This password reset link is invalid or has expired.')).toBeVisible();

    const syntheticHex = 'c0ffee12'.repeat(8);
    const parser = createHiddenInputParser();
    consumeHiddenInputChunk(parser, `\u001b[200~https://scholr-board-staging.vercel.app/reset-password?token=${syntheticHex}\u001b[201~\r`);
    const cleaned = extractResetToken(parser.value);
    expect(cleaned).toBe(syntheticHex);
  });

  test('Student Dashboard AI Smart Suggestions normalizes legacy non-array payloads and renders array responses cleanly', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Verify array payload renders normalized AI Smart Suggestions cleanly (matching 0a325fc backend shape)
    await page.route(`${API_BASE}/ai/recommendations`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          degraded: false,
          recommendations: [
            { text: 'Sync at least one coding profile so your technical growth can be tracked.', priority: 'medium', category: 'coding' },
          ],
        }),
      });
    });

    await loginViaUI(page, 'student');
    const recsCard = page.locator('.card').filter({ hasText: 'AI Smart Suggestions' }).first();
    await expect(recsCard).toBeVisible();
    await expect(recsCard.getByText('Sync at least one coding profile so your technical growth can be tracked.')).toBeVisible();
    await expect(recsCard.getByText('MEDIUM PRIORITY')).toBeVisible();

    // Verify client normalizeRecommendations prevents UI crash even if a nested object response arrives
    await page.unroute(`${API_BASE}/ai/recommendations`);
    await page.route(`${API_BASE}/ai/recommendations`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          recommendations: {
            recommendations: [
              { text: 'Ship an end-to-end portfolio deployment.', priority: 'high', category: 'career' },
            ],
          },
        }),
      });
    });
    await page.goto('/student/certificates');
    await page.goto('/student');
    await expect(recsCard.getByText('Ship an end-to-end portfolio deployment.')).toBeVisible();
    await expect(recsCard.getByText('HIGH PRIORITY')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('Dashboard issues single recommendations wave after profile hydration, handles slow and failed responses, and works with verifyDashboardRecommendationsUi in real Chromium', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let recsFinishedCount = 0;
    let recsActiveCount = 0;
    let mode = 'slow-ok';
    page.on('requestfinished', (req) => {
      if (req.url().endsWith('/api/ai/recommendations') && req.method() === 'GET') {
        recsFinishedCount += 1;
      }
    });
    await page.route(`${API_BASE}/ai/recommendations`, async (route) => {
      recsActiveCount += 1;
      if (mode === 'slow-ok') {
        await new Promise((r) => setTimeout(r, 1200));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            degraded: false,
            recommendations: [
              { text: 'Complete one verified hackathon reflection.', priority: 'high', category: 'activities' },
            ],
          }),
        }).catch(() => {});
        return;
      }
      if (mode === 'api-500') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: 'Recommendations service unavailable' }),
        }).catch(() => {});
        return;
      }
      await route.continue();
    });

    await loginViaUI(page, 'student');
    const initialCard = page.locator('.card').filter({ hasText: 'AI Smart Suggestions' }).first();
    await expect(initialCard.getByText('HIGH PRIORITY')).toBeVisible({ timeout: 15_000 });
    expect(recsFinishedCount).toBe(1);

    await page.goto('/student/ai-chat');
    await expect(page.locator('h1', { hasText: 'AI Coach' })).toBeVisible();

    recsFinishedCount = 0;
    recsActiveCount = 0;
    const summary = await verifyDashboardRecommendationsUi(
      page,
      () => page.locator('aside a[href="/student/dashboard"], nav a[href="/student/dashboard"]').first().click(),
      { timeoutMs: 15_000, uiTimeoutMs: 10_000, phaseLabel: 'e2e_slow_recs' }
    );
    expect(summary.source).toBe('api');
    expect(summary.count).toBe(1);
    expect(recsFinishedCount).toBe(1);
    expect(recsActiveCount).toBeLessThanOrEqual(2);
    await expect(page.locator('.card').filter({ hasText: 'AI Smart Suggestions' }).first().getByText('Complete one verified hackathon reflection.')).toBeVisible();

    // Cached-mode verifier check against already-settled DOM when no new API call happens
    const cachedSummary = await verifyDashboardRecommendationsUi(
      page,
      async () => {},
      { allowCached: true, timeoutMs: 2000, phaseLabel: 'e2e_cached_already_rendered' }
    );
    expect(cachedSummary.source).toBe('cache');
    expect(pageErrors).toEqual([]);
  });

  test('Dashboard HTTP 500 renders recoverable Retry UI and verifyDashboardRecommendationsUi rejects API failure and tab closure cleanly', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.route(`${API_BASE}/ai/recommendations`, async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, message: 'Recommendations service unavailable' }),
      }).catch(() => {});
    });

    await loginViaUI(page, 'student');
    const recsCard = page.locator('.card').filter({ hasText: 'AI Smart Suggestions' }).first();
    await expect(recsCard.getByText(/Recommendations service unavailable/i)).toBeVisible();
    await expect(recsCard.getByRole('button', { name: 'Retry' }).first()).toBeVisible();

    await page.locator('aside a[href="/student/certificates"]').click();
    await expect(page.locator('h1', { hasText: 'Certificates' })).toBeVisible();
    await expect(
      verifyDashboardRecommendationsUi(
        page,
        () => page.locator('aside a[href="/student/dashboard"]').click(),
        { timeoutMs: 10_000, phaseLabel: 'e2e_api_500' }
      )
    ).rejects.toThrow(/HTTP 500/);

    await page.locator('aside a[href="/student/placements"]').click();
    await expect(page.locator('h1', { hasText: 'Career & Placements Portal' })).toBeVisible();

    // Mid-wait browser/page closure in a separate tab fails explicitly without unhandledRejection
    const extraPage = await page.context().newPage();
    setTimeout(() => { extraPage.close().catch(() => {}); }, 80);
    await expect(
      verifyDashboardRecommendationsUi(
        extraPage,
        async () => {},
        { timeoutMs: 5000, phaseLabel: 'e2e_tab_closed' }
      )
    ).rejects.toThrow(/Target page was closed/);

    expect(pageErrors).toEqual([]);
  });

  test('navigateWithRetry recovers from simulated ERR_NETWORK_IO_SUSPENDED on login route and preserves JWT auth across full page reload', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let attempts = 0;
    const retryEvents = [];
    const wrappedPage = {
      isClosed: () => page.isClosed(),
      goto: async (url, opts) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error(`page.goto: net::ERR_NETWORK_IO_SUSPENDED at ${url}`);
        }
        return page.goto(url, opts);
      },
    };

    const navResp = await navigateWithRetry(wrappedPage, '/login/faculty', {
      maxAttempts: 3,
      baseDelayMs: 50,
      phaseLabel: 'e2e_faculty_suspended_recovery',
      onRetry: (evt) => retryEvents.push(evt),
    });
    expect(navResp.status()).toBe(200);
    expect(attempts).toBe(2);
    expect(retryEvents).toHaveLength(1);
    expect(retryEvents[0].code).toBe('ERR_NETWORK_IO_SUSPENDED');
    await expect(page.locator('#faculty-login-email')).toBeVisible();

    await loginViaUI(page, 'student');
    const storedToken = await page.evaluate(() => localStorage.getItem('scholrmind_token'));
    expect(Boolean(storedToken)).toBe(true);

    await navigateWithRetry(page, '/student/developer', { phaseLabel: 'e2e_student_developer_reload' });
    await expect(page.locator('h1', { hasText: 'Developer Dashboard' })).toBeVisible();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/student\/developer/);
    await expect(page.locator('h1', { hasText: 'Developer Dashboard' })).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('Coordinator login avoids advisor-only dashboard API calls, routes Pending OD Requests to /faculty/od-approvals, and enforces RBAC boundaries', async ({ page }) => {
    const { users, password } = loadTestUsers();
    const coordReqRes = await page.request.post(`${API_BASE}/auth/login`, {
      data: { email: users.coordinator.email, password, portalRole: 'faculty' },
    });
    expect(coordReqRes.ok()).toBe(true);
    const { token: coordToken } = await coordReqRes.json();

    // Seed a pending OD request from student (unassigned to coordinator)
    const odCreate = await page.request.post(`${API_BASE}/od/request`, {
      headers: { Authorization: `Bearer ${users.student.token}` },
      data: { eventName: `Coord RBAC OD ${Date.now()}`, eventDate: '2026-11-20' },
    });
    expect(odCreate.status()).toBe(201);
    const { odRequest } = await odCreate.json();

    const advisorOnlyCalls = [];
    page.on('request', (req) => {
      if (req.url().includes('/activities/pending/all') || req.url().includes('/tickets/assigned')) {
        advisorOnlyCalls.push(req.url());
      }
    });

    await loginViaUI(page, 'coordinator');
    await expect(page.locator('h1', { hasText: 'Department Coordinator Portal' })).toBeVisible();
    await page.waitForTimeout(300);
    expect(advisorOnlyCalls).toEqual([]);

    await page.getByText('Pending OD Requests').first().click();
    await expect(page).toHaveURL(/\/faculty\/od-approvals/);
    await expect(page.locator('h1', { hasText: 'On-Duty (OD) Approvals' })).toBeVisible();
    await expect(page.getByText('Department oversight (assigned advisees editable)')).toBeVisible();
    await expect(page.getByText('Advisor review only').first()).toBeVisible();

    // Server-side RBAC still rejects non-advisor Coordinator review with HTTP 403
    const forbiddenReview = await page.request.put(`${API_BASE}/od/review/${odRequest._id}`, {
      headers: { Authorization: `Bearer ${coordToken}` },
      data: { status: 'Approved', remarks: 'Coordinator cannot approve unassigned student' },
    });
    expect(forbiddenReview.status()).toBe(403);

    // Admin portal stays blocked across direct nav, admin subroutes, reload, and back/forward history
    await assertRoleRouteBlocked(page, '/admin', {
      phaseLabel: 'e2e_coord_admin_block',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Department Coordinator Portal',
      navMethod: 'goto',
      apiBase: API_BASE,
    });
    await assertRoleRouteBlocked(page, '/admin/advisors', {
      phaseLabel: 'e2e_coord_admin_advisors_block',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Department Coordinator Portal',
      navMethod: 'goto',
      apiBase: API_BASE,
    });
    await assertRoleRouteBlocked(page, '/admin/advisors', {
      phaseLabel: 'e2e_coord_reload_block',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Department Coordinator Portal',
      navMethod: 'reload',
      apiBase: API_BASE,
    });
    await assertRoleRouteBlocked(page, '/faculty/od-approvals', {
      phaseLabel: 'e2e_coord_back_block',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: /Department Coordinator Portal|On-Duty \(OD\) Approvals/,
      navMethod: 'back',
      apiBase: API_BASE,
    });
    await assertRoleRouteBlocked(page, '/faculty', {
      phaseLabel: 'e2e_coord_forward_block',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: /Department Coordinator Portal|On-Duty \(OD\) Approvals/,
      navMethod: 'forward',
      apiBase: API_BASE,
    });
  });

  test('All-role isolation prevents stale admin flash during auth loading and covers direct navigation, refresh, session restore, back/forward, and role switching', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // 1. Coordinator with tampered admin cache + delayed /auth/me must NEVER render Admin UI even briefly
    await loginViaUI(page, 'coordinator');
    await expect(page.locator('h1', { hasText: 'Department Coordinator Portal' })).toBeVisible();

    await page.evaluate(() => {
      localStorage.setItem('scholrboardUser', JSON.stringify({ _id: 'stale-admin', role: 'admin', name: 'Stale' }));
      localStorage.setItem('role', 'admin');
    });

    const forbiddenAdminRequests = [];
    const forbiddenAdminChunks = [];
    let duringAuthBodyText = '';
    let authMeReleased = false;
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('/api/analytics/system') || u.includes('/api/tickets/all') || u.includes('/api/users/advisor/health')) {
        forbiddenAdminRequests.push(u);
      }
      if (u.includes('AdminLayout') || u.includes('AdminDashboard')) {
        forbiddenAdminChunks.push(u);
      }
    });

    await page.route('**/api/auth/me', async (route) => {
      duringAuthBodyText = await page.locator('body').innerText().catch(() => '');
      await new Promise((r) => setTimeout(r, 900));
      authMeReleased = true;
      await route.continue();
    });

    await page.goto('/admin', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(250);
    const immediateSnap = await page.locator('body').innerText().catch(() => '');
    expect(duringAuthBodyText).not.toContain('Admin Dashboard');
    expect(immediateSnap).not.toContain('Admin Dashboard');
    expect(immediateSnap).not.toContain('Admin Portal');

    await page.waitForURL((u) => u.pathname.startsWith('/faculty'), { timeout: 15_000 });
    expect(authMeReleased).toBe(true);
    await expect(page.locator('h1', { hasText: 'Department Coordinator Portal' })).toBeVisible();
    expect(forbiddenAdminRequests).toEqual([]);
    expect(forbiddenAdminChunks).toEqual([]);
    await page.unroute('**/api/auth/me');

    // 2. Session restoration with token only (scholrboardUser cleared) on /admin settles to /faculty
    await page.evaluate(() => {
      localStorage.removeItem('scholrboardUser');
      localStorage.removeItem('role');
      localStorage.removeItem('isAuthenticated');
    });
    await assertRoleRouteBlocked(page, '/admin', {
      phaseLabel: 'e2e_coord_token_only_restore',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Department Coordinator Portal',
      navMethod: 'goto',
      apiBase: API_BASE,
    });

    // 3. Regular advisor (faculty) isolation + refresh
    await page.evaluate(() => localStorage.clear());
    await loginViaUI(page, 'faculty');
    await expect(page.locator('h1', { hasText: 'Faculty Dashboard' })).toBeVisible();
    await assertRoleRouteBlocked(page, '/admin', {
      phaseLabel: 'e2e_advisor_admin_block',
      expectedRole: 'faculty',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Faculty Dashboard',
      navMethod: 'goto',
      apiBase: API_BASE,
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1', { hasText: 'Faculty Dashboard' })).toBeVisible();

    // 4. Student isolation across /admin and /faculty
    await page.evaluate(() => localStorage.clear());
    await loginViaUI(page, 'student');
    await expect(page.getByText('AI Smart Suggestions').first()).toBeVisible();
    await assertRoleRouteBlocked(page, '/admin', {
      phaseLabel: 'e2e_student_admin_block',
      expectedRole: 'student',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/student/dashboard',
      expectedHeading: /Good (morning|afternoon|evening)/i,
      navMethod: 'goto',
      apiBase: API_BASE,
    });
    await assertRoleRouteBlocked(page, '/faculty', {
      phaseLabel: 'e2e_student_faculty_block',
      expectedRole: 'student',
      forbiddenPrefix: '/faculty',
      expectedSettledPrefix: '/student/dashboard',
      expectedHeading: /Good (morning|afternoon|evening)/i,
      forbiddenTexts: ['Department Coordinator Portal', 'Faculty Dashboard'],
      navMethod: 'goto',
      apiBase: API_BASE,
    });

    // 5. Role switching Student -> Faculty -> Admin on login tabs & admin authorization + /faculty block
    await page.evaluate(() => localStorage.clear());
    await page.goto('/login/student');
    await page.locator('.auth-overlay-dialog a[href="/login/faculty"]').click();
    await expect(page).toHaveURL(/\/login\/faculty/);
    await page.locator('.auth-overlay-dialog a[href="/login/admin"]').click();
    await expect(page).toHaveURL(/\/login\/admin/);

    await loginViaUI(page, 'admin');
    await expect(page.locator('h1', { hasText: 'Admin Dashboard' })).toBeVisible();
    await assertRoleRouteBlocked(page, '/faculty', {
      phaseLabel: 'e2e_admin_faculty_block',
      expectedRole: 'admin',
      forbiddenPrefix: '/faculty',
      expectedSettledPrefix: '/admin',
      expectedHeading: 'Admin Dashboard',
      forbiddenTexts: ['Department Coordinator Portal', 'Faculty Dashboard'],
      navMethod: 'goto',
      apiBase: API_BASE,
    });
    expect(pageErrors).toEqual([]);
  });

  test('AI Coach handles Deloitte HCE prompt, contextual follow-up with preserved conversationId, and retry on transient failure', async ({ page }) => {
    await loginViaUI(page, 'student');
    await page.goto('/student/ai-chat');
    await expect(page.locator('h1', { hasText: 'AI Coach' })).toBeVisible();

    const sentPayloads = [];
    let callIdx = 0;
    await page.route('**/api/ai/chat', async (route) => {
      callIdx += 1;
      const body = route.request().postDataJSON();
      sentPayloads.push(body);
      if (callIdx === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            response: 'Your Deloitte HCE role is typically Analyst Trainee / Associate Analyst based on campus drives.',
            conversationId: 'conv-deloitte-hce-1',
            messageCount: 2,
          }),
        });
        return;
      }
      if (callIdx === 2) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            code: 'AI_SERVICE_UNAVAILABLE',
            message: 'AI Coach is temporarily unavailable. Please retry.',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          response: 'Focus on SQL, REST APIs, and System Design for your Deloitte HCE follow-up preparation.',
          conversationId: 'conv-deloitte-hce-1',
          messageCount: 4,
        }),
      });
    });

    const input = page.getByPlaceholder('Ask your AI coach anything...');
    await input.fill('do you know i got placement in Deloitte and if you know tell me my role?');
    await page.locator('form button[type="submit"]').click();
    await expect(page.getByText(/Deloitte HCE role is typically Analyst Trainee/)).toBeVisible();

    await input.fill('What technical topics should I prepare next for that Deloitte role?');
    await page.locator('form button[type="submit"]').click();
    await expect(page.getByRole('button', { name: 'Retry prompt' })).toBeVisible();

    await page.getByRole('button', { name: 'Retry prompt' }).click();
    await expect(page.getByText(/Focus on SQL, REST APIs, and System Design/)).toBeVisible();
    await expect(page.getByText('What technical topics should I prepare next for that Deloitte role?')).toHaveCount(1);
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[2].conversationId).toBe('conv-deloitte-hce-1');
    expect(sentPayloads[2].message).toContain('Deloitte role');
  });

  test('Resume Analyzer uploads real synthetic PDF, enforces 410 on withdrawal, and syncs Current badge on replacement & Make current', async ({ page }) => {
    const { users } = loadTestUsers();
    const mkPdf = (text) => Buffer.from(
      `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R/Contents 4 0 R>>endobj\n4 0 obj<</Length ${text.length + 34}>>stream\nBT /F1 12 Tf 20 150 Td (${text}) Tj ET\nendstream\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF`,
      'utf8'
    );

    await loginViaUI(page, 'student');
    await page.goto('/student/resume');
    await expect(page.locator('h1', { hasText: 'Resume Analyzer' })).toBeVisible();

    const uploadRespPromise = page.waitForResponse((r) => r.url().includes('/api/upload/resume') && r.request().method() === 'POST');
    await page.locator('input[type="file"]').setInputFiles({
      name: 'e2e-real-resume.pdf',
      mimeType: 'application/pdf',
      buffer: mkPdf('ScholrBoard Real Upload'),
    });
    await page.getByRole('button', { name: /Analyze Resume with AI/i }).click();
    const uploadResp = await uploadRespPromise;
    expect(uploadResp.status()).toBe(201);
    const { analysisId } = await uploadResp.json();
    expect(analysisId).toBeTruthy();

    await expect(page.getByText('e2e-real-resume.pdf').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Current', { exact: true }).first()).toBeVisible();

    const delRespPromise = page.waitForResponse((r) => r.url().includes(`/api/documents/resume/${analysisId}`) && r.request().method() === 'DELETE');
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Remove version' }).first().click();
    const delResp = await delRespPromise;
    expect([200, 202]).toContain(delResp.status());
    const delBody = await delResp.json();
    expect(delBody.status).not.toBe('held');
    const profAfter = await page.request.get(`${API_BASE}/profile/me`, {
      headers: { Authorization: `Bearer ${users.student.token}` },
    });
    const profAfterJson = await profAfter.json();
    expect(profAfterJson.profile?.resumeUrl ?? null).toBeNull();
    await expect(page.getByText('e2e-real-resume.pdf')).toHaveCount(0);
    await expect(page.getByRole('status')).toBeVisible({ timeout: 10_000 });

    const viewAfterDelete = await page.request.get(`${API_BASE}/upload/resume/view/${analysisId}`, {
      headers: { Authorization: `Bearer ${users.student.token}` },
    });
    expect(viewAfterDelete.status()).toBe(410);
    const signedAfterDelete = await page.request.get(`${API_BASE}/upload/resume/signed-url/${analysisId}`, {
      headers: { Authorization: `Bearer ${users.student.token}` },
    });
    expect(signedAfterDelete.status()).toBe(410);

    // Verify pollAnalysis syncs isCurrent without reload & Make current switches versions cleanly
    let listState = [
      { _id: 'res_v1', fileName: 'resume-v1.pdf', isCurrent: true, analysisStatus: 'completed', atsScore: 76, createdAt: new Date(Date.now() - 3600000).toISOString() },
    ];
    let switchedCurrentCount = 0;
    await page.route('**/api/upload/resume/analyses', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analyses: listState }) });
    });
    await page.route('**/api/upload/resume', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      listState = [
        { _id: 'res_v2', fileName: 'resume-v2.pdf', isCurrent: false, analysisStatus: 'pending', createdAt: new Date().toISOString() },
        listState[0],
      ];
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, analysisId: 'res_v2' }) });
    });
    await page.route('**/api/ai/analyze-resume', async (route) => {
      listState = [
        { _id: 'res_v2', fileName: 'resume-v2.pdf', isCurrent: true, analysisStatus: 'completed', atsScore: 90, createdAt: new Date().toISOString() },
        { ...listState[1], isCurrent: false },
      ];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analysis: listState[0] }) });
    });
    await page.route('**/api/upload/resume/analyses/*', async (route) => {
      const id = route.request().url().split('/').pop();
      const found = listState.find((x) => x._id === id) || listState[0];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analysis: found }) });
    });
    await page.route('**/api/documents/resume/res_v1/current', async (route) => {
      switchedCurrentCount += 1;
      listState = listState.map((x) => ({ ...x, isCurrent: x._id === 'res_v1' }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });

    await page.reload();
    await expect(page.getByText('resume-v1.pdf').first()).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'resume-v2.pdf',
      mimeType: 'application/pdf',
      buffer: mkPdf('ScholrBoard v2 Replacement'),
    });
    await page.getByRole('button', { name: /Analyze Resume with AI/i }).click();

    // After v2 completes, Make current appears on v1 and Current badge sits on v2 immediately without reload
    await expect(page.getByRole('button', { name: 'Make current' })).toHaveCount(1, { timeout: 10_000 });
    await page.getByRole('button', { name: 'Make current' }).click();
    expect(switchedCurrentCount).toBe(1);
    await expect(page.getByText('Current résumé version updated.')).toBeVisible();
  });

  test('Login portals hydrate fast under stalled external Google Fonts, skip background carousel PNGs, and recover from simulated nav timeout', async ({ page }) => {
    const pageErrors = [];
    const requestedAssets = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('request', (req) => requestedAssets.push(req.url()));

    // Stall external Google Fonts for 4s — domcontentloaded and /login/faculty readiness must NOT wait on it
    await page.route('https://fonts.googleapis.com/**', async (route) => {
      await new Promise((r) => setTimeout(r, 4000));
      await route.abort('timedout').catch(() => {});
    });

    const t0 = Date.now();
    await navigateWithRetry(page, '/login/faculty', { phaseLabel: 'e2e_font_stall_faculty' });
    await waitForPortalLoginReady(page, 'faculty', { phaseLabel: 'e2e_font_stall_faculty_ready' });
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(2500);

    // Direct /login/faculty visit must not eagerly fetch Landing hero screenshots or Admin chunks
    expect(requestedAssets.some((u) => u.includes('admin-dashboard.png') || u.includes('faculty-dashboard.png') || u.includes('AdminLayout'))).toBe(false);

    // All login routes resolve and become ready without losing portal title or inputs
    for (const [routePath, role] of [['/login', 'student'], ['/login/student', 'student'], ['/login/admin', 'admin'], ['/login/faculty', 'faculty']]) {
      await navigateWithRetry(page, routePath, { phaseLabel: `e2e_route_${role}` });
      await waitForPortalLoginReady(page, role, { phaseLabel: `e2e_ready_${role}` });
    }

    // Simulated Playwright 25000ms navigation timeout on read-only /login/faculty recovers on retry + readiness passes
    let gotoAttempt = 0;
    const retries = [];
    const wrappedPage = {
      isClosed: () => page.isClosed(),
      url: () => page.url(),
      goto: async (u, opts) => {
        gotoAttempt += 1;
        if (gotoAttempt === 1) {
          throw new Error(`page.goto: Timeout 25000ms exceeded.\nNavigating to ${u}, waiting until domcontentloaded`);
        }
        return page.goto(u, opts);
      },
    };
    const recovered = await navigateWithRetry(wrappedPage, '/login/faculty', {
      maxAttempts: 2,
      baseDelayMs: 50,
      phaseLabel: 'e2e_nav_timeout_retry',
      onRetry: (evt) => retries.push(evt),
    });
    expect(recovered.status()).toBe(200);
    expect(retries).toHaveLength(1);
    expect(retries[0].code).toBe('NAV_TIMEOUT');
    await waitForPortalLoginReady(page, 'faculty', { phaseLabel: 'e2e_nav_timeout_ready' });
    expect(pageErrors).toEqual([]);
  });

  test('Extended runner helpers execute AI Coach multi-turn, HTTP 503 diagnostics, Resume versioning, withdrawal, and deduplicated cleanup in Chromium', async ({ page }) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      await loginViaUI(page, 'student');

      // Exercise runAiCoachDeloitteUiFlow with unrelated background calls + Markdown header rendering + HTTP 503 error path
      let aiCall = 0;
      await page.route('**/api/ai/chats', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, chats: [] }) });
      });
      await page.route('**/api/ai/chat', async (route) => {
        aiCall += 1;
        if (aiCall === 1) {
          await route.fulfill({
            status: 200,
            headers: { 'rndr-id': 'e2e-ai-turn1' },
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              conversationId: 'conv-ext-helper-1',
              response: '### Deloitte Placement Role\nYour profile aligns with **Analyst Trainee** at Deloitte.',
            }),
          });
          return;
        }
        if (aiCall === 2) {
          await route.fulfill({
            status: 200,
            headers: { 'rndr-id': 'e2e-ai-turn2' },
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              conversationId: 'conv-ext-helper-1',
              response: '1. Revise **DBMS normalization and SQL joins**\n2. Practice OS scheduling and REST design.',
            }),
          });
          return;
        }
        if (aiCall === 3) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              conversationId: 'conv-ext-helper-2',
              response: 'Initial turn ok before error test.',
            }),
          });
          return;
        }
        await route.fulfill({
          status: 503,
          headers: { 'rndr-id': 'e2e-ai-503' },
          contentType: 'application/json',
          body: JSON.stringify({ success: false, code: 'AI_RATE_LIMITED', message: 'Busy, retry shortly.' }),
        });
      });

      const baseOrigin = new URL(page.url()).origin;
      const aiSummary = await runAiCoachDeloitteUiFlow(page, {
        apiBase: API_BASE,
        frontendUrl: baseOrigin,
        timeoutMs: 15_000,
      });
      expect(aiSummary.conversationId).toBe('conv-ext-helper-1');

      await page.getByRole('button', { name: 'New Chat' }).click();
      await expect(
        runAiCoachDeloitteUiFlow(page, {
          apiBase: API_BASE,
          frontendUrl: baseOrigin,
          skipNavigate: true,
          timeoutMs: 15_000,
        })
      ).rejects.toThrow(/AI Coach turn 2 returned HTTP 503.*e2e-ai-503/);

      // Exercise runResumeVersioningUiFlow end-to-end (upload v1 -> upload v2 -> Make current -> Remove version -> 410 + deduplicated cleanup)
      const ts = Date.now();
      let listState = [];
      let uploadSeq = 0;
      const withdrawnServerSet = new Set();
      await page.route('**/api/upload/resume/analyses', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analyses: listState }) });
      });
      await page.route('**/api/upload/resume', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        uploadSeq += 1;
        const id = `ext_res_${uploadSeq}`;
        const fileName = `qa-v${uploadSeq}-${ts}.pdf`;
        listState = listState.map((x) => ({ ...x, isCurrent: false }));
        listState.unshift({ _id: id, fileName, isCurrent: true, analysisStatus: 'completed', atsScore: 80 + uploadSeq, createdAt: new Date().toISOString() });
        await route.fulfill({ status: 201, headers: { 'rndr-id': `e2e-up-${uploadSeq}` }, contentType: 'application/json', body: JSON.stringify({ success: true, analysisId: id }) });
      });
      await page.route('**/api/ai/analyze-resume', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analysis: listState[0] }) });
      });
      await page.route('**/api/upload/resume/analyses/*', async (route) => {
        const id = route.request().url().split('/').pop();
        const found = listState.find((x) => x._id === id) || listState[0];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analysis: found }) });
      });
      await page.route('**/api/documents/resume/*/current', async (route) => {
        const id = route.request().url().split('/').slice(-2)[0];
        listState = listState.map((x) => ({ ...x, isCurrent: x._id === id }));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
      });
      await page.route(/\/api\/documents\/resume\/[^/]+$/, async (route) => {
        if (route.request().method() !== 'DELETE') return route.continue();
        const id = route.request().url().split('/').pop();
        listState = listState.filter((x) => x._id !== id);
        withdrawnServerSet.add(id);
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ success: true, status: 'paused', detail: 'Withdrawal recorded' }) });
      });

      const uploadedIds = new Set();
      const withdrawnIds = new Set();
      const resSummary = await runResumeVersioningUiFlow(page, {
        apiBase: API_BASE,
        frontendUrl: baseOrigin,
        uploadedIds,
        withdrawnIds,
        ts,
        pollApiFn: async (id) => ({ json: { analysis: listState.find((x) => x._id === id) } }),
        verify410Fn: async (ids) => {
          for (const id of ids) expect(withdrawnServerSet.has(id)).toBe(true);
        },
        maxPolls: 5,
        pollIntervalMs: 50,
      });
      expect(uploadedIds.size).toBe(2);
      expect(withdrawnIds.has(resSummary.v1Id)).toBe(true);
      expect(withdrawnIds.has(resSummary.v2Id)).toBe(true);

      // Verify safety-net cleanup never issues duplicate DELETE calls for already-withdrawn uploads
      const extraDeletes = [];
      const cleanupResult = await cleanupUploadedResumeIds({
        apiBase: API_BASE,
        uploadedIds: [...uploadedIds, 'orphan_res_99'],
        withdrawnIds,
        token: 'e2e-token',
        requestFn: async (_base, pathname) => {
          extraDeletes.push(pathname);
          return { status: 202 };
        },
      });
      expect(cleanupResult.skipped).toEqual([resSummary.v1Id, resSummary.v2Id]);
      expect(extraDeletes).toEqual(['/documents/resume/orphan_res_99']);

      await page.waitForTimeout(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('Resume Analyzer disables sibling version actions while Make current refreshes profile and handles cancel, error, and single withdrawal', async ({ page }) => {
    await loginViaUI(page, 'student');

    let listState = [
      { _id: 'race_v2', fileName: 'race-v2.pdf', isCurrent: true, analysisStatus: 'completed', atsScore: 88, createdAt: new Date().toISOString() },
      { _id: 'race_v1', fileName: 'race-v1.pdf', isCurrent: false, analysisStatus: 'completed', atsScore: 81, createdAt: new Date(Date.now() - 60_000).toISOString() },
    ];
    let releaseProfileRefresh = null;
    let holdNextProfileRefresh = false;
    let profileRefreshCalls = 0;
    let deleteAttempts = 0;
    let releaseDelete = null;
    let failNextDelete = true;

    await page.route('**/api/upload/resume/analyses', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analyses: listState }) });
    });
    await page.route('**/api/upload/resume/analyses/*', async (route) => {
      const id = route.request().url().split('/').pop();
      const found = listState.find((x) => x._id === id) || listState[0];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, analysis: found }) });
    });
    await page.route('**/api/profile/me', async (route) => {
      profileRefreshCalls += 1;
      if (holdNextProfileRefresh) {
        holdNextProfileRefresh = false;
        await new Promise((resolve) => {
          releaseProfileRefresh = resolve;
        });
      }
      await route.continue();
    });
    await page.route('**/api/documents/resume/race_v1/current', async (route) => {
      holdNextProfileRefresh = true;
      listState = listState.map((x) => ({ ...x, isCurrent: x._id === 'race_v1' }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });
    await page.route('**/api/documents/resume/race_v2', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleteAttempts += 1;
      await new Promise((resolve) => {
        releaseDelete = resolve;
      });
      if (failNextDelete) {
        failNextDelete = false;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false, message: 'Controlled withdrawal failure' }) });
        return;
      }
      listState = listState.filter((x) => x._id !== 'race_v2');
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ success: true, status: 'paused', detail: 'Withdrawal recorded; paused.' }) });
    });

    await page.goto('/student/resume');
    await expect(page.locator('h1', { hasText: 'Resume Analyzer' })).toBeVisible();

    const rowFor = (name) =>
      page.locator('div.flex-wrap')
        .filter({ has: page.locator('button', { hasText: name }) })
        .filter({ has: page.getByRole('button', { name: /Remove version|Removing…/ }) })
        .last();

    const v1Row = rowFor('race-v1.pdf');
    const v2Row = rowFor('race-v2.pdf');
    const makeCurrentBtn = v1Row.getByRole('button', { name: 'Make current' });
    await expect(makeCurrentBtn).toBeVisible();
    await makeCurrentBtn.click();

    // While GET /api/profile/me is still pending after PUT /current returns 200,
    // ALL version buttons remain disabled and the success banner waits for full refresh settlement.
    await expect.poll(() => Boolean(releaseProfileRefresh), { timeout: 10_000 }).toBe(true);
    await expect(v1Row.getByRole('button', { name: 'Updating…' })).toBeDisabled();
    await expect(v1Row.getByRole('button', { name: 'Updating…' })).toHaveAttribute('aria-busy', 'true');
    await expect(v1Row.getByRole('button', { name: 'Remove version' })).toBeDisabled();
    await expect(v2Row.getByRole('button', { name: 'Remove version' })).toBeDisabled();
    await expect(page.getByText('Current résumé version updated.')).toHaveCount(0);

    // Release profile refresh -> status appears, v1 is Current, and buttons re-enable together
    releaseProfileRefresh();
    await expect(page.getByText('Current résumé version updated.')).toBeVisible({ timeout: 10_000 });
    await expect(v1Row.getByText('Current', { exact: true })).toBeVisible();
    await expect(v2Row.getByRole('button', { name: 'Remove version' })).toBeEnabled();
    expect(profileRefreshCalls).toBeGreaterThanOrEqual(2);

    // Cancelling confirmation emits zero DELETE requests and preserves race-v2.pdf
    page.once('dialog', (d) => d.dismiss());
    await v2Row.getByRole('button', { name: 'Remove version' }).click();
    await page.waitForTimeout(100);
    expect(deleteAttempts).toBe(0);
    await expect(page.getByText('race-v2.pdf').first()).toBeVisible();

    // Accepting confirmation disables all sibling actions while DELETE is pending, then surfaces HTTP 500 cleanly
    page.once('dialog', (d) => d.accept());
    await v2Row.getByRole('button', { name: 'Remove version' }).click();
    await expect.poll(() => Boolean(releaseDelete), { timeout: 10_000 }).toBe(true);
    await expect(v2Row.getByRole('button', { name: 'Removing…' })).toBeDisabled();
    await expect(v2Row.getByRole('button', { name: 'Removing…' })).toHaveAttribute('aria-busy', 'true');
    await expect(v1Row.getByRole('button', { name: 'Remove version' })).toBeDisabled();
    releaseDelete();
    releaseDelete = null;
    await expect(page.getByText('Controlled withdrawal failure')).toBeVisible({ timeout: 10_000 });
    await expect(v2Row.getByRole('button', { name: 'Remove version' })).toBeEnabled();
    expect(deleteAttempts).toBe(1);

    // Explicit second user withdrawal succeeds once with HTTP 202 and preserves v1 as Current
    page.once('dialog', (d) => d.accept());
    await v2Row.getByRole('button', { name: 'Remove version' }).click();
    await expect.poll(() => Boolean(releaseDelete), { timeout: 10_000 }).toBe(true);
    releaseDelete();
    await expect(page.getByText('Withdrawal recorded; paused.')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('button', { hasText: 'race-v2.pdf' })).toHaveCount(0);
    await expect(v1Row.getByText('Current', { exact: true })).toBeVisible();
    expect(deleteAttempts).toBe(2);
  });
});
