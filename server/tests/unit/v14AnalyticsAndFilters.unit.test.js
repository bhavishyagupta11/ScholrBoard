import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Activity from '../../models/Activity.js';
import Analytics from '../../models/Analytics.js';
import LearningProgress from '../../models/LearningProgress.js';
import Profile from '../../models/Profile.js';
import User from '../../models/User.js';
import Application from '../../models/Application.js';
import OdRequest from '../../models/OdRequest.js';
import SupportTicket from '../../models/SupportTicket.js';
import {
  getDashboardAnalytics,
  getSystemAnalytics,
  getFacultyActivityStats,
  getPlacementAnalytics,
  getCoordinatorAnalytics,
} from '../../controllers/analyticsController.js';
import { getPendingActivities } from '../../controllers/activityController.js';
import {
  TEST_EMAIL_REGEX,
  excludeTestUsers,
  getExcludedTestUserIds,
  isTestFilterEnabled,
} from '../../utils/testFilters.js';

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(j) { out.body = j; return this; },
  };
};

describe('V14 Analytics Reconciliation & Production Filter Semantics', () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origForceFilter = process.env.FORCE_TEST_EMAIL_FILTER;

  const origActivityAggregate = Activity.aggregate;
  const origActivityFind = Activity.find;
  const origActivityCount = Activity.countDocuments;
  const origLearningFind = LearningProgress.find;
  const origAnalyticsFindOne = Analytics.findOne;
  const origProfileFindOne = Profile.findOne;
  const origProfileCount = Profile.countDocuments;
  const origUserCount = User.countDocuments;
  const origUserFind = User.find;
  const origUserAgg = User.aggregate;
  const origAppFind = Application.find;
  const origOdCount = OdRequest.countDocuments;
  const origTicketCount = SupportTicket.countDocuments;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.FORCE_TEST_EMAIL_FILTER;
  });

  afterEach(() => {
    Activity.aggregate = origActivityAggregate;
    Activity.find = origActivityFind;
    Activity.countDocuments = origActivityCount;
    LearningProgress.find = origLearningFind;
    Analytics.findOne = origAnalyticsFindOne;
    Profile.findOne = origProfileFindOne;
    Profile.countDocuments = origProfileCount;
    User.countDocuments = origUserCount;
    User.find = origUserFind;
    User.aggregate = origUserAgg;
    Application.find = origAppFind;
    OdRequest.countDocuments = origOdCount;
    SupportTicket.countDocuments = origTicketCount;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv; else delete process.env.NODE_ENV;
    if (origForceFilter !== undefined) process.env.FORCE_TEST_EMAIL_FILTER = origForceFilter; else delete process.env.FORCE_TEST_EMAIL_FILTER;
  });

  it('Student, Admin System, and Faculty summaries include Needs Revision distinctly and reconcile Totals', async () => {
    Activity.aggregate = async (pipeline) => {
      if (pipeline[1]?.$group?._id === '$category') {
        return [{ _id: 'technical', count: 8 }];
      }
      return [
        { _id: 'Approved', count: 5 },
        { _id: 'Rejected', count: 2 },
        { _id: 'Needs Revision', count: 1 },
      ];
    };
    LearningProgress.find = () => ({ sort: () => ({ select: () => ({ lean: async () => [] }) }) });
    Analytics.findOne = () => ({ sort: async () => null });
    Profile.findOne = async () => null;
    User.countDocuments = async () => 10;
    User.find = () => ({ select: async () => [] });
    Activity.find = () => ({
      populate: () => ({ sort: () => ({ limit: () => ({ select: async () => [] }) }) }),
    });

    const dashRes = makeRes();
    await getDashboardAnalytics({ user: { _id: '507f1f77bcf86cd799439011' } }, dashRes);
    assert.equal(dashRes.out.statusCode, 200);
    const stuActs = dashRes.out.body.analytics.activities;
    assert.equal(stuActs.Approved, 5);
    assert.equal(stuActs.Rejected, 2);
    assert.equal(stuActs['Needs Revision'], 1);
    assert.equal(stuActs.Pending, 0);
    assert.equal(stuActs.total, 8);
    assert.equal(stuActs.Approved + stuActs.Rejected + stuActs['Needs Revision'] + stuActs.Pending, stuActs.total);

    const sysRes = makeRes();
    await getSystemAnalytics({ user: { role: 'admin' } }, sysRes);
    assert.equal(sysRes.out.statusCode, 200);
    const sysSum = sysRes.out.body.systemAnalytics.activitySummary;
    assert.equal(sysSum.Approved, 5);
    assert.equal(sysSum.Rejected, 2);
    assert.equal(sysSum['Needs Revision'], 1);
    assert.equal(sysSum.Total, 8);

    const facRes = makeRes();
    await getFacultyActivityStats({ user: { _id: '507f1f77bcf86cd799439012' } }, facRes);
    assert.equal(facRes.out.statusCode, 200);
    assert.equal(facRes.out.body.needsRevision, 1);
    assert.equal(facRes.out.body.rejected, 2);
    assert.equal(facRes.out.body.activitySummary['Needs Revision'], 1);
  });

  it('StudentDashboardCharts renders distinct Rejected and Needs Revision labels', () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const chartSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../client/src/components/StudentDashboardCharts.jsx'),
      'utf8'
    );
    assert.ok(chartSrc.includes("if (activities.Rejected > 0) statusItems.push({ name: 'Rejected', value: activities.Rejected })"));
    assert.ok(chartSrc.includes("activities['Needs Revision']"));
  });

  it('getCoordinatorAnalytics filters pendingApprovals by isArchived: { $ne: true }', async () => {
    const capturedQueries = [];
    User.find = () => ({ select: async () => [{ _id: 's1' }] });
    User.countDocuments = async () => 1;
    Profile.countDocuments = async () => 0;
    Activity.countDocuments = async (q) => {
      capturedQueries.push(q);
      return 3;
    };
    OdRequest.countDocuments = async () => 1;
    SupportTicket.countDocuments = async () => 0;

    const res = makeRes();
    await getCoordinatorAnalytics({ user: { department: 'CSE' } }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.stats.faculty.pendingApprovals, 3);
    assert.deepEqual(capturedQueries[0], {
      userId: { $in: ['s1'] },
      status: 'Pending',
      isArchived: { $ne: true },
    });
  });

  it('enforces real production TEST_EMAIL_REGEX filtering semantics across controllers when active', async () => {
    process.env.FORCE_TEST_EMAIL_FILTER = 'true';
    assert.equal(isTestFilterEnabled(), true);
    assert.deepEqual(excludeTestUsers(), { email: { $not: TEST_EMAIL_REGEX } });

    const usersInDb = [
      { _id: 'real_1', email: 'priya.nair@college.edu' },
      { _id: 'test_e2e', email: 'e2e.probe@scholrboard.test' },
      { _id: 'test_smoke', email: 'smoke.user@college.edu' },
      { _id: 'test_manual', email: 'manual.qa@college.edu' },
    ];
    User.find = (q) => ({
      select: async () => {
        if (q?.email === TEST_EMAIL_REGEX) {
          return usersInDb.filter((u) => TEST_EMAIL_REGEX.test(u.email)).map((u) => ({ _id: u._id }));
        }
        return [];
      },
    });

    const excluded = await getExcludedTestUserIds(User);
    assert.deepEqual(excluded, ['test_e2e', 'test_smoke', 'test_manual']);

    const capturedActQueries = [];
    Activity.find = (q) => {
      capturedActQueries.push(q);
      return {
        populate: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ select: async () => [] }) }) }) }),
      };
    };
    Activity.countDocuments = async () => 0;
    await getPendingActivities({ query: {}, user: { role: 'admin' } }, makeRes());
    assert.deepEqual(capturedActQueries[0].userId, { $nin: ['test_e2e', 'test_smoke', 'test_manual'] });

    const capturedAggMatches = [];
    Activity.aggregate = async (p) => {
      capturedAggMatches.push(p[0].$match);
      return [];
    };
    Activity.find = () => ({
      populate: () => ({ sort: () => ({ limit: () => ({ select: async () => [] }) }) }),
    });
    User.countDocuments = async () => 1;
    await getSystemAnalytics({ user: { role: 'admin' } }, makeRes());
    assert.deepEqual(capturedAggMatches[0].userId, { $nin: ['test_e2e', 'test_smoke', 'test_manual'] });

    const appQueries = [];
    User.aggregate = async () => [{ _id: 'CSE', count: 1 }];
    Application.find = (q) => {
      appQueries.push(q);
      return { populate: () => ({ populate: async () => [] }) };
    };
    await getPlacementAnalytics({ user: { role: 'admin' } }, makeRes());
    assert.deepEqual(appQueries[0].studentId, { $nin: ['test_e2e', 'test_smoke', 'test_manual'] });
  });
});
