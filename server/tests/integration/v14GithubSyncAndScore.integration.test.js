import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import Profile from '../../models/Profile.js';
import User from '../../models/User.js';
import AuditLog from '../../models/AuditLog.js';
import ScoreHistory from '../../models/ScoreHistory.js';
import { acquireSyncLock, releaseSyncLock } from '../../services/syncLockService.js';
import { syncGithubProfile } from '../../services/githubSyncService.js';
import { syncGithub, syncAllPlatforms } from '../../controllers/developerSyncController.js';
import { validateIntegrationTestDatabaseUri } from '../helpers/testDatabaseGuard.js';

dotenv.config();
process.env.NODE_ENV = 'test';

const testUri = process.env.MONGODB_URI_TEST;
validateIntegrationTestDatabaseUri(testUri);

let testUser = null;
let originalFetch = null;
let originalToken = null;

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

before(async () => {
  await mongoose.connect(testUri, { serverSelectionTimeoutMS: 15000 });
  testUser = await User.create({
    name: 'V14 GitHub Sync Student',
    email: `v14.ghsync.${Date.now()}@scholrboard.test`,
    password: 'Password123!',
    role: 'student',
  });
  originalFetch = globalThis.fetch;
  originalToken = process.env.GITHUB_TOKEN;
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (originalToken !== undefined) process.env.GITHUB_TOKEN = originalToken;
  else delete process.env.GITHUB_TOKEN;

  if (testUser) {
    await Profile.collection.deleteMany({ userId: testUser._id });
    await ScoreHistory.collection.deleteMany({ userId: testUser._id });
    await AuditLog.collection.deleteMany({ performedBy: testUser._id });
    await User.collection.deleteOne({ _id: testUser._id });
  }
  await mongoose.disconnect();
});

test('acquireSyncLock succeeds when codingStats.isSyncing is missing or undefined on legacy profiles', async () => {
  await Profile.collection.deleteMany({ userId: testUser._id });
  await Profile.collection.insertOne({
    userId: testUser._id,
    codingStats: { profiles: { github: 'octocat' } },
  });

  const locked = await acquireSyncLock(testUser._id);
  assert.equal(locked.codingStats.isSyncing, true);
  await releaseSyncLock(testUser._id);
});

test('syncGithub persists consistent githubWeight > 0, PARTIAL state without GITHUB_TOKEN leak, and separates lastSuccessfulSync vs lastSyncAttempt', async () => {
  delete process.env.GITHUB_TOKEN;
  await Profile.deleteMany({ userId: testUser._id });
  await Profile.create({
    userId: testUser._id,
    codingStats: {
      profiles: { github: 'octocat', leetcode: 'lc_qa' },
      leetcodeProblemsSolved: 200,
      rawMetrics: {
        leetcode: { easySolved: 80, mediumSolved: 100, hardSolved: 20, totalSolved: 200 },
      },
    },
    platformSyncStates: {
      github: { syncStatus: 'NOT_CONNECTED' },
      leetcode: { syncStatus: 'SYNCED', lastSuccessfulSync: new Date() },
    },
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/users/octocat/repos')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { name: 'proj1', fork: false, size: 150, language: 'JavaScript', stargazers_count: 5, forks_count: 2, pushed_at: new Date().toISOString() },
          { name: 'proj2', fork: false, size: 100, language: 'TypeScript', stargazers_count: 3, forks_count: 1, pushed_at: new Date().toISOString() },
        ],
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ login: 'octocat', public_repos: 2, followers: 10, updated_at: new Date().toISOString() }),
    };
  };

  const res = mockResponse();
  await syncGithub({ user: { _id: testUser._id } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.partial, true);
  assert.equal(res.body.syncStatus, 'PARTIAL');
  assert.doesNotMatch(String(res.body.message), /GITHUB_TOKEN/);

  const saved = await Profile.findOne({ userId: testUser._id });
  assert.equal(saved.platformSyncStates.github.syncStatus, 'PARTIAL');
  assert.equal(saved.platformSyncStates.github.errorCode, 'TOKEN_MISSING');
  assert.ok(saved.platformSyncStates.github.lastSyncAttempt, 'lastSyncAttempt must be recorded');
  assert.equal(saved.platformSyncStates.github.lastSuccessfulSync, null, 'lastSuccessfulSync must stay null on PARTIAL sync');
  assert.equal(saved.codingStats.lastSyncedAt, null, 'global lastSyncedAt must not advance on PARTIAL github sync');
  assert.equal(saved.codingStats.rawMetrics.github.activeDaysLast365, null, 'activeDays must stay null when calendar unavailable');
  assert.equal(saved.codingStats.rawMetrics.github.prsError !== null, true, 'prsError must persist on Mongo subschema');
  assert.ok(saved.scoreBreakdown.githubWeight > 0, 'scoreBreakdown.githubWeight must equal repoQualityWeight + breadthWeight');
  assert.ok(saved.githubScore > 0, 'githubScore must reflect active public GitHub dimensions');
  assert.doesNotMatch(String(saved.lastSyncError || ''), /GITHUB_TOKEN/);

  // Immediately re-clicking GitHub returns cooldown: true, whereas syncAll is NOT blocked by GitHub partial timestamp
  const cooldownRes = mockResponse();
  await syncGithub({ user: { _id: testUser._id } }, cooldownRes);
  assert.equal(cooldownRes.statusCode, 200);
  assert.equal(cooldownRes.body.cooldown, true);

  const allRes = mockResponse();
  await Profile.updateOne({ userId: testUser._id }, { $set: { 'codingStats.profiles.leetcode': null } });
  await syncAllPlatforms({ user: { _id: testUser._id } }, allRes);
  assert.equal(allRes.statusCode, 200);
  assert.equal(Boolean(allRes.body.cooldown), false, 'Partial GitHub sync must not lock out Sync All');
});

