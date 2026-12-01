import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Activity from '../../models/Activity.js';
import mongoose from 'mongoose';
import OdRequest from '../../models/OdRequest.js';
import Profile from '../../models/Profile.js';
import User from '../../models/User.js';
import AiChatHistory from '../../models/AiChatHistory.js';
import ScholarshipApplication from '../../models/ScholarshipApplication.js';
import Asset from '../../models/DocumentAsset.js';
import Deletion from '../../models/DocumentDeletion.js';
import { createActivity, updateActivity } from '../../controllers/activityController.js';
import { createOdRequest, updateOdRequest } from '../../controllers/odController.js';
import { verifyAcademics } from '../../controllers/profileController.js';
import { getScholarshipApplications } from '../../controllers/scholarshipController.js';
import { academicEligibility } from '../../services/academicPolicy.js';
import { evaluatePlacementEligibility, evaluateScholarshipEligibility } from '../../services/eligibilityService.js';
import { validateGeminiModels } from '../../config/env.js';
import { DEFAULT_GEMINI_FALLBACK_MODELS } from '../../config/geminiModels.js';
import { processDeletion, processDueDeletions } from '../../services/documentDeletion.js';
import { setGeminiClientFactoryForTest, extractCertificate, sendChatMessage } from '../../controllers/aiController.js';
import { documentBufferCache } from '../../utils/documentBufferCache.js';
import { documentPublicId } from '../../services/documentAssets.js';
import {
  extractDocumentOwnerId,
  getCloudinaryFolderRoot,
  matchCloudinaryDocumentPath,
} from '../../utils/cloudinaryHelper.js';
import {
  filterAllowedEmailRecipients,
  sendEmail,
  sendPasswordResetEmail,
} from '../../services/emailService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(j) { out.body = j; return this; },
  };
};

