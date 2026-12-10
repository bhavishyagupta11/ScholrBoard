import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { validateIntegrationTestDatabaseUri } from '../helpers/testDatabaseGuard.js';
import User from '../../models/User.js';
import Profile from '../../models/Profile.js';
import Asset from '../../models/DocumentAsset.js';
import Deletion from '../../models/DocumentDeletion.js';
import Activity from '../../models/Activity.js';
import OdRequest from '../../models/OdRequest.js';
import AiChatHistory from '../../models/AiChatHistory.js';
import Opportunity from '../../models/Opportunity.js';
import Application from '../../models/Application.js';
import ResumeAnalysis from '../../models/ResumeAnalysis.js';
import Scholarship from '../../models/Scholarship.js';
import ScholarshipApplication from '../../models/ScholarshipApplication.js';
import { withdrawDocument, processDeletion, processDueDeletions } from '../../services/documentDeletion.js';
import { createActivity } from '../../controllers/activityController.js';
import { createOdRequest } from '../../controllers/odController.js';
import { verifyAcademics } from '../../controllers/profileController.js';
import { getSystemAnalytics } from '../../controllers/analyticsController.js';
import { sendChatMessage, extractCertificate, setGeminiClientFactoryForTest } from '../../controllers/aiController.js';
import { recalculateAndSavePlacementScore } from '../../services/placementReadinessService.js';
import applicationRoutes from '../../routes/applications.js';
import opportunityRoutes from '../../routes/opportunities.js';
import profileRoutes from '../../routes/profile.js';
import scholarshipRoutes from '../../routes/scholarships.js';
import authRoutes from '../../routes/auth.js';
import crypto from 'node:crypto';
import { documentBufferCache } from '../../utils/documentBufferCache.js';
import {
  prepareUnverifiedAcademicState,
  isProfileFieldVerified,
  createHiddenInputParser,
  consumeHiddenInputChunk,
  extractResetToken,
} from '../../../testing/scripts/verify-staging-acceptance.mjs';

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(j) { out.body = j; return this; },
  };
};