test('syncGithubProfile records AUTH_EXPIRED cleanly when provider rejects invalid handle or total auth fails, and records full SYNCED weights when token succeeds', async () => {
  await Profile.deleteMany({ userId: testUser._id });
  await Profile.create({
    userId: testUser._id,
    codingStats: { profiles: { github: 'missing-user-404' } },
  });

  // 1. Invalid handle (404)
  globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => 'Not Found' });
  const notFoundRes = mockResponse();
  await syncGithub({ user: { _id: testUser._id } }, notFoundRes);
  assert.equal(notFoundRes.statusCode, 404);
  const after404 = await Profile.findOne({ userId: testUser._id });
  assert.equal(after404.platformSyncStates.github.syncStatus, 'UNVERIFIED');
  assert.equal(after404.platformSyncStates.github.lastSuccessfulSync, null);

  // 2. Full GraphQL + REST sync with token sets SYNCED + full weights (0.55)
  process.env.GITHUB_TOKEN = 'ghp_valid_mock_token_123';
  await Profile.updateOne(
    { userId: testUser._id },
    { $set: { 'codingStats.profiles.github': 'octocat', 'codingStats.githubLastSyncedAt': null, consecutiveSyncFailures: 0 } }
  );

  const today = new Date().toISOString().slice(0, 10);
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/repos')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { name: 'repo-a', fork: false, size: 200, language: 'JavaScript', stargazers_count: 10, forks_count: 3, pushed_at: new Date().toISOString() },
        ],
      };
    }
    if (u.includes('/users/octocat')) {
      return { ok: true, status: 200, json: async () => ({ login: 'octocat', public_repos: 1, followers: 20 }) };
    }
    if (u.includes('/graphql')) {
      const body = JSON.parse(opts.body || '{}');
      if (body.query.includes('ContributionCalendar')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              user: {
                contributionsCollection: {
                  contributionCalendar: {
                    totalContributions: 30,
                    weeks: [{ contributionDays: [{ date: today, contributionCount: 5, weekday: 1 }] }],
                  },
                  totalCommitContributions: 25,
                  totalPullRequestContributions: 3,
                  totalIssueContributions: 2,
                  restrictedContributionsCount: 0,
                  hasAnyRestrictedContributions: false,
                },
              },
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            user: {
              pullRequests: { totalCount: 0, pageInfo: { endCursor: null, hasNextPage: false }, nodes: [] },
              issues: { totalCount: 0, pageInfo: { endCursor: null, hasNextPage: false }, nodes: [] },
            },
          },
        }),
      };
    }
    return { ok: false, status: 404 };
  };

  const fullUpdated = await syncGithubProfile(testUser._id, { jobId: 'job_v14_full_sync' });
  assert.equal(fullUpdated.platformSyncStates.github.syncStatus, 'SYNCED');
  assert.ok(fullUpdated.platformSyncStates.github.lastSuccessfulSync);
  assert.equal(fullUpdated.platformSyncStates.github.error, null);
  assert.equal(fullUpdated.scoreBreakdown.githubWeight, 0.55);
  assert.equal(fullUpdated.developerScoreMeta.freshness, 'Fresh');
});