describe('V14 Code-Review Findings A–H Verification', () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origEnforce = process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
  const origErasure = process.env.DOCUMENT_ERASURE_ENABLED;
  const origUserFindById = User.findById;
  const origStartSession = mongoose.startSession;
  const origProfileUpdateOne = Profile.updateOne;
  const origProfileFindOne = Profile.findOne;
  const origProfileFindOneAndUpdate = Profile.findOneAndUpdate;
  const origActivityCreate = Activity.create;
  const origActivityFindOne = Activity.findOne;
  const origOdCreate = OdRequest.create;
  const origOdFindOne = OdRequest.findOne;
  const origScholarshipAppFind = ScholarshipApplication.find;
  const origDeletionFindOne = Deletion.findOne;
  const origDeletionUpdateOne = Deletion.updateOne;
  const origDeletionFind = Deletion.find;
  const origAssetFindById = Asset.findById;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
    delete process.env.DOCUMENT_ERASURE_ENABLED;
  });

  afterEach(() => {
    User.findById = origUserFindById;
    mongoose.startSession = origStartSession;
    Profile.updateOne = origProfileUpdateOne;
    Profile.findOne = origProfileFindOne;
    Profile.findOneAndUpdate = origProfileFindOneAndUpdate;
    Activity.create = origActivityCreate;
    Activity.findOne = origActivityFindOne;
    OdRequest.create = origOdCreate;
    OdRequest.findOne = origOdFindOne;
    ScholarshipApplication.find = origScholarshipAppFind;
    Deletion.findOne = origDeletionFindOne;
    Deletion.updateOne = origDeletionUpdateOne;
    Deletion.find = origDeletionFind;
    Asset.findById = origAssetFindById;
    setGeminiClientFactoryForTest(null);
    documentBufferCache.clear();
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv; else delete process.env.NODE_ENV;
    if (origEnforce !== undefined) process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = origEnforce; else delete process.env.ACADEMIC_VERIFICATION_ENFORCEMENT;
    if (origErasure !== undefined) process.env.DOCUMENT_ERASURE_ENABLED = origErasure; else delete process.env.DOCUMENT_ERASURE_ENABLED;
  });

  it('Finding 7H: verifyAcademics returns 404 for admin missing student, 403 for unauthorized faculty/coordinator, 400 on missing req.body', async () => {
    User.findById = () => ({ select: async () => null });
    const adminMissingRes = makeRes();
    await verifyAcademics({ user: { _id: 'adm1', role: 'admin' }, params: { userId: '507f1f77bcf86cd799439011' }, body: undefined }, adminMissingRes);
    assert.equal(adminMissingRes.out.statusCode, 404);

    const coordRes = makeRes();
    await verifyAcademics({ user: { _id: 'fac1', role: 'faculty', facultyLevel: 'coordinator' }, params: { userId: '507f1f77bcf86cd799439011' }, body: {} }, coordRes);
    assert.equal(coordRes.out.statusCode, 403);

    User.findById = () => ({ select: async () => ({ _id: 'stu1', role: 'student', advisorId: 'otherFac' }) });
    const unassignedFacRes = makeRes();
    await verifyAcademics({ user: { _id: 'fac2', role: 'faculty', facultyLevel: 'faculty' }, params: { userId: 'stu1' }, body: { values: { gpa: 8.5 } } }, unassignedFacRes);
    assert.equal(unassignedFacRes.out.statusCode, 403);

    const noBodyRes = makeRes();
    await verifyAcademics({ user: { _id: 'adm1', role: 'admin' }, params: { userId: 'stu1' }, body: undefined }, noBodyRes);
    assert.equal(noBodyRes.out.statusCode, 400);
  });

  it('Finding 7A: academicEligibility enforces verification by default and supports two-stage advisory rollout', () => {
    const profile = { graduationYear: 2026, gpa: 8.2, gpaScale: 10, attendanceOverall: 85 };
    const rules = { minCGPA: 7.5, passingYear: 2026, minAttendance: 75 };

    const strict = academicEligibility(profile, rules);
    assert.equal(strict.eligible, false);
    assert.equal(strict.code, 'VERIFICATION_REQUIRED');

    process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = 'advisory';
    const advisory = academicEligibility(profile, rules);
    assert.equal(advisory.eligible, true);
    assert.equal(advisory.advisoryVerificationPending, true);
    assert.ok(advisory.pendingVerificationFields.includes('gpa'));

    // Even in advisory mode, genuine numeric/scale/year mismatches must fail closed
    const badScale = academicEligibility({ ...profile, gpa: 3.5, gpaScale: 4 }, rules);
    assert.equal(badScale.eligible, false);
    assert.equal(badScale.code, 'GPA_EQUIVALENCE_REVIEW');
  });

  it('Finding 7C: createActivity, updateActivity, createOdRequest, updateOdRequest preserve 409/400 statusCode instead of returning 500', async () => {
    mongoose.startSession = async () => ({
      withTransaction: async (fn) => fn(null),
      endSession: async () => {},
    });
    const conflictErr = Object.assign(new Error('Document was withdrawn'), { statusCode: 409 });
    Activity.create = async () => { throw conflictErr; };
    const r1 = makeRes();
    await createActivity({ user: { _id: 'u1' }, body: { title: 'Workshop', category: 'technical', activityDate: '2026-05-01' } }, r1);
    assert.equal(r1.out.statusCode, 409);

    Activity.findOne = async () => ({
      _id: 'act1',
      userId: { toString: () => 'u1' },
      status: 'Pending',
      isArchived: false,
      save: async () => { throw conflictErr; },
    });
    const r2 = makeRes();
    await updateActivity({ user: { _id: 'u1' }, params: { id: 'act1' }, body: { title: 'Updated' } }, r2);
    assert.equal(r2.out.statusCode, 409);

    User.findById = async () => ({ _id: 'u1', role: 'student', advisorId: 'adv1' });
    OdRequest.create = async () => { throw conflictErr; };
    const r3 = makeRes();
    await createOdRequest({ user: { _id: 'u1' }, body: { eventName: 'Hackathon', eventDate: '2026-05-01', duration: '1 Day' } }, r3);
    assert.equal(r3.out.statusCode, 409);

    OdRequest.findOne = async () => ({
      _id: 'od1',
      studentId: { toString: () => 'u1' },
      status: 'Pending',
      save: async () => { throw conflictErr; },
    });
    const r4 = makeRes();
    await updateOdRequest({ user: { _id: 'u1' }, params: { id: 'od1' }, body: { eventName: 'Updated' } }, r4);
    assert.equal(r4.out.statusCode, 409);
  });

  it('Finding 7D: extractCertificate matches legacy credentialUrl records without sourceFileUrl', async () => {
    const userId = '507f1f77bcf86cd799439034';
    const fileUrl = `https://res.cloudinary.com/demo/image/upload/v1/scholrmind/certificates/${userId}/legacy.png`;
    documentBufferCache.set(userId, fileUrl, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');

    let processingFilter = null;
    let finalFilter = null;
    Profile.findOne = Object.assign(() => ({
      select: async () => ({
        certifications: [{ _id: '507f1f77bcf86cd799439099', credentialUrl: fileUrl }],
      }),
    }), { mock: true });
    Profile.updateOne = Object.assign(async (filter) => {
      processingFilter = filter;
      return { modifiedCount: 1 };
    }, { mock: true });
    Profile.findOneAndUpdate = Object.assign(async (filter, update) => {
      finalFilter = filter;
      return {
        certifications: [{ _id: '507f1f77bcf86cd799439099', title: update.$set['certifications.$.title'], sourceFileUrl: fileUrl }],
      };
    }, { mock: true });
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: () => ({
        generateContent: async () => ({
          response: {
            text: () => JSON.stringify({ title: 'Legacy Cloud Cert', issuedBy: 'Cloud', confidence: 91 }),
          },
        }),
      }),
    }));

    const res = makeRes();
    await extractCertificate({ user: { _id: userId }, body: { fileUrl, mimeType: 'image/png' } }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.certificate._id, '507f1f77bcf86cd799439099');
    assert.equal(String(processingFilter.certifications.$elemMatch._id), '507f1f77bcf86cd799439099');
    assert.equal(String(finalFilter['certifications._id']), '507f1f77bcf86cd799439099');
  });

  it('Finding 7E: check-sensitive-files.py detects real credential patterns without false positives', () => {
    const pyScript = path.join(repoRoot, 'testing/scripts/check-sensitive-files.py');
    const pythonCmd = fs.existsSync('C:\\Users\\Sbhav\\anaconda3\\python.exe')
      ? 'C:\\Users\\Sbhav\\anaconda3\\python.exe'
      : 'python';
    const probe = [
      'import importlib.util',
      `spec = importlib.util.spec_from_file_location("csf", r"${pyScript}")`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'mongo_sample = b"mongodb+srv://alice:" + b"secret123@cluster0.abcde." + b"mongodb.net/test"',
      'pk_sample = b"-----BEGIN RSA PRIVATE " + b"KEY-----\\n" + b"MIIEowIBAAKCAQEA0123456789abcdef0123456789abcdef"',
      'gh_sample = b"token=" + b"ghp_" + b"0123456789abcdefghijklmnopqrstuvwxyz"',
      'goog_sample = b"key=" + b"AIza" + b"SyDummyGoogleKey0123456789abcdefghi"',
      'assert "MongoDB credential" in mod.find_credential_categories(mongo_sample)',
      'assert "private key" in mod.find_credential_categories(pk_sample)',
      'assert "GitHub token" in mod.find_credential_categories(gh_sample)',
      'assert "Google API key" in mod.find_credential_categories(goog_sample)',
      'assert mod.find_credential_categories(b"https://example.org/docs?q=safe") == []',
      'print("PY_SCANNER_OK")',
    ].join('\n');
    const out = execFileSync(pythonCmd, ['-c', probe], { encoding: 'utf8' });
    assert.ok(out.includes('PY_SCANNER_OK'));
  });

  it('Finding 7F: getScholarshipApplications sets eligibilityReviewRequired from policyVersion === 2', async () => {
    ScholarshipApplication.find = () => ({
      populate: () => ({
        sort: async () => [
          { _id: 'a1', eligibilitySnapshot: { cgpa: 8 }, toObject() { return { _id: 'a1', eligibilitySnapshot: { cgpa: 8 } }; } },
          { _id: 'a2', eligibilitySnapshot: { cgpa: 8, policyVersion: 2 }, toObject() { return { _id: 'a2', eligibilitySnapshot: { cgpa: 8, policyVersion: 2 } }; } },
        ],
      }),
    });
    const res = makeRes();
    await getScholarshipApplications({ params: { id: 'sch1' }, query: {} }, res);
    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.applications[0].eligibilityReviewRequired, true);
    assert.equal(res.out.body.applications[1].eligibilityReviewRequired, false);
  });

  it('Finding 7G: processDeletion pauses without incrementing attempts or recording fake storage errors when DOCUMENT_ERASURE_ENABLED != true', async () => {
    let updatePayload = null;
    Deletion.findOne = async () => ({ _id: 'job1', asset: 'ast1', status: 'pending' });
    Asset.findById = async () => ({ _id: 'ast1', withdrawn: true, publicId: 'scholrmind/test/doc' });
    // Avoid hitting mongoose models in holdReason by checking Profile/Resume/etc. isn't reached unless needed -> wait, holdReason calls model.exists; verify processDueDeletions returns cleanly when disabled!
    await processDueDeletions();

    const ResumeModel = (await import('../../models/ResumeAnalysis.js')).default;
    const ApplicationModel = (await import('../../models/Application.js')).default;
    const OdModel = (await import('../../models/OdRequest.js')).default;
    const TicketMsgModel = (await import('../../models/SupportTicketMessage.js')).default;
    const origExists = [ApplicationModel.exists, Profile.exists, ResumeModel.exists, Activity.exists, OdModel.exists, TicketMsgModel.exists];
    ApplicationModel.exists = Profile.exists = ResumeModel.exists = Activity.exists = OdModel.exists = TicketMsgModel.exists = async () => null;
    try {
      Deletion.updateOne = async (_f, u) => { updatePayload = u; return { modifiedCount: 1 }; };
      await processDeletion('job1');
      assert.equal(updatePayload.$set.status, 'paused');
      assert.ok(updatePayload.$set.detail.includes('paused'));
      assert.equal(updatePayload.$inc, undefined);
    } finally {
      [ApplicationModel.exists, Profile.exists, ResumeModel.exists, Activity.exists, OdModel.exists, TicketMsgModel.exists] = origExists;
    }
  });

  it('Finding 7A/7B/7F UI wiring assertions: AdminAdvisors Review, ResumeAnalyzerPage feedback/refresh, and AdminPlacementDashboard layout', () => {
    const resumeSrc = fs.readFileSync(path.join(repoRoot, 'client/src/pages/ResumeAnalyzerPage.jsx'), 'utf8');
    assert.ok(resumeSrc.includes('refreshProfile()'), 'ResumeAnalyzerPage must refreshProfile on current/delete actions');
    const deletionRenderPos = resumeSrc.indexOf('{deletionStatus && (');
    const activeSectionPos = resumeSrc.indexOf('{activeId && (');
    assert.ok(deletionRenderPos > 0 && deletionRenderPos < activeSectionPos, 'deletionStatus must render outside {activeId && ...}');

    const advisorsSrc = fs.readFileSync(path.join(repoRoot, 'client/src/pages/AdminAdvisors.jsx'), 'utf8');
    assert.ok(advisorsSrc.includes('<AcademicReview') && advisorsSrc.includes('<DocumentReview'), 'AdminAdvisors must provide AcademicReview & DocumentReview for all students');

    const placementSrc = fs.readFileSync(path.join(repoRoot, 'client/src/pages/AdminPlacementDashboard.jsx'), 'utf8');
    assert.ok(placementSrc.includes('Minimum CGPA (10-point scale)'), 'Scholarship threshold label must explicitly indicate 10-point scale');
    assert.ok(placementSrc.includes('Advisory verification pending review'), 'Admin review UI must distinguish advisory pending review submissions');
  });

  it('Placement readiness threshold boundary rejects strictly below, accepts equal/above, and propagates advisory flags', () => {
    const student = { semester: 6, department: 'CSE' };
    const mkOp = (minPRS, extra = {}) => ({ eligibility: { eligibleDepartments: ['CSE'], minPlacementReadinessScore: minPRS, ...extra } });

    const below = evaluatePlacementEligibility(student, { placementReadinessScore: 37 }, mkOp(75));
    assert.equal(below.eligible, false);
    assert.match(below.reason, /below required 75/);

    const boundaryBelow = evaluatePlacementEligibility(student, { placementReadinessScore: 74 }, mkOp(75));
    assert.equal(boundaryBelow.eligible, false);

    const exact = evaluatePlacementEligibility(student, { placementReadinessScore: 75 }, mkOp(75));
    assert.equal(exact.eligible, true);

    const above = evaluatePlacementEligibility(student, { placementReadinessScore: 76 }, mkOp(75));
    assert.equal(above.eligible, true);

    // Workflow fixture cutoff (25) accepts 37 recomputed score while still rejecting genuine <25 profiles
    assert.equal(evaluatePlacementEligibility(student, { placementReadinessScore: 37 }, mkOp(25)).eligible, true);
    assert.equal(evaluatePlacementEligibility(student, { placementReadinessScore: 24 }, mkOp(25)).eligible, false);

    // Advisory rollout flag propagation through evaluatePlacementEligibility
    const gpaProfile = { gpa: 8.5, gpaScale: 10, graduationYear: 2026, placementReadinessScore: 80 };
    const gpaOp = mkOp(75, { minCGPA: 7.5, passingYear: 2026 });
    assert.equal(evaluatePlacementEligibility(student, gpaProfile, gpaOp).code, 'VERIFICATION_REQUIRED');

    process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = 'advisory';
    const advPass = evaluatePlacementEligibility(student, gpaProfile, gpaOp);
    assert.equal(advPass.eligible, true);
    assert.equal(advPass.advisoryVerificationPending, true);
    assert.deepEqual(advPass.pendingVerificationFields, ['graduationYear', 'gpa', 'gpaScale']);
  });

  it('AI model validation rejects retired gemini-2.5-flash-lite, uses multi-model default fallbacks, and aborts on client close', async () => {
    const origPrimary = process.env.GEMINI_PRIMARY_MODEL;
    const origFallback = process.env.GEMINI_FALLBACK_MODELS;
    const origCreate = AiChatHistory.create;
    try {
      delete process.env.GEMINI_PRIMARY_MODEL;
      delete process.env.GEMINI_FALLBACK_MODELS;
      const defaults = validateGeminiModels();
      assert.equal(defaults.primary, 'gemini-3.8-flash');
      assert.deepEqual(defaults.fallbacks, DEFAULT_GEMINI_FALLBACK_MODELS.split(','));
      assert.equal(defaults.fallbacks.includes('gemini-3-flash-preview'), true);
      assert.equal(defaults.fallbacks.includes('gemini-3.5-flash-lite'), true);

      process.env.GEMINI_PRIMARY_MODEL = 'gemini-2.5-flash-lite';
      assert.throws(() => validateGeminiModels(), /deprecated or invalid/);

      process.env.GEMINI_PRIMARY_MODEL = 'gemini-3.8-flash';
      process.env.GEMINI_FALLBACK_MODELS = 'gemini-3.5-flash-lite,gemini-3-flash-preview';
      let calls = 0;
      let created = 0;
      AiChatHistory.create = async () => { created++; return {}; };
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        body: null,
        writableEnded: false,
        writableFinished: false,
        status(c) { this.statusCode = c; return this; },
        json(j) { this.body = j; this.writableEnded = true; this.writableFinished = true; return this; },
      });

      setGeminiClientFactoryForTest(() => ({
        getGenerativeModel: () => ({
          startChat: () => ({
            sendMessage: () => new Promise((resolve) => {
              calls++;
              setTimeout(() => res.emit('close'), 15);
              setTimeout(() => resolve({ response: { text: () => 'late' } }), 5000);
            }),
          }),
        }),
      }));

      await sendChatMessage({ user: { _id: '507f1f77bcf86cd799439088' }, body: { message: 'Deloitte HCE prep?' } }, res);
      assert.equal(calls, 1, 'Aborting client socket must stop before trying fallback models');
      assert.equal(created, 0, 'Cancelled request must not write AiChatHistory');
      assert.equal(res.statusCode, 499);
    } finally {
      setGeminiClientFactoryForTest(null);
      AiChatHistory.create = origCreate;
      if (origPrimary !== undefined) process.env.GEMINI_PRIMARY_MODEL = origPrimary; else delete process.env.GEMINI_PRIMARY_MODEL;
      if (origFallback !== undefined) process.env.GEMINI_FALLBACK_MODELS = origFallback; else delete process.env.GEMINI_FALLBACK_MODELS;
    }
  });

  it('Scholarship eligibility enforces verified GPA & scale when GPA is required, supports approved per-scale thresholds, and leaves non-GPA scholarships unblocked', () => {
    const user = { department: 'CSE' };
    const schTenPt = { eligibility: { minCGPA: 7.5, gpaScale: 10, eligibleDepartments: ['CSE'], minAchievementPoints: 0 } };
    const schScaled = { eligibility: { minCGPA: 7.5, gpaScale: 10, gpaThresholds: [{ scale: 4, minimum: 3.5 }], eligibleDepartments: ['CSE'], minAchievementPoints: 0 } };
    const schOpen = { eligibility: { minCGPA: 0, eligibleDepartments: ['CSE'], minAchievementPoints: 0 } };

    const verifiedBy = new mongoose.Types.ObjectId();
    const verifiedAt = new Date();
    const mkVerified = (gpa, gpaScale) => ({
      gpa,
      gpaScale,
      achievementPoints: 0,
      academicVerification: {
        gpa: { value: gpa, verifiedBy, verifiedAt },
        gpaScale: { value: gpaScale, verifiedBy, verifiedAt },
      },
    });

    // 1. Unverified / partially verified / missing GPA blocked strictly with VERIFICATION_REQUIRED when minCGPA > 0
    const unverified = evaluateScholarshipEligibility(user, { gpa: 8.8, gpaScale: 10, achievementPoints: 0 }, schTenPt);
    assert.equal(unverified.eligible, false);
    assert.equal(unverified.code, 'VERIFICATION_REQUIRED');
    assert.deepEqual(unverified.pendingVerificationFields, ['gpa', 'gpaScale']);

    const partial = evaluateScholarshipEligibility(user, {
      gpa: 8.8,
      gpaScale: 10,
      achievementPoints: 0,
      academicVerification: { gpa: { value: 8.8, verifiedBy, verifiedAt } },
    }, schTenPt);
    assert.equal(partial.eligible, false);
    assert.equal(partial.code, 'VERIFICATION_REQUIRED');
    assert.deepEqual(partial.pendingVerificationFields, ['gpaScale']);

    const missingGpa = evaluateScholarshipEligibility(user, { gpa: null, gpaScale: 10, achievementPoints: 0 }, schTenPt);
    assert.equal(missingGpa.eligible, false);
    assert.equal(missingGpa.code, 'VERIFICATION_REQUIRED');

    // 2. Verified non-10 scale rejected with GPA_EQUIVALENCE_REVIEW when no approved threshold/rule exists
    const fourPtNoRule = evaluateScholarshipEligibility(user, mkVerified(3.9, 4), schTenPt);
    assert.equal(fourPtNoRule.eligible, false);
    assert.equal(fourPtNoRule.code, 'GPA_EQUIVALENCE_REVIEW');
    assert.equal(fourPtNoRule.reason, 'GPA equivalence review required');

    // 3. Verified non-10 scale accepted when an explicit per-scale threshold rule exists (original scale preserved)
    const fourPtApprovedPass = evaluateScholarshipEligibility(user, mkVerified(3.9, 4), schScaled);
    assert.equal(fourPtApprovedPass.eligible, true);
    const fourPtApprovedFail = evaluateScholarshipEligibility(user, mkVerified(3.2, 4), schScaled);
    assert.equal(fourPtApprovedFail.eligible, false);
    assert.match(fourPtApprovedFail.reason, /3\.20 \(\/4\).*3\.50 \(\/4\)/);

    // 4. Verified 10-point checks < vs >= minCGPA
    const belowMin = evaluateScholarshipEligibility(user, mkVerified(7.4, 10), schTenPt);
    assert.equal(belowMin.eligible, false);
    assert.match(belowMin.reason, /7\.40 \(\/10\).*7\.50 \(\/10\)/);

    const verified = evaluateScholarshipEligibility(user, mkVerified(8.8, 10), schTenPt);
    assert.equal(verified.eligible, true);
    assert.deepEqual(verified.pendingVerificationFields, []);

    // 5. Scholarship without GPA requirement (minCGPA: 0) does not block unverified, unset, or alternate-scale GPA
    const openFourPt = evaluateScholarshipEligibility(user, { gpa: 3.5, gpaScale: 4, achievementPoints: 0 }, schOpen);
    assert.equal(openFourPt.eligible, true);
    const openNoGpa = evaluateScholarshipEligibility(user, { gpa: null, achievementPoints: 0 }, schOpen);
    assert.equal(openNoGpa.eligible, true);
  });

  it('Staging isolation: CLOUDINARY_FOLDER_PREFIX isolates upload folders and document matching', () => {
    const origPrefix = process.env.CLOUDINARY_FOLDER_PREFIX;
    const ownerId = '507f191e810c19729de860ea';
    try {
      delete process.env.CLOUDINARY_FOLDER_PREFIX;
      assert.equal(getCloudinaryFolderRoot(), 'scholrmind');
      assert.equal(
        documentPublicId(`https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/resumes/${ownerId}/cv.pdf`),
        `scholrmind/resumes/${ownerId}/cv.pdf`
      );
      assert.equal(
        extractDocumentOwnerId(`https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/certificates/${ownerId}/cert.pdf`),
        ownerId
      );

      process.env.CLOUDINARY_FOLDER_PREFIX = 'scholrmind-staging';
      assert.equal(getCloudinaryFolderRoot(), 'scholrmind-staging');
      assert.equal(
        matchCloudinaryDocumentPath(`/demo/raw/authenticated/v1/scholrmind-staging/certificates/${ownerId}/cert.pdf`),
        `scholrmind-staging/certificates/${ownerId}/cert.pdf`
      );
      assert.equal(
        documentPublicId(`https://res.cloudinary.com/demo/image/authenticated/v1/scholrmind-staging/certificates/${ownerId}/cert.png`),
        `scholrmind-staging/certificates/${ownerId}/cert`
      );
      assert.equal(
        extractDocumentOwnerId(`https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind-staging/activity-proofs/${ownerId}/proof.pdf`),
        ownerId
      );
      // Production prefix URLs must not match when staging prefix is active
      assert.equal(
        documentPublicId(`https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/resumes/${ownerId}/prod.pdf`),
        null
      );
      assert.equal(
        extractDocumentOwnerId(`https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/resumes/${ownerId}/prod.pdf`),
        null
      );

      process.env.CLOUDINARY_FOLDER_PREFIX = '../../evil_folder!';
      assert.equal(getCloudinaryFolderRoot(), 'evil_folder');
    } finally {
      if (origPrefix !== undefined) process.env.CLOUDINARY_FOLDER_PREFIX = origPrefix;
      else delete process.env.CLOUDINARY_FOLDER_PREFIX;
    }
  });

  it('Staging isolation: EMAIL_ALLOWED_RECIPIENTS restricts outbound email and password resets', async () => {
    const origAllowlist = process.env.EMAIL_ALLOWED_RECIPIENTS;
    const sentPayloads = [];
    const fakeResend = {
      emails: {
        send: async (payload) => {
          sentPayloads.push(payload);
          return { data: { id: 'msg_test_1' } };
        },
      },
    };
    try {
      delete process.env.EMAIL_ALLOWED_RECIPIENTS;
      assert.deepEqual(filterAllowedEmailRecipients('anyone@example.com'), {
        allowed: ['anyone@example.com'],
        blocked: [],
      });

      process.env.EMAIL_ALLOWED_RECIPIENTS = 'qa.student@example.edu, qa.admin@example.edu';
      const blockedSend = await sendEmail({
        to: 'outside.user@example.com',
        subject: 'Blocked test',
        html: '<p>Test</p>',
        resendClient: fakeResend,
      });
      assert.equal(blockedSend.delivered, false);
      assert.equal(blockedSend.blocked, true);
      assert.equal(blockedSend.error, 'RECIPIENT_NOT_ALLOWLISTED');
      assert.equal(sentPayloads.length, 0);

      const mixedSend = await sendEmail({
        to: ['QA Student <QA.STUDENT@EXAMPLE.EDU>', 'outside@example.com'],
        subject: 'Mixed test',
        html: '<p>Allowed only</p>',
        resendClient: fakeResend,
      });
      assert.equal(mixedSend.delivered, true);
      assert.equal(sentPayloads.length, 1);
      assert.deepEqual(sentPayloads[0].to, ['QA Student <QA.STUDENT@EXAMPLE.EDU>']);

      const blockedReset = await sendPasswordResetEmail({
        to: 'outside@example.com',
        name: 'Outside',
        resetUrl: 'https://staging.example.com/reset/abc',
        resendClient: fakeResend,
      });
      assert.equal(blockedReset.success, false);
      assert.equal(blockedReset.blocked, true);
      assert.equal(blockedReset.error, 'RECIPIENT_NOT_ALLOWLISTED');
      assert.equal(sentPayloads.length, 1);

      const allowedReset = await sendPasswordResetEmail({
        to: 'qa.student@example.edu',
        name: 'QA Student',
        resetUrl: 'https://staging.example.com/reset/abc',
        resendClient: fakeResend,
      });
      assert.equal(allowedReset.success, true);
      assert.equal(sentPayloads.length, 2);
      assert.deepEqual(sentPayloads[1].to, ['qa.student@example.edu']);
    } finally {
      if (origAllowlist !== undefined) process.env.EMAIL_ALLOWED_RECIPIENTS = origAllowlist;
      else delete process.env.EMAIL_ALLOWED_RECIPIENTS;
    }
  });
});