describe('V14 Stabilization Integration Suite (Replica Set Transactions)', () => {
  const origEnv = { ...process.env };
  let student;
  let otherStudent;
  let admin;
  let faculty;
  let coordinator;

  before(async () => {
    const uri = process.env.MONGODB_URI_TEST;
    validateIntegrationTestDatabaseUri(uri);
    await mongoose.connect(uri);
    await Promise.all([
      User.deleteMany({}),
      Profile.deleteMany({}),
      Asset.deleteMany({}),
      Deletion.deleteMany({}),
      Activity.deleteMany({}),
      OdRequest.deleteMany({}),
      AiChatHistory.deleteMany({}),
      Opportunity.deleteMany({}),
      Application.deleteMany({}),
      ResumeAnalysis.deleteMany({}),
    ]);

    faculty = await User.create({
      name: 'Dr. Faculty Reviewer',
      email: 'faculty.reviewer@college.edu',
      password: 'Password@123',
      role: 'faculty',
      facultyLevel: 'faculty',
      department: 'CSE',
      isActive: true,
      verified: true,
    });
    coordinator = await User.create({
      name: 'Prof. Coordinator',
      email: 'coord.reviewer@college.edu',
      password: 'Password@123',
      role: 'faculty',
      facultyLevel: 'coordinator',
      department: 'CSE',
      isActive: true,
      verified: true,
    });
    admin = await User.create({
      name: 'Portal Admin',
      email: 'portal.admin@college.edu',
      password: 'Password@123',
      role: 'admin',
      isActive: true,
      verified: true,
    });
    student = await User.create({
      name: 'Unassigned NonCSE Student',
      email: 'ananya.mehta@college.edu',
      password: 'Password@123',
      role: 'student',
      department: 'BT',
      semester: 6,
      advisorId: null,
      isActive: true,
      verified: true,
    });
    otherStudent = await User.create({
      name: 'Synthetic Probe Student',
      email: 'e2e.probe@scholrboard.test',
      password: 'Password@123',
      role: 'student',
      department: 'CSE',
      semester: 6,
      advisorId: faculty._id,
      isActive: true,
      verified: true,
    });
    await Profile.create({
      userId: student._id,
      graduationYear: 2026,
      gpa: 3.7,
      gpaScale: 4,
      attendanceOverall: 91,
    });
  });

  after(async () => {
    await mongoose.disconnect();
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    setGeminiClientFactoryForTest(null);
    documentBufferCache.clear();
    if (origEnv.DOCUMENT_ERASURE_ENABLED !== undefined) process.env.DOCUMENT_ERASURE_ENABLED = origEnv.DOCUMENT_ERASURE_ENABLED;
    else delete process.env.DOCUMENT_ERASURE_ENABLED;
    if (origEnv.FORCE_TEST_EMAIL_FILTER !== undefined) process.env.FORCE_TEST_EMAIL_FILTER = origEnv.FORCE_TEST_EMAIL_FILTER;
    else delete process.env.FORCE_TEST_EMAIL_FILTER;
  });

  it('Admin can verify unassigned non-engineering student academics while unknown ID returns 404 and coordinator gets 403', async () => {
    const fakeId = new mongoose.Types.ObjectId();
    const r404 = makeRes();
    await verifyAcademics({ user: admin, params: { userId: String(fakeId) }, body: { values: { gpa: 3.7 } } }, r404);
    assert.equal(r404.out.statusCode, 404);

    const r403 = makeRes();
    await verifyAcademics({ user: coordinator, params: { userId: String(student._id) }, body: { values: { gpa: 3.7 } } }, r403);
    assert.equal(r403.out.statusCode, 403);

    const r200 = makeRes();
    await verifyAcademics({ user: admin, params: { userId: String(student._id) }, body: { values: { gpa: 3.7, gpaScale: 4, graduationYear: 2026 } } }, r200);
    assert.equal(r200.out.statusCode, 200);

    const updatedProfile = await Profile.findOne({ userId: student._id });
    assert.equal(updatedProfile.academicVerification.gpa.value, 3.7);
    assert.equal(updatedProfile.academicVerification.gpaScale.value, 4);
  });

  it('Paused document erasure does not record false failure attempts and activity/OD reject locked withdrawn documents with 409', async () => {
    const assetUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/certificates/${student._id}/proof-v14.pdf`;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || 'synthetic';
    if (!process.env.CLOUDINARY_CLOUD_NAME) process.env.CLOUDINARY_CLOUD_NAME = cloudName;
    const asset = await Asset.create({
      owner: student._id,
      url: assetUrl,
      providerId: '0123456789abcdef0123456789abcdef',
      publicId: `scholrmind/certificates/${student._id}/proof-v14.pdf`,
      cloud: cloudName,
    });
    const certId = new mongoose.Types.ObjectId();
    await Profile.updateOne(
      { userId: student._id },
      { $push: { certifications: { _id: certId, title: 'To Withdraw', credentialUrl: assetUrl, providerAssetId: asset.providerId } } }
    );

    delete process.env.DOCUMENT_ERASURE_ENABLED;
    const job = await withdrawDocument({ kind: 'certificate', documentId: certId, actor: student, reason: 'No longer needed' });
    await processDeletion(job._id);
    await processDueDeletions();

    const storedJob = await Deletion.findById(job._id);
    assert.equal(storedJob.status, 'paused');
    assert.equal(storedJob.attempts, 0);
    assert.ok(!storedJob.detail.includes('failed'));

    // Withdrawn file cannot be attached to new Activity or OD request (returns 409 cleanly, no DB record written)
    const rAct = makeRes();
    await createActivity({
      user: student,
      body: { title: 'Blocked Proof Activity', category: 'Technical', activityDate: '2026-06-01', proofUrl: assetUrl },
    }, rAct);
    assert.equal(rAct.out.statusCode, 409);
    assert.equal(await Activity.countDocuments({ title: 'Blocked Proof Activity' }), 0);

    const rOd = makeRes();
    await createOdRequest({
      user: otherStudent,
      body: { eventName: 'Blocked OD', eventDate: '2026-06-01', duration: '1 Day', proofUrl: assetUrl },
    }, rOd);
    assert.equal(rOd.out.statusCode, 409);
    assert.equal(await OdRequest.countDocuments({ eventName: 'Blocked OD' }), 0);
  });

  it('extractCertificate inside Mongo transaction reuses legacy certificate having only credentialUrl', async () => {
    const legacyUrl = `https://res.cloudinary.com/demo/image/upload/v1/scholrmind/certificates/${student._id}/legacy-cert.png`;
    const legacyId = new mongoose.Types.ObjectId();
    await Profile.updateOne(
      { userId: student._id },
      { $push: { certifications: { _id: legacyId, title: 'Old Cert', credentialUrl: legacyUrl } } }
    );
    documentBufferCache.set(student._id, legacyUrl, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: () => ({
        generateContent: async () => ({
          response: { text: () => JSON.stringify({ title: 'Verified Legacy Cert', issuedBy: 'Uni', confidence: 95 }) },
        }),
      }),
    }));

    const rExtract = makeRes();
    await extractCertificate({
      user: student,
      body: { fileUrl: legacyUrl, mimeType: 'image/png', certificationId: String(legacyId) },
    }, rExtract);
    assert.equal(rExtract.out.statusCode, 200);
    assert.equal(String(rExtract.out.body.certificate._id), String(legacyId));
  });

  it('Production TEST_EMAIL_FILTER excludes synthetic accounts while preserving real students and Needs Revision totals', async () => {
    await Activity.create([
      { userId: student._id, title: 'Real Needs Revision', category: 'Technical', activityDate: new Date('2026-05-01'), status: 'Needs Revision' },
      { userId: student._id, title: 'Real Approved', category: 'Technical', activityDate: new Date('2026-05-02'), status: 'Approved' },
      { userId: otherStudent._id, title: 'Synthetic Pending', category: 'Technical', activityDate: new Date('2026-05-03'), status: 'Pending' },
    ]);

    process.env.FORCE_TEST_EMAIL_FILTER = 'true';
    const rSys = makeRes();
    await getSystemAnalytics({ user: admin }, rSys);
    assert.equal(rSys.out.statusCode, 200);
    const sum = rSys.out.body.systemAnalytics.activitySummary;
    assert.equal(sum.Approved, 1);
    assert.equal(sum['Needs Revision'], 1);
    assert.equal(sum.Pending, 0, 'Synthetic e2e.probe user pending activity must be excluded under production filter');
    assert.equal(sum.Total, 2);
  });

  it('AI Coach fails over cleanly, persists valid multi-turn history, and leaves DB untouched on failed turns', async () => {
    let calls = 0;
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: ({ model }) => ({
        startChat: ({ history }) => ({
          sendMessage: async (text) => {
            calls++;
            if (calls === 1) throw new Error('503 Unavailable');
            if (text.includes('trigger failure')) throw new Error('429 RESOURCE_EXHAUSTED');
            return { response: { text: () => `(${model}|hist=${history.length}) Reply: ${text}` } };
          },
        }),
      }),
    }));

    const r1 = makeRes();
    await sendChatMessage({ user: student, body: { message: 'Tell me about Deloitte HCE' } }, r1);
    assert.equal(r1.out.statusCode, 200);
    const convId = r1.out.body.conversationId;

    const rFail = makeRes();
    await sendChatMessage({ user: student, body: { message: 'trigger failure turn', conversationId: convId } }, rFail);
    assert.equal(rFail.out.statusCode, 503);

    const thread = await AiChatHistory.findById(convId);
    assert.equal(thread.messages.length, 2, 'Failed second turn must not corrupt conversation history');
  });

  it('Direct HTTP placement submission enforces readiness threshold (<, ===, >), recalculation sync, and advisory policyVersion', async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = randomBytes(48).toString('hex');
    const token = jwt.sign({ _id: String(student._id), role: 'student' }, process.env.JWT_SECRET);

    const app = express();
    app.use(express.json());
    app.use('/api/opportunities', opportunityRoutes);
    app.use('/api/applications', applicationRoutes);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const authed = (urlPath, opts = {}) =>
      fetch(`${baseUrl}${urlPath}`, {
        ...opts,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });

    try {
      const prof = await Profile.findOneAndUpdate(
        { userId: student._id },
        { $set: { gpa: 9.0, gpaScale: 10, backlogs: 0, placementReadinessScore: 85 } },
        { new: true }
      );
      const resumeUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/resumes/${student._id}/readiness-test.pdf`;

      const dept = student.department || 'BT';
      const [opHigh, opExact, opBelowCutoff, opGated] = await Opportunity.create([
        {
          driveCode: 'READINESS-75',
          title: 'High Threshold Role',
          company: 'GateCorp High',
          type: 'Full-time',
          description: 'Threshold enforcement check',
          salaryPackage: 900000,
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { eligibleDepartments: [dept], minPlacementReadinessScore: 75 },
        },
        {
          driveCode: 'READINESS-EXACT',
          title: 'Exact Boundary Role',
          company: 'GateCorp Boundary',
          type: 'Full-time',
          description: 'Boundary equality check',
          salaryPackage: 700000,
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { eligibleDepartments: [dept], minPlacementReadinessScore: 37 },
        },
        {
          driveCode: 'READINESS-ABOVE',
          title: 'Above Threshold Role',
          company: 'GateCorp Above',
          type: 'Full-time',
          description: 'Above threshold check',
          salaryPackage: 650000,
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { eligibleDepartments: [dept], minPlacementReadinessScore: 25 },
        },
        {
          driveCode: 'GPA-GATED-8',
          title: 'Verified GPA Role',
          company: 'GateCorp GPA',
          type: 'Full-time',
          description: 'Advisory vs strict verification check',
          salaryPackage: 800000,
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { eligibleDepartments: [dept], minCGPA: 8.0, minPlacementReadinessScore: 25 },
        },
      ]);

      // 1. Before recalculation (seeded PRS=85 > 75): matching returns eligible=true for READINESS-75
      const matchBefore = await (await authed('/api/opportunities/matching')).json();
      assert.equal(matchBefore.opportunities.find((o) => o.driveCode === 'READINESS-75').isEligible, true);

      // 2. Real formula recalculation after uploading a 0-score sample certificate PDF drops PRS below 75
      const activeResume = await ResumeAnalysis.create({
        userId: student._id,
        fileUrl: resumeUrl,
        fileName: 'sample-cert.pdf',
        fileSize: 781,
        mimeType: 'application/pdf',
        analysisStatus: 'completed',
        isCurrent: true,
        sections: { hasSummary: false, hasEducation: false, hasExperience: false, hasProjects: false, hasSkills: false, hasContactInfo: false },
        qualitySignals: { hasQuantifiedItems: false, hasActionVerbs: false },
        fieldConfidence: { sections: 'HIGH', experience: 'HIGH', technicalSkills: 'HIGH', projects: 'HIGH', qualitySignals: 'HIGH' },
        experience: [],
        technicalSkills: [],
        projects: [],
      });
      const recalced = await recalculateAndSavePlacementScore(prof._id, 'v14 downward readiness regression test');
      const recomputedScore = recalced.placementReadinessScore;
      assert.ok(recomputedScore < 75 && recomputedScore >= 25, `Expected recomputed score in [25, 75), got ${recomputedScore}`);

      // Sync exact boundary drive threshold dynamically to equal recomputedScore so === and > boundaries test against formula output
      await Opportunity.updateOne({ _id: opExact._id }, { $set: { 'eligibility.minPlacementReadinessScore': recomputedScore } });
      await Opportunity.updateOne({ _id: opBelowCutoff._id }, { $set: { 'eligibility.minPlacementReadinessScore': recomputedScore - 1 } });

      // Matching now marks strictly-below READINESS-75 ineligible, while equal & above-threshold drives are eligible
      const matchAfter = await (await authed('/api/opportunities/matching')).json();
      const after75 = matchAfter.opportunities.find((o) => o.driveCode === 'READINESS-75');
      const afterExact = matchAfter.opportunities.find((o) => o.driveCode === 'READINESS-EXACT');
      const afterAbove = matchAfter.opportunities.find((o) => o.driveCode === 'READINESS-ABOVE');
      assert.equal(after75.isEligible, false);
      assert.match(after75.ineligibilityReason, /below required 75/);
      assert.equal(afterExact.isEligible, true);
      assert.equal(afterAbove.isEligible, true);

      // 3. Direct HTTP POST cannot bypass READINESS-75 check
      const resBelow = await authed(`/api/applications/opportunity/${opHigh._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resBelow.status, 400);
      assert.equal(await Application.countDocuments({ opportunityId: opHigh._id, studentId: student._id }), 0);

      // 4. Direct HTTP POST accepts exact boundary (score === minPlacementReadinessScore) and strictly above (score > minPlacementReadinessScore)
      const resExact = await authed(`/api/applications/opportunity/${opExact._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resExact.status, 201);
      const exactBody = await resExact.json();
      assert.equal(exactBody.application.eligibilitySnapshot.placementReadinessScore, recomputedScore);

      const resAbove = await authed(`/api/applications/opportunity/${opBelowCutoff._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resAbove.status, 201);

      // 5. Upward recalculation (adding real resume evidence >= 75) restores eligibility on READINESS-75
      await ResumeAnalysis.updateOne(
        { _id: activeResume._id },
        {
          $set: {
            sections: { hasSummary: true, hasEducation: true, hasExperience: true, hasProjects: true, hasSkills: true, hasContactInfo: true },
            qualitySignals: { hasQuantifiedItems: true, hasActionVerbs: true },
            experience: [{ role: 'Intern', company: 'Tech', durationMonths: 75, isTechnical: true }],
            technicalSkills: ['JS', 'TS', 'React', 'Node', 'MongoDB', 'SQL', 'Docker', 'AWS', 'Git', 'Python'],
            projects: [{ title: 'P1', techStack: ['React'], hasQuantifiedImpact: true }],
          },
        }
      );
      const upwardRecalc = await recalculateAndSavePlacementScore(prof._id, 'v14 upward readiness recovery test');
      assert.ok(upwardRecalc.placementReadinessScore >= 75, `Expected upward score >= 75, got ${upwardRecalc.placementReadinessScore}`);
      const matchUpward = await (await authed('/api/opportunities/matching')).json();
      assert.equal(matchUpward.opportunities.find((o) => o.driveCode === 'READINESS-75').isEligible, true);
      const resUpward = await authed(`/api/applications/opportunity/${opHigh._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resUpward.status, 201);

      // 6. Strict vs Advisory rollout for unverified GPA-gated drive (student.gpa=9.0 >= 8.0, but academicVerification unverified)
      delete process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
      const resStrictGpa = await authed(`/api/applications/opportunity/${opGated._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resStrictGpa.status, 400);
      assert.equal((await resStrictGpa.json()).code, 'VERIFICATION_REQUIRED');

      process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = 'advisory';
      const matchAdv = await (await authed('/api/opportunities/matching')).json();
      const gatedMatch = matchAdv.opportunities.find((o) => o.driveCode === 'GPA-GATED-8');
      assert.equal(gatedMatch.isEligible, true);
      assert.equal(gatedMatch.advisoryVerificationPending, true);

      const resAdvGpa = await authed(`/api/applications/opportunity/${opGated._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ resumeUrl }),
      });
      assert.equal(resAdvGpa.status, 201);
      const advAppBody = await resAdvGpa.json();
      assert.equal(advAppBody.application.eligibilitySnapshot.policyVersion, 1, 'Advisory unverified submission must flag policyVersion 1 for review');
    } finally {
      delete process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      else delete process.env.JWT_SECRET;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('Direct HTTP scholarship matching & submission enforces strict GPA verification, preserves scales, allows non-GPA scholarships unverified, and flags historical records', async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = randomBytes(48).toString('hex');
    const studentToken = jwt.sign({ _id: String(student._id), role: 'student' }, process.env.JWT_SECRET);
    const otherToken = jwt.sign({ _id: String(otherStudent._id), role: 'student' }, process.env.JWT_SECRET);
    const adminToken = jwt.sign({ _id: String(admin._id), role: 'admin' }, process.env.JWT_SECRET);

    const app = express();
    app.use(express.json());
    app.use('/api/scholarships', scholarshipRoutes);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const authed = (token, urlPath, opts = {}) =>
      fetch(`${baseUrl}${urlPath}`, {
        ...opts,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
      });

    let schTenPt = null;
    let schScaled = null;
    let schOpen = null;
    try {
      const depts = Array.from(new Set([student.department || 'BT', otherStudent.department || 'BT']));
      [schTenPt, schScaled, schOpen] = await Scholarship.create([
        {
          title: 'V14 Strict 10-pt Scholarship',
          provider: 'QA Foundation',
          amount: 50000,
          description: 'Strict verified GPA check',
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: 7.5, gpaScale: 10, eligibleDepartments: depts, minAchievementPoints: 0 },
        },
        {
          title: 'V14 Multi-Scale Scholarship',
          provider: 'QA Foundation',
          amount: 40000,
          description: 'Explicit 4-point threshold scholarship',
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: 7.5, gpaScale: 10, gpaThresholds: [{ scale: 4, minimum: 3.5 }], eligibleDepartments: depts, minAchievementPoints: 0 },
        },
        {
          title: 'V14 Open Non-GPA Scholarship',
          provider: 'QA Foundation',
          amount: 15000,
          description: 'Zero minCGPA needs-based scholarship',
          deadline: new Date(Date.now() + 7 * 86400000),
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: 0, eligibleDepartments: depts, minAchievementPoints: 0 },
        },
      ]);

      // 1. Unverified 10-pt student blocked on minCGPA > 0 (matching & apply) yet allowed on minCGPA === 0
      await Profile.findOneAndUpdate(
        { userId: student._id },
        { $set: { gpa: 8.8, gpaScale: 10, academicVerification: {} } },
        { upsert: true }
      );
      const mUnver = await (await authed(studentToken, '/api/scholarships/matching?annualIncome=200000')).json();
      const sGatedUnver = mUnver.scholarships.find((item) => String(item._id) === String(schTenPt._id));
      const sOpenUnver = mUnver.scholarships.find((item) => String(item._id) === String(schOpen._id));
      assert.equal(sGatedUnver.isEligible, false);
      assert.equal(sGatedUnver.eligibilityCode, 'VERIFICATION_REQUIRED');
      assert.deepEqual(sGatedUnver.pendingVerificationFields, ['gpa', 'gpaScale']);
      assert.equal(sOpenUnver.isEligible, true);

      const applyUnver = await authed(studentToken, `/api/scholarships/${schTenPt._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ annualIncome: 200000 }),
      });
      assert.equal(applyUnver.status, 400);
      assert.equal((await applyUnver.json()).code, 'VERIFICATION_REQUIRED');
      assert.equal(await ScholarshipApplication.countDocuments({ scholarshipId: schTenPt._id }), 0);

      const applyOpen = await authed(studentToken, `/api/scholarships/${schOpen._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ annualIncome: 200000 }),
      });
      assert.equal(applyOpen.status, 201);

      // 2. Verified 4.0-scale student rejected on 10-pt-only scholarship (GPA_EQUIVALENCE_REVIEW),
      //    yet accepted on explicit 4.0-threshold scholarship preserving gpaScale: 4
      const verifiedAt = new Date();
      await Profile.findOneAndUpdate(
        { userId: student._id },
        {
          $set: {
            gpa: 3.9,
            gpaScale: 4,
            academicVerification: {
              gpa: { value: 3.9, verifiedBy: admin._id, verifiedAt },
              gpaScale: { value: 4, verifiedBy: admin._id, verifiedAt },
            },
          },
        },
        { upsert: true }
      );
      const m4 = await (await authed(studentToken, '/api/scholarships/matching?annualIncome=200000')).json();
      const s4Ten = m4.scholarships.find((item) => String(item._id) === String(schTenPt._id));
      const s4Scaled = m4.scholarships.find((item) => String(item._id) === String(schScaled._id));
      assert.equal(s4Ten.isEligible, false);
      assert.equal(s4Ten.eligibilityCode, 'GPA_EQUIVALENCE_REVIEW');
      assert.equal(s4Scaled.isEligible, true);

      const apply4Ten = await authed(studentToken, `/api/scholarships/${schTenPt._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ annualIncome: 200000 }),
      });
      assert.equal(apply4Ten.status, 400);
      assert.equal((await apply4Ten.json()).code, 'GPA_EQUIVALENCE_REVIEW');

      const apply4Scaled = await authed(studentToken, `/api/scholarships/${schScaled._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ annualIncome: 200000 }),
      });
      assert.equal(apply4Scaled.status, 201);
      const scaledBody = await apply4Scaled.json();
      assert.equal(scaledBody.application.eligibilitySnapshot.cgpa, 3.9);
      assert.equal(scaledBody.application.eligibilitySnapshot.gpaScale, 4);
      assert.equal(scaledBody.application.eligibilitySnapshot.policyVersion, 2);

      // 3. Verified 10-point student passes strict check + stores gpaScale: 10 & policyVersion: 2
      await Profile.findOneAndUpdate(
        { userId: otherStudent._id },
        {
          $set: {
            gpa: 8.8,
            gpaScale: 10,
            academicVerification: {
              gpa: { value: 8.8, verifiedBy: admin._id, verifiedAt },
              gpaScale: { value: 10, verifiedBy: admin._id, verifiedAt },
            },
          },
        },
        { upsert: true }
      );
      const applyVer = await authed(otherToken, `/api/scholarships/${schTenPt._id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ annualIncome: 200000 }),
      });
      assert.equal(applyVer.status, 201);
      const verBody = await applyVer.json();
      assert.equal(verBody.application.eligibilitySnapshot.gpaScale, 10);
      assert.equal(verBody.application.eligibilitySnapshot.policyVersion, 2);

      // 4. Historical records (policyVersion missing / 1) remain preserved & flagged eligibilityReviewRequired: true
      await ScholarshipApplication.create({
        scholarshipId: schTenPt._id,
        studentId: student._id,
        status: 'Applied',
        eligibilitySnapshot: {
          cgpa: 8.4,
          gpaScale: 10,
          department: student.department || 'BT',
          achievementPoints: 0,
          annualIncome: 150000,
          policyVersion: 1,
        },
      });
      const adminList = await (await authed(adminToken, `/api/scholarships/scholarship/${schTenPt._id}`)).json();
      assert.equal(adminList.applications.length, 2);
      const historicalApp = adminList.applications.find((a) => String(a.studentId?._id) === String(student._id));
      const verifiedApp = adminList.applications.find((a) => String(a.studentId?._id) === String(otherStudent._id));
      assert.equal(historicalApp.status, 'Applied');
      assert.equal(historicalApp.eligibilityReviewRequired, true);
      assert.equal(verifiedApp.eligibilityReviewRequired, false);

      const studentHist = await (await authed(studentToken, '/api/scholarships/my')).json();
      const myHistLegacy = studentHist.applications.find((h) => String(h.scholarshipId?._id) === String(schTenPt._id));
      assert.equal(myHistLegacy.eligibilityReviewRequired, true);
    } finally {
      const schIds = [schTenPt?._id, schScaled?._id, schOpen?._id].filter(Boolean);
      if (schIds.length) {
        await ScholarshipApplication.deleteMany({ scholarshipId: { $in: schIds } });
        await Scholarship.deleteMany({ _id: { $in: schIds } });
      }
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      else delete process.env.JWT_SECRET;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('Staging acceptance academic lifecycle: unverified rejection (0 apps), open drive preserved, advisor verify permits apply, attested edit invalidates cleanly, and repeat runner prep resets verified state', async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = randomBytes(48).toString('hex');
    const studentToken = jwt.sign({ _id: String(otherStudent._id), role: 'student' }, process.env.JWT_SECRET);
    const advisorToken = jwt.sign({ _id: String(faculty._id), role: 'faculty' }, process.env.JWT_SECRET);
    const adminToken = jwt.sign({ _id: String(admin._id), role: 'admin' }, process.env.JWT_SECRET);

    const app = express();
    app.use(express.json());
    app.use('/api/profile', profileRoutes);
    app.use('/api/opportunities', opportunityRoutes);
    app.use('/api/applications', applicationRoutes);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const callApi = async (pathname, { method = 'GET', token, body } = {}) => {
      const res = await fetch(`${baseUrl}/api${pathname}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      return { method, pathname, status: res.status, ok: res.ok, requestId: null, json };
    };

    const acadPayload = { gpa: 8.8, gpaScale: 10, graduationYear: 2027, attendanceOverall: 92 };
    let opRestricted = null;
    let opOpen = null;
    let opPostEdit = null;
    let asset = null;
    try {
      delete process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
      const resumeUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind-staging/resumes/${otherStudent._id}/qa-verify.pdf`;
      asset = await Asset.create({
        owner: otherStudent._id,
        url: resumeUrl,
        providerId: 'fedcba9876543210fedcba9876543210',
        publicId: `scholrmind-staging/resumes/${otherStudent._id}/qa-verify.pdf`,
        cloud: process.env.CLOUDINARY_CLOUD_NAME || 'synthetic',
      });

      // Seed prior-run verified state matching exact staging precondition (no `.status` field in academicVerification)
      const verifiedAt = new Date();
      await Profile.findOneAndUpdate(
        { userId: otherStudent._id },
        {
          $set: {
            ...acadPayload,
            academicVerification: Object.fromEntries(
              Object.entries(acadPayload).map(([k, v]) => [k, { value: v, verifiedBy: faculty._id, verifiedAt }])
            ),
          },
        },
        { upsert: true }
      );

      // 1. Runner precondition helper resets prior verified values without direct DB writes
      const prep1 = await prepareUnverifiedAcademicState({
        requestFn: callApi,
        studentId: otherStudent._id,
        adminToken,
        studentToken,
        targetValues: acadPayload,
      });
      for (const f of ['gpa', 'graduationYear', 'attendanceOverall']) {
        assert.equal(isProfileFieldVerified(prep1, f), false);
      }

      const deadline = new Date(Date.now() + 7 * 86400000);
      [opRestricted, opOpen, opPostEdit] = await Opportunity.create([
        {
          driveCode: 'V14-STG-RESTRICTED',
          title: 'Strict Verified Drive',
          company: 'GateCorp Restricted',
          type: 'Full-time',
          description: 'Requires verified academics',
          deadline,
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: 7.5, eligibleDepartments: ['CSE'], minSemester: 5, passingYear: 2027, maxActiveBacklogs: 2 },
        },
        {
          driveCode: 'V14-STG-OPEN',
          title: 'Open Unrestricted Drive',
          company: 'OpenCorp Unrestricted',
          type: 'Internship',
          description: 'No verification-restricted criteria',
          deadline,
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: null, eligibleDepartments: ['CSE'], minSemester: 5, passingYear: null, minAttendance: null, maxActiveBacklogs: 2 },
        },
        {
          driveCode: 'V14-STG-POST-EDIT',
          title: 'Post-Edit Invalidation Drive',
          company: 'GateCorp Edit',
          type: 'Full-time',
          description: 'Rejects student once attested GPA is edited',
          deadline,
          status: 'Published',
          postedBy: admin._id,
          eligibility: { minCGPA: 7.5, eligibleDepartments: ['CSE'], minSemester: 5, passingYear: 2027, maxActiveBacklogs: 2 },
        },
      ]);

      // 2. Unverified student is rejected on restricted drive (0 apps created) while open drive succeeds (201)
      const matchUnver = await callApi('/opportunities/matching', { token: studentToken });
      assert.equal(matchUnver.json.opportunities.find((o) => String(o._id) === String(opRestricted._id)).isEligible, false);
      assert.equal(matchUnver.json.opportunities.find((o) => String(o._id) === String(opOpen._id)).isEligible, true);

      const rejApply = await callApi(`/applications/opportunity/${opRestricted._id}/apply`, {
        method: 'POST',
        token: studentToken,
        body: { resumeUrl },
      });
      assert.equal(rejApply.status, 400);
      assert.equal(rejApply.json.code, 'VERIFICATION_REQUIRED');
      assert.equal(await Application.countDocuments({ opportunityId: opRestricted._id, studentId: otherStudent._id }), 0);

      const openApply = await callApi(`/applications/opportunity/${opOpen._id}/apply`, {
        method: 'POST',
        token: studentToken,
        body: { resumeUrl },
      });
      assert.equal(openApply.status, 201);
      assert.equal(openApply.json.application.eligibilitySnapshot.policyVersion, 2);

      // 3. Assigned advisor verification permits the exact same restricted drive
      const verifyRes = await callApi(`/profile/${otherStudent._id}/academic-verification`, {
        method: 'PUT',
        token: advisorToken,
        body: { values: acadPayload },
      });
      assert.equal(verifyRes.status, 200);
      const verifiedMe = await callApi('/profile/me', { token: studentToken });
      for (const f of ['gpa', 'gpaScale', 'graduationYear', 'attendanceOverall']) {
        assert.equal(isProfileFieldVerified(verifiedMe.json.profile, f), true);
      }

      const accApply = await callApi(`/applications/opportunity/${opRestricted._id}/apply`, {
        method: 'POST',
        token: studentToken,
        body: { resumeUrl },
      });
      assert.equal(accApply.status, 201);
      assert.equal(accApply.json.application.eligibilitySnapshot.policyVersion, 2);

      // 4. Editing an attested value invalidates ONLY that field and blocks subsequent restricted apply
      const editGpaRes = await callApi('/profile/me', {
        method: 'PUT',
        token: studentToken,
        body: { gpa: 8.7 },
      });
      assert.equal(editGpaRes.status, 200);
      assert.equal(isProfileFieldVerified(editGpaRes.json.profile, 'gpa'), false);
      assert.equal(isProfileFieldVerified(editGpaRes.json.profile, 'graduationYear'), true);

      const postEditApply = await callApi(`/applications/opportunity/${opPostEdit._id}/apply`, {
        method: 'POST',
        token: studentToken,
        body: { resumeUrl },
      });
      assert.equal(postEditApply.status, 400);
      assert.equal(postEditApply.json.code, 'VERIFICATION_REQUIRED');
      assert.equal(await Application.countDocuments({ opportunityId: opPostEdit._id, studentId: otherStudent._id }), 0);

      // 5. Re-verify then invoke prepareUnverifiedAcademicState a second time to verify repeatability across back-to-back runs
      assert.equal((await callApi('/profile/me', { method: 'PUT', token: studentToken, body: acadPayload })).status, 200);
      assert.equal((await callApi(`/profile/${otherStudent._id}/academic-verification`, {
        method: 'PUT',
        token: advisorToken,
        body: { values: acadPayload },
      })).status, 200);
      const prep2 = await prepareUnverifiedAcademicState({
        requestFn: callApi,
        studentId: otherStudent._id,
        adminToken,
        studentToken,
        targetValues: acadPayload,
      });
      for (const f of ['gpa', 'graduationYear', 'attendanceOverall']) {
        assert.equal(isProfileFieldVerified(prep2, f), false);
      }
    } finally {
      const oppIds = [opRestricted?._id, opOpen?._id, opPostEdit?._id].filter(Boolean);
      if (oppIds.length) {
        await Application.deleteMany({ opportunityId: { $in: oppIds } });
        await Opportunity.deleteMany({ _id: { $in: oppIds } });
      }
      if (asset?._id) await Asset.deleteOne({ _id: asset._id });
      await Profile.deleteOne({ userId: otherStudent._id });
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      else delete process.env.JWT_SECRET;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('Password reset flow rejects corrupted CSI tokens with diagnostics, resets via clean extracted token, blocks reuse, and restores original password', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
    const prevJwt = process.env.JWT_SECRET;
    const prevResend = process.env.RESEND_API_KEY;
    const prevAllowlist = process.env.EMAIL_ALLOWED_RECIPIENTS;
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'v14_integration_reset_secret_1234567890';
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_ALLOWED_RECIPIENTS;

    const testEmail = `v14.reset.int.${Date.now()}@example.test`;
    const expectedPass = 'ExpectedQaPass#2026!';
    const tempRotatedPass = `QaReset#${Date.now()}x!`;
    let createdUser = null;

    const callAuth = async (pathname, body) => {
      const res = await fetch(`${baseUrl}/auth${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };

    try {
      createdUser = await User.create({
        name: 'Reset Flow Student',
        email: testEmail,
        password: expectedPass,
        role: 'student',
        studentId: `RST-${Date.now()}`,
        department: 'CSE',
        semester: 6,
        verified: true,
        isActive: true,
      });

      // 1. Trigger forgot-password -> creates 64-hex hashed resetPasswordToken in Mongo
      const fp1 = await callAuth('/forgot-password', { email: testEmail, portalRole: 'student' });
      assert.equal(fp1.status, 200);
      const afterFp1 = await User.findById(createdUser._id).select('+resetPasswordToken +resetPasswordExpires');
      assert.match(afterFp1.resetPasswordToken || '', /^[0-9a-f]{64}$/);
      assert.ok(afterFp1.resetPasswordExpires > new Date());

      // Set known synthetic raw token for HTTP verification while keeping hashing contract identical
      const rawToken1 = crypto.randomBytes(32).toString('hex');
      const hashToken1 = crypto.createHash('sha256').update(rawToken1).digest('hex');
      await User.findByIdAndUpdate(createdUser._id, {
        $set: { resetPasswordToken: hashToken1, resetPasswordExpires: new Date(Date.now() + 15 * 60_000) },
      });

      // 2. Submitting an uncleaned bracketed-paste token fails HTTP 400 safely
      const dirtyAttempt = await callAuth('/reset-password', { token: `${rawToken1}[201~`, password: tempRotatedPass });
      assert.equal(dirtyAttempt.status, 400);

      // 3. Parsing bracketed-paste URL via runner parser extracts clean 64-hex token and resets password -> 200
      const parser = createHiddenInputParser();
      consumeHiddenInputChunk(parser, `\u001b[200~https://scholr-board-staging.vercel.app/reset-password?token=\r\n${rawToken1}\u001b[201~\r`);
      const extracted1 = extractResetToken(parser.value);
      assert.equal(extracted1, rawToken1);

      const okReset1 = await callAuth('/reset-password', { token: extracted1, password: tempRotatedPass });
      assert.equal(okReset1.status, 200);
      assert.equal(okReset1.json.success, true);

      // 4. Old password rejected (401), new password accepted (200), token reuse rejected (400)
      const oldRejected = await callAuth('/login', { email: testEmail, password: expectedPass, portalRole: 'student' });
      assert.equal(oldRejected.status, 401);
      const newAccepted = await callAuth('/login', { email: testEmail, password: tempRotatedPass, portalRole: 'student' });
      assert.equal(newAccepted.status, 200);
      assert.ok(Boolean(newAccepted.json.token));
      const reuse1 = await callAuth('/reset-password', { token: extracted1, password: 'AnotherPassword123!' });
      assert.equal(reuse1.status, 400);

      // 5. Supported restoration via second forgot-password -> reset-password -> verify temp 401 & expected 200
      const fp2 = await callAuth('/forgot-password', { email: testEmail, portalRole: 'student' });
      assert.equal(fp2.status, 200);
      const rawToken2 = crypto.randomBytes(32).toString('hex');
      const hashToken2 = crypto.createHash('sha256').update(rawToken2).digest('hex');
      await User.findByIdAndUpdate(createdUser._id, {
        $set: { resetPasswordToken: hashToken2, resetPasswordExpires: new Date(Date.now() + 15 * 60_000) },
      });

      const okRestore = await callAuth('/reset-password', { token: rawToken2, password: expectedPass });
      assert.equal(okRestore.status, 200);
      const tempRejected = await callAuth('/login', { email: testEmail, password: tempRotatedPass, portalRole: 'student' });
      assert.equal(tempRejected.status, 401);
      const restoredAccepted = await callAuth('/login', { email: testEmail, password: expectedPass, portalRole: 'student' });
      assert.equal(restoredAccepted.status, 200);
      const reuseRestore = await callAuth('/reset-password', { token: rawToken2, password: 'YetAnotherPassword123!' });
      assert.equal(reuseRestore.status, 400);
    } finally {
      if (createdUser?._id) await User.deleteOne({ _id: createdUser._id });
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      else delete process.env.JWT_SECRET;
      if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
      if (prevAllowlist !== undefined) process.env.EMAIL_ALLOWED_RECIPIENTS = prevAllowlist;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
