import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDeveloperScore } from '../../services/developerScoringService.js';
import { computeScoreFreshness } from '../../services/scorePersistence.js';
import { fetchGithubMetrics } from '../../services/providers/githubProvider.js';
import { resolveSyncErrorStatus } from '../../controllers/developerSyncController.js';

test('calculateDeveloperScore populates breakdown.githubWeight across partial and full GitHub dimensions', () => {
  const partialProfile = {
    codingStats: {
      profiles: { github: 'octocat', leetcode: 'lc_user' },
      leetcodeProblemsSolved: 150,
      rawMetrics: {
        github: {
          publicRepos: 10,
          effectiveRepositoryCount: 8,
          recentlyActiveRepos: 3,
          stars: 12,
          forks: 4,
          topLanguages: [
            { name: 'JavaScript', count: 4 },
            { name: 'TypeScript', count: 3 },
            { name: 'Python', count: 2 },
          ],
          activeDaysLast365: null,
          prsError: 'Public GitHub metrics synced; contribution calendar and PR analytics are unavailable.',
        },
        leetcode: {
          easySolved: 50,
          mediumSolved: 80,
          hardSolved: 20,
          totalSolved: 150,
          contestRating: 1650,
          attendedContestsCount: 8,
        },
      },
    },
    githubContributionCalendar: { weeks: [], syncStatus: 'UNAVAILABLE' },
  };

  const result = calculateDeveloperScore(partialProfile, { now: new Date('2026-12-06T12:00:00Z') });
  assert.equal(result.breakdown.engActivityWeight, 0);
  assert.ok(result.breakdown.repoQualityWeight > 0);
  assert.ok(result.breakdown.breadthWeight > 0);
  assert.equal(
    result.breakdown.githubWeight,
    Number((result.breakdown.repoQualityWeight + result.breakdown.breadthWeight).toFixed(4))
  );
  assert.ok(result.breakdown.githubWeight > 0, 'githubWeight must reflect active repo & breadth weights');
});

test('computeScoreFreshness returns Stale when linked platforms have only unverified/partial attempts and zero lastSuccessfulSync', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const partialProfile = {
    codingStats: {
      profiles: { github: 'octocat' },
    },
    platformSyncStates: {
      github: {
        connectionStatus: 'LINKED',
        syncStatus: 'PARTIAL',
        lastSyncAttempt: now,
        lastSuccessfulSync: null,
      },
    },
    developerScoreMeta: { freshness: 'Fresh' },
  };

  assert.equal(computeScoreFreshness(partialProfile, 'developer', now), 'Stale');
});

test('fetchGithubMetrics classifies missing token without leaking env var names into student-facing fields', async () => {
  const origToken = process.env.GITHUB_TOKEN;
  const origFetch = globalThis.fetch;
  delete process.env.GITHUB_TOKEN;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/repos')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { name: 'app', fork: false, size: 120, language: 'JavaScript', stargazers_count: 3, forks_count: 1, pushed_at: '2026-11-01T00:00:00Z' },
        ],
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ login: 'octocat', public_repos: 1, followers: 5, updated_at: '2026-11-01T00:00:00Z' }),
    };
  };

  try {
    const metrics = await fetchGithubMetrics('octocat');
    assert.equal(metrics.errorCode, 'TOKEN_MISSING');
    assert.equal(metrics.calendarAvailable, false);
    assert.equal(metrics.prSearchAvailable, false);
    assert.doesNotMatch(String(metrics.calendarError), /GITHUB_TOKEN/);
    assert.doesNotMatch(String(metrics.prsError), /GITHUB_TOKEN/);
    assert.equal(metrics.publicRepos, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.GITHUB_TOKEN = origToken;
    else delete process.env.GITHUB_TOKEN;
  }
});

test('fetchGithubMetrics distinguishes rejected tokens (401), insufficient permissions (403), rate limit (429), and timeouts cleanly', async () => {
  const origToken = process.env.GITHUB_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.GITHUB_TOKEN = 'ghp_unit_test_secret_value';

  try {
    // 1. GraphQL 401 -> TOKEN_REJECTED (mapped safely to 503 HTTP status in controller)
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/graphql')) {
        return { ok: false, status: 401, headers: { get: () => null }, text: async () => 'Bad credentials' };
      }
      if (u.includes('/repos')) return { ok: true, status: 200, json: async () => [] };
      return { ok: true, status: 200, json: async () => ({ login: 'octocat', public_repos: 0, followers: 0 }) };
    };
    const rejected = await fetchGithubMetrics('octocat');
    assert.equal(rejected.errorCode, 'TOKEN_REJECTED');
    assert.doesNotMatch(String(rejected.calendarError), /ghp_unit_test_secret_value|GITHUB_TOKEN/);

    // 2. GraphQL 403 non-rate-limit -> INSUFFICIENT_PERMISSIONS
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/graphql')) {
        return { ok: false, status: 403, headers: { get: () => '4999' }, text: async () => 'Resource not accessible by integration' };
      }
      if (u.includes('/repos')) return { ok: true, status: 200, json: async () => [] };
      return { ok: true, status: 200, json: async () => ({ login: 'octocat', public_repos: 0, followers: 0 }) };
    };
    const perms = await fetchGithubMetrics('octocat');
    assert.equal(perms.errorCode, 'INSUFFICIENT_PERMISSIONS');

    // 3. REST 403 rate-limit -> 429 statusCode cleanly resolved
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      headers: { get: (h) => (h.toLowerCase() === 'x-ratelimit-remaining' ? '0' : null) },
      text: async () => 'API rate limit exceeded',
    });
    await assert.rejects(
      () => fetchGithubMetrics('octocat'),
      (err) => err.code === 'RATE_LIMITED' && resolveSyncErrorStatus(err) === 429
    );

    // 4. Timeout -> 504 TIMEOUT
    globalThis.fetch = async () => {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    };
    await assert.rejects(
      () => fetchGithubMetrics('octocat'),
      (err) => err.code === 'TIMEOUT' && resolveSyncErrorStatus(err) === 504
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.GITHUB_TOKEN = origToken;
    else delete process.env.GITHUB_TOKEN;
  }
});
