import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Activity from '../../models/Activity.js';
import mongoose from 'mongoose';
import OdRequest from '../../models/OdRequest.js';
import Profile from '../../models/Profile.js';
import User from '../../models/User.js';
import AiChatHistory from '../../models/AiChatHistory.js';
import SupportTicket from '../../models/SupportTicket.js';
import SupportTicketMessage from '../../models/SupportTicketMessage.js';
import Notification from '../../models/Notification.js';
import ScholarshipApplication from '../../models/ScholarshipApplication.js';
import Asset from '../../models/DocumentAsset.js';
import Deletion from '../../models/DocumentDeletion.js';
import { createActivity, updateActivity } from '../../controllers/activityController.js';
import { createOdRequest, updateOdRequest } from '../../controllers/odController.js';
import { verifyAcademics } from '../../controllers/profileController.js';
import { getScholarshipApplications } from '../../controllers/scholarshipController.js';
import { replyToTicket } from '../../controllers/ticketController.js';
import { academicEligibility } from '../../services/academicPolicy.js';
import { evaluatePlacementEligibility, evaluateScholarshipEligibility } from '../../services/eligibilityService.js';
import { validateGeminiModels, logEnvPresence, validateStagingEmailAllowlist } from '../../config/env.js';
import {
  validateStagingTargets,
  extractResetToken,
  createHiddenInputParser,
  consumeHiddenInputChunk,
  assertScholarshipMatchEligible,
  assertMatchingItemEligible,
  assertTicketReplyResponse,
  assertApiStatus,
  sanitizeApiBody,
  formatApiFailure,
  isProfileFieldVerified,
  assertGithubSyncedProfile,
  assertDashboardRecommendationsResponse,
  awaitResponseAcrossAction,
  verifyDashboardRecommendationsUi,
  openStagingUiSession,
  matchTransientNavError,
  sanitizeDiagnosticUrl,
  waitForPortalLoginReady,
  navigateWithRetry,
  assertRoleRouteBlocked,
  matchApiEndpointResponse,
  extractRenderableChatSnippet,
  cleanupUploadedResumeIds,
} from '../../../testing/scripts/verify-staging-acceptance.mjs';
import {
  parseJwtPayload,
  getValidatedCachedUser,
  getSafeInitialAuthState,
} from '../../../client/src/utils/authSession.js';
import { resetPassword } from '../../controllers/authController.js';
import crypto from 'node:crypto';
import { resolveSyncErrorStatus } from '../../controllers/developerSyncController.js';
import { fetchGithubMetrics } from '../../services/providers/githubProvider.js';
import { fetchLeetcodeMetrics } from '../../services/providers/leetcodeProvider.js';
import { DEFAULT_GEMINI_FALLBACK_MODELS } from '../../config/geminiModels.js';
import { processDeletion, processDueDeletions } from '../../services/documentDeletion.js';
import { setGeminiClientFactoryForTest, extractCertificate, sendChatMessage, getPersonalizedRecommendations } from '../../controllers/aiController.js';
import { proxyPdf } from '../../controllers/uploadController.js';
import { uploadResumeToCloud, uploadToCloudinary } from '../../middleware/upload.js';
import { parseAndValidateDocumentSource } from '../../utils/documentDelivery.js';
import { v2 as cloudinary } from 'cloudinary';
import { documentBufferCache } from '../../utils/documentBufferCache.js';
import { documentPublicId } from '../../services/documentAssets.js';
import {
  extractDocumentOwnerId,
  getCloudinaryFolderRoot,
  isForeignEnvironmentDocumentUrl,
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
  const out = { statusCode: 200, body: null, headers: {} };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    setHeader(k, v) { out.headers[k.toLowerCase()] = v; return this; },
    json(j) { out.body = j; return this; },
    send(b) { out.body = b; return this; },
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
    const pythonCandidates = [
      process.env.PYTHON ? [process.env.PYTHON, []] : null,
      ['python3', []],
      ['python', []],
      ['py', ['-3']],
    ].filter(Boolean);
    const chosen = pythonCandidates.find(([cmd, prefixArgs]) => {
      try {
        execFileSync(cmd, [...prefixArgs, '--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });
    assert.ok(chosen, 'Expected a working Python interpreter on PATH');
    const [pythonCmd, prefixArgs] = chosen;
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
    const out = execFileSync(pythonCmd, [...prefixArgs, '-c', probe], { encoding: 'utf8' });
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
    assert.ok(resumeSrc.includes('refreshProfile?.()'), 'ResumeAnalyzerPage must refreshProfile on current/delete actions');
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
      assert.equal(defaults.fallbacks.includes('gemini-3.1-flash-lite'), true);
      assert.equal(defaults.fallbacks.includes('gemini-3.1-flash-lite-preview'), true);
      assert.equal(defaults.fallbacks.includes('gemini-2.5-flash'), false);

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

  it('Staging isolation: proxyPdf, extractCertificate, parseAndValidateDocumentSource, and upload failure paths enforce folder isolation', async () => {
    const origPrefix = process.env.CLOUDINARY_FOLDER_PREFIX;
    const origCloud = process.env.CLOUDINARY_CLOUD_NAME;
    const origKey = process.env.CLOUDINARY_API_KEY;
    const origSecret = process.env.CLOUDINARY_API_SECRET;
    const origUploadStream = cloudinary.uploader.upload_stream;
    const origFindOne = mongoose.Model.findOne;
    const ownerId = '507f191e810c19729de860ea';
    const otherId = '507f191e810c19729de860eb';
    const stagingPdfUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind-staging/resumes/${ownerId}/cv.pdf`;
    const prodPdfUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind/certificates/${ownerId}/prod.pdf`;
    const foreignStagingUrl = `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind-staging/resumes/${otherId}/other.pdf`;
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    let savedLocalFile = null;

    try {
      // Production root blocks staging URLs
      delete process.env.CLOUDINARY_FOLDER_PREFIX;
      assert.equal(isForeignEnvironmentDocumentUrl(stagingPdfUrl), true);
      assert.equal(isForeignEnvironmentDocumentUrl(prodPdfUrl), false);
      const prodRejectsStagingProxy = makeRes();
      await proxyPdf({ query: { url: stagingPdfUrl }, user: { _id: ownerId, role: 'student' } }, prodRejectsStagingProxy);
      assert.equal(prodRejectsStagingProxy.out.statusCode, 403);

      // Staging root allows owner staging URL and blocks both cross-tenant and production URLs
      process.env.CLOUDINARY_FOLDER_PREFIX = 'scholrmind-staging';
      assert.equal(isForeignEnvironmentDocumentUrl(prodPdfUrl), true);
      assert.equal(isForeignEnvironmentDocumentUrl(stagingPdfUrl), false);
      assert.equal(parseAndValidateDocumentSource(prodPdfUrl).valid, false);
      assert.equal(parseAndValidateDocumentSource(stagingPdfUrl).valid, true);

      documentBufferCache.set(ownerId, stagingPdfUrl, pdfBytes, 'application/pdf');
      const ownerProxyRes = makeRes();
      await proxyPdf({ query: { url: stagingPdfUrl }, user: { _id: ownerId, role: 'student' } }, ownerProxyRes);
      assert.equal(ownerProxyRes.out.statusCode, 200);
      assert.equal(Buffer.compare(ownerProxyRes.out.body, pdfBytes), 0);

      const foreignOwnerRes = makeRes();
      await proxyPdf({ query: { url: foreignStagingUrl }, user: { _id: ownerId, role: 'student' } }, foreignOwnerRes);
      assert.equal(foreignOwnerRes.out.statusCode, 403);

      const stagingRejectsProdProxy = makeRes();
      await proxyPdf({ query: { url: prodPdfUrl }, user: { _id: ownerId, role: 'student' } }, stagingRejectsProdProxy);
      assert.equal(stagingRejectsProdProxy.out.statusCode, 403);

      const stagingRejectsProdExtract = makeRes();
      await extractCertificate({ body: { fileUrl: prodPdfUrl }, user: { _id: ownerId, role: 'student' } }, stagingRejectsProdExtract);
      assert.equal(stagingRejectsProdExtract.out.statusCode, 403);

      const crossTenantExtract = makeRes();
      await extractCertificate(
        { body: { fileUrl: `https://res.cloudinary.com/demo/raw/authenticated/v1/scholrmind-staging/certificates/${otherId}/c.pdf` }, user: { _id: ownerId, role: 'student' } },
        crossTenantExtract
      );
      assert.equal(crossTenantExtract.out.statusCode, 403);

      // Local fallback strips scholrmind-staging/ cleanly when Cloudinary is unconfigured in dev/test
      delete process.env.CLOUDINARY_CLOUD_NAME;
      delete process.env.CLOUDINARY_API_KEY;
      delete process.env.CLOUDINARY_API_SECRET;
      process.env.NODE_ENV = 'test';
      const localReq = {
        user: { _id: ownerId },
        protocol: 'http',
        get: () => '127.0.0.1:5000',
        file: {
          mimetype: 'application/pdf',
          originalname: 'staging-cv.pdf',
          size: pdfBytes.length,
          buffer: pdfBytes,
        },
      };
      const localNextRes = makeRes();
      let nextCalled = false;
      await uploadResumeToCloud(localReq, localNextRes, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
      assert.match(localReq.file.cloudinaryPublicId, new RegExp(`^/uploads/resumes/${ownerId}/`));
      savedLocalFile = path.resolve(process.cwd(), localReq.file.cloudinaryPublicId.replace(/^\/+/, ''));

      // Cloudinary upload stream error rejects cleanly and returns 500 JSON in middleware
      process.env.CLOUDINARY_CLOUD_NAME = 'demo';
      process.env.CLOUDINARY_API_KEY = 'key_123';
      process.env.CLOUDINARY_API_SECRET = 'sec_123';
      let capturedOptions = null;
      cloudinary.uploader.upload_stream = (opts, cb) => {
        capturedOptions = opts;
        return {
          end: () => cb(new Error('Simulated Cloudinary upload stream failure')),
        };
      };
      await assert.rejects(
        () => uploadToCloudinary(pdfBytes, `scholrmind-staging/resumes/${ownerId}`, { resource_type: 'raw' }),
        /Simulated Cloudinary upload stream failure/
      );
      assert.equal(capturedOptions.disable_promises, true);
      assert.equal(capturedOptions.folder, `scholrmind-staging/resumes/${ownerId}`);

      const failedMiddlewareRes = makeRes();
      let failedNext = false;
      await uploadResumeToCloud(localReq, failedMiddlewareRes, () => { failedNext = true; });
      assert.equal(failedNext, false);
      assert.equal(failedMiddlewareRes.out.statusCode, 500);
      assert.equal(failedMiddlewareRes.out.body?.success, false);
    } finally {
      cloudinary.uploader.upload_stream = origUploadStream;
      mongoose.Model.findOne = origFindOne;
      if (savedLocalFile && fs.existsSync(savedLocalFile)) {
        fs.rmSync(savedLocalFile, { force: true });
      }
      if (origPrefix !== undefined) process.env.CLOUDINARY_FOLDER_PREFIX = origPrefix; else delete process.env.CLOUDINARY_FOLDER_PREFIX;
      if (origCloud !== undefined) process.env.CLOUDINARY_CLOUD_NAME = origCloud; else delete process.env.CLOUDINARY_CLOUD_NAME;
      if (origKey !== undefined) process.env.CLOUDINARY_API_KEY = origKey; else delete process.env.CLOUDINARY_API_KEY;
      if (origSecret !== undefined) process.env.CLOUDINARY_API_SECRET = origSecret; else delete process.env.CLOUDINARY_API_SECRET;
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
    const apiErrorResend = {
      emails: {
        send: async () => ({ error: { message: 'Resend API rate limit exceeded' } }),
      },
    };
    const throwingResend = {
      emails: {
        send: async () => { throw new Error('Resend socket timeout'); },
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

      const failedApiSend = await sendEmail({
        to: 'qa.student@example.edu',
        subject: 'API error test',
        html: '<p>Err</p>',
        resendClient: apiErrorResend,
      });
      assert.equal(failedApiSend.delivered, false);
      assert.equal(failedApiSend.error, 'Resend API rate limit exceeded');

      const thrownSend = await sendEmail({
        to: 'qa.student@example.edu',
        subject: 'Thrown error test',
        html: '<p>Err</p>',
        resendClient: throwingResend,
      });
      assert.equal(thrownSend.delivered, false);
      assert.equal(thrownSend.error, 'Resend socket timeout');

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

      const failedApiReset = await sendPasswordResetEmail({
        to: 'qa.student@example.edu',
        name: 'QA Student',
        resetUrl: 'https://staging.example.com/reset/abc',
        resendClient: apiErrorResend,
      });
      assert.equal(failedApiReset.success, false);
      assert.equal(failedApiReset.error, 'Resend API rate limit exceeded');

      const thrownReset = await sendPasswordResetEmail({
        to: 'qa.student@example.edu',
        name: 'QA Student',
        resetUrl: 'https://staging.example.com/reset/abc',
        resendClient: throwingResend,
      });
      assert.equal(thrownReset.success, false);
      assert.equal(thrownReset.error, 'Resend socket timeout');
    } finally {
      if (origAllowlist !== undefined) process.env.EMAIL_ALLOWED_RECIPIENTS = origAllowlist;
      else delete process.env.EMAIL_ALLOWED_RECIPIENTS;
    }
  });

  it('Staging diagnostics: logEnvPresence reports non-secret staging safeguard states without leaking secrets or emails', () => {
    const origKeys = [
      'CLOUDINARY_FOLDER_PREFIX',
      'EMAIL_ALLOWED_RECIPIENTS',
      'ADMIN_CONTACT_EMAIL',
      'ACADEMIC_VERIFICATION_ENFORCEMENT',
      'DOCUMENT_ERASURE_ENABLED',
      'JWT_SECRET',
      'MONGODB_URI',
    ];
    const snapshot = Object.fromEntries(origKeys.map((k) => [k, process.env[k]]));
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));

    try {
      process.env.CLOUDINARY_FOLDER_PREFIX = 'scholrmind-staging';
      process.env.EMAIL_ALLOWED_RECIPIENTS = 'QA One <qa.one@example.edu>, qa.two@example.edu';
      process.env.ADMIN_CONTACT_EMAIL = 'admin.secret@example.edu';
      process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = 'enforced';
      delete process.env.DOCUMENT_ERASURE_ENABLED;
      process.env.JWT_SECRET = 'super-secret-jwt-value';
      process.env.MONGODB_URI = 'mongodb+srv://user:secretpass@cluster0.example.net/scholrboard_staging';

      const summary = logEnvPresence();
      assert.equal(summary.CLOUDINARY_FOLDER_PREFIX, 'scholrmind-staging');
      assert.equal(summary.EMAIL_ALLOWED_RECIPIENTS, 'PRESENT(2)');
      assert.equal(summary.ADMIN_CONTACT_EMAIL, 'PRESENT');
      assert.equal(summary.ACADEMIC_VERIFICATION_ENFORCEMENT, 'enforced');
      assert.equal(summary.DOCUMENT_ERASURE_ENABLED, 'paused');

      process.env.EMAIL_ALLOWED_RECIPIENTS = '   ,,,  ';
      assert.equal(logEnvPresence().EMAIL_ALLOWED_RECIPIENTS, 'EMPTY');

      process.env.EMAIL_ALLOWED_RECIPIENTS = 'qa.one@example.edu, not-an-email';
      assert.equal(logEnvPresence().EMAIL_ALLOWED_RECIPIENTS, 'MALFORMED');

      const serialized = logs.join('\n');
      assert.doesNotMatch(serialized, /qa\.one@example\.edu|qa\.two@example\.edu|admin\.secret@example\.edu|super-secret-jwt-value|secretpass|not-an-email/);

      delete process.env.CLOUDINARY_FOLDER_PREFIX;
      delete process.env.EMAIL_ALLOWED_RECIPIENTS;
      delete process.env.ADMIN_CONTACT_EMAIL;
      process.env.ACADEMIC_VERIFICATION_ENFORCEMENT = 'advisory';
      process.env.DOCUMENT_ERASURE_ENABLED = 'true';

      const fallbackSummary = logEnvPresence();
      assert.equal(fallbackSummary.CLOUDINARY_FOLDER_PREFIX, 'scholrmind');
      assert.equal(fallbackSummary.EMAIL_ALLOWED_RECIPIENTS, 'UNSET');
      assert.equal(fallbackSummary.ADMIN_CONTACT_EMAIL, 'DEFAULT');
      assert.equal(fallbackSummary.ACADEMIC_VERIFICATION_ENFORCEMENT, 'advisory');
      assert.equal(fallbackSummary.DOCUMENT_ERASURE_ENABLED, 'true');
    } finally {
      console.log = origLog;
      for (const [k, v] of Object.entries(snapshot)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });

  it('Staging fail-closed email allowlist: blocks missing, empty, and malformed allowlists at runtime and startup while preserving production', async () => {
    const keys = [
      'APP_ENV',
      'DEPLOY_ENV',
      'ENVIRONMENT',
      'EMAIL_ALLOWLIST_REQUIRED',
      'CLOUDINARY_FOLDER_PREFIX',
      'MONGODB_URI',
      'RENDER_SERVICE_NAME',
      'RENDER_EXTERNAL_HOSTNAME',
      'RENDER_EXTERNAL_URL',
      'CLIENT_ORIGIN',
      'EMAIL_ALLOWED_RECIPIENTS',
    ];
    const snapshot = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const providerCalls = [];
    const countingResend = {
      emails: {
        send: async (payload) => {
          providerCalls.push(payload);
          return { data: { id: 'msg_should_not_send' } };
        },
      },
    };

    try {
      // Simulate staging detected via folder prefix / DB name
      process.env.CLOUDINARY_FOLDER_PREFIX = 'scholrmind-staging';
      process.env.MONGODB_URI = 'mongodb+srv://user:pass@cluster0.example.net/scholrboard_staging';

      for (const [label, value, expectedError] of [
        ['missing', undefined, 'EMAIL_ALLOWLIST_MISSING'],
        ['empty spaces', '   ', 'EMAIL_ALLOWLIST_EMPTY'],
        ['empty delimiters', ' , ; ', 'EMAIL_ALLOWLIST_EMPTY'],
        ['malformed bare string', 'not-an-email', 'EMAIL_ALLOWLIST_MALFORMED'],
        ['malformed wildcard', '*@example.edu', 'EMAIL_ALLOWLIST_MALFORMED'],
        ['malformed partial invalid', 'qa.valid@example.edu, invalid-entry', 'EMAIL_ALLOWLIST_MALFORMED'],
        ['malformed bracket syntax', 'QA@bad <qa@example.edu>', 'EMAIL_ALLOWLIST_MALFORMED'],
      ]) {
        if (value === undefined) delete process.env.EMAIL_ALLOWED_RECIPIENTS;
        else process.env.EMAIL_ALLOWED_RECIPIENTS = value;

        assert.throws(
          () => validateStagingEmailAllowlist(),
          /Staging environment requires a valid non-empty EMAIL_ALLOWED_RECIPIENTS allowlist/,
          `startup validation must reject ${label}`
        );

        const filtered = filterAllowedEmailRecipients('qa.valid@example.edu');
        assert.deepEqual(filtered.allowed, []);
        assert.deepEqual(filtered.blocked, ['qa.valid@example.edu']);
        assert.equal(filtered.blockedReason, expectedError);

        const mailRes = await sendEmail({
          to: 'qa.valid@example.edu',
          subject: `Fail closed ${label}`,
          html: '<p>Test</p>',
          resendClient: countingResend,
        });
        assert.equal(mailRes.delivered, false);
        assert.equal(mailRes.blocked, true);
        assert.equal(mailRes.error, expectedError);

        const resetRes = await sendPasswordResetEmail({
          to: 'qa.valid@example.edu',
          name: 'QA',
          resetUrl: 'https://staging.example.com/reset',
          resendClient: countingResend,
        });
        assert.equal(resetRes.success, false);
        assert.equal(resetRes.blocked, true);
        assert.equal(resetRes.error, expectedError);
      }
      assert.equal(providerCalls.length, 0);

      // Subprocess startup fail-closed test with NODE_ENV=production under staging config
      const envFileUrl = new URL('../../config/env.js', import.meta.url).href;
      const baseProdSubprocessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        PORT: '10000',
        JWT_SECRET: 'test-jwt-secret-value',
        CLOUDINARY_CLOUD_NAME: 'demo-cloud',
        CLOUDINARY_API_KEY: '123456789',
        CLOUDINARY_API_SECRET: 'secret123456',
        CLIENT_ORIGIN: 'https://scholr-board-staging.vercel.app',
        CLOUDINARY_FOLDER_PREFIX: 'scholrmind-staging',
        MONGODB_URI: 'mongodb://127.0.0.1:27017/scholrboard_staging',
      };
      delete baseProdSubprocessEnv.EMAIL_ALLOWED_RECIPIENTS;

      for (const badAllowlist of [undefined, '   ', 'bad_email']) {
        const subEnv = { ...baseProdSubprocessEnv };
        if (badAllowlist === undefined) delete subEnv.EMAIL_ALLOWED_RECIPIENTS;
        else subEnv.EMAIL_ALLOWED_RECIPIENTS = badAllowlist;

        assert.throws(
          () => execFileSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(envFileUrl)};`], {
            env: subEnv,
            stdio: 'pipe',
          }),
          /Staging environment requires a valid non-empty EMAIL_ALLOWED_RECIPIENTS allowlist/
        );
      }

      // Production behavior preserved when staging signals and allowlist are absent
      delete process.env.CLOUDINARY_FOLDER_PREFIX;
      delete process.env.EMAIL_ALLOWED_RECIPIENTS;
      process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/test';
      const prodSubprocessEnv = {
        ...baseProdSubprocessEnv,
        CLIENT_ORIGIN: 'https://scholr-board-luru.vercel.app',
        MONGODB_URI: 'mongodb://127.0.0.1:27017/test',
      };
      delete prodSubprocessEnv.CLOUDINARY_FOLDER_PREFIX;
      delete prodSubprocessEnv.EMAIL_ALLOWED_RECIPIENTS;

      execFileSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(envFileUrl)};`], {
        env: prodSubprocessEnv,
        stdio: 'pipe',
      });

      const prodMailRes = await sendEmail({
        to: 'regular.student@example.com',
        subject: 'Production open path',
        html: '<p>OK</p>',
        resendClient: countingResend,
      });
      assert.equal(prodMailRes.delivered, true);
      assert.equal(providerCalls.length, 1);

      // Even outside staging, explicitly malformed allowlist fails closed rather than failing open
      process.env.EMAIL_ALLOWED_RECIPIENTS = 'malformed_entry';
      const malformedProdRes = await sendEmail({
        to: 'regular.student@example.com',
        subject: 'Malformed non-staging block',
        html: '<p>Blocked</p>',
        resendClient: countingResend,
      });
      assert.equal(malformedProdRes.delivered, false);
      assert.equal(malformedProdRes.blocked, true);
      assert.equal(malformedProdRes.error, 'EMAIL_ALLOWLIST_MALFORMED');
      assert.equal(providerCalls.length, 1);
    } finally {
      for (const [k, v] of Object.entries(snapshot)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });

  it('Staging QA seed script refuses non-scholrboard_staging URIs and missing secrets before connecting', () => {
    const scriptPath = path.resolve(repoRoot, 'server/scripts/seedStagingQa.js');
    assert.throws(
      () => execFileSync(process.execPath, [scriptPath], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          MONGODB_URI: 'mongodb://127.0.0.1:27017/scholrboard_test',
          QA_ADMIN_EMAIL: 'qa-admin@example.org',
          QA_SEED_PASSWORD: 'StrongStagingPassword123',
        },
        stdio: 'pipe',
      }),
      /not "scholrboard_staging"/
    );
  });

  it('Staging acceptance runner strictly refuses production hosts and non-HTTPS URLs', () => {
    assert.throws(
      () => validateStagingTargets('https://scholrboard.onrender.com/api', 'https://scholr-board-staging.vercel.app'),
      /Refusing non-HTTPS or production host/
    );
    assert.throws(
      () => validateStagingTargets('https://scholrboard-staging.onrender.com/api', 'https://scholr-board-luru.vercel.app'),
      /Refusing non-HTTPS or production host/
    );
    assert.throws(
      () => validateStagingTargets('http://localhost:5000/api', 'https://scholr-board-staging.vercel.app'),
      /Refusing non-HTTPS or production host/
    );
    assert.doesNotThrow(
      () => validateStagingTargets('https://scholrboard-staging.onrender.com/api', 'https://scholr-board-staging.vercel.app')
    );
    assert.equal(extractResetToken('https://scholr-board-staging.vercel.app/reset-password?token=abc123token'), 'abc123token');
    assert.equal(extractResetToken('rawtoken99'), 'rawtoken99');
  });

  it('Staging acceptance matcher helper checks controller isEligible field instead of eligible and rejects unverified states', () => {
    const verifiedBy = new mongoose.Types.ObjectId();
    const verifiedAt = new Date();
    const user = { department: 'CSE' };
    const schScaled = {
      eligibility: {
        minCGPA: 8.5,
        gpaScale: 10,
        gpaThresholds: [{ scale: 4, minimum: 3.4 }],
        eligibleDepartments: ['CSE'],
        minAchievementPoints: 0,
      },
    };
    const verifiedProfile = {
      gpa: 3.6,
      gpaScale: 4,
      achievementPoints: 0,
      academicVerification: {
        gpa: { value: 3.6, verifiedBy, verifiedAt },
        gpaScale: { value: 4, verifiedBy, verifiedAt },
      },
    };

    const verifiedEval = evaluateScholarshipEligibility(user, verifiedProfile, schScaled);
    const verifiedControllerShape = {
      _id: 'sch-scaled',
      isEligible: verifiedEval.eligible,
      ineligibilityReason: verifiedEval.reason,
      eligibilityCode: verifiedEval.code,
      pendingVerificationFields: verifiedEval.pendingVerificationFields,
    };
    assert.doesNotThrow(() => assertScholarshipMatchEligible(verifiedControllerShape));
    assert.doesNotThrow(() => assertMatchingItemEligible({ _id: 'opp-10', isEligible: true, ineligibilityReason: null }));

    // Regression guard: legacy wrong property `eligible: true` without `isEligible` must fail loudly
    assert.throws(
      () => assertScholarshipMatchEligible({ _id: 'sch-scaled', eligible: true }),
      /expected isEligible===true/
    );

    // Unverified alternate-scale profile (for example immediately after 10 -> 4 scale change) must fail clearly
    const unverifiedEval = evaluateScholarshipEligibility(
      user,
      { gpa: 3.6, gpaScale: 4, achievementPoints: 0 },
      schScaled
    );
    const unverifiedShape = {
      _id: 'sch-scaled',
      isEligible: unverifiedEval.eligible,
      ineligibilityReason: unverifiedEval.reason,
      eligibilityCode: unverifiedEval.code,
      pendingVerificationFields: unverifiedEval.pendingVerificationFields,
    };
    assert.equal(unverifiedShape.isEligible, false);
    assert.equal(unverifiedShape.eligibilityCode, 'VERIFICATION_REQUIRED');
    assert.throws(
      () => assertScholarshipMatchEligible(unverifiedShape),
      /VERIFICATION_REQUIRED/
    );

    // Attestation check matches backend { value, verifiedBy, verifiedAt } shape and rejects missing/stale/status-only records
    assert.equal(isProfileFieldVerified(verifiedProfile, 'gpa'), true);
    assert.equal(isProfileFieldVerified({ gpa: 8.8, academicVerification: { gpa: { status: 'verified' } } }, 'gpa'), false);
    assert.equal(isProfileFieldVerified({ gpa: 8.7, academicVerification: { gpa: { value: 8.8, verifiedBy, verifiedAt } } }, 'gpa'), false);
    assert.equal(isProfileFieldVerified({ gpa: 8.8 }, 'gpa'), false);
  });

  it('Admin ticket reply returns HTTP 201 even if notification write fails and runner asserts 201 with sanitized diagnostics', async () => {
    const ticketId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const messageId = new mongoose.Types.ObjectId();

    const origFindTicket = SupportTicket.findById;
    const origMsgCreate = SupportTicketMessage.create;
    const origTicketUpdate = SupportTicket.findByIdAndUpdate;
    const origMsgFind = SupportTicketMessage.findById;
    const origNotifCreate = Notification.create;
    try {
      SupportTicket.findById = async () => ({
        _id: ticketId,
        ticketNumber: 'TKT-20261203-0001',
        subject: 'Private subject text',
        status: 'in_progress',
        createdBy: studentId,
        assignedTo: adminId,
      });
      SupportTicketMessage.create = async () => ({ _id: messageId });
      SupportTicket.findByIdAndUpdate = async () => ({ _id: ticketId, status: 'waiting_for_response' });
      Notification.create = async () => {
        throw new Error('Notification write unavailable');
      };
      SupportTicketMessage.findById = () => ({
        populate: async () => ({
          _id: messageId,
          ticketId,
          senderId: { _id: adminId, name: 'QA Admin', role: 'admin' },
          message: 'Private acknowledgment content',
          isInternal: false,
        }),
      });

      const req = {
        params: { id: String(ticketId) },
        body: { message: 'Private acknowledgment content' },
        user: { _id: adminId, role: 'admin', name: 'QA Admin' },
      };
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };

      await replyToTicket(req, res);
      assert.equal(res.statusCode, 201);
      assert.doesNotThrow(() => assertTicketReplyResponse({
        method: 'POST',
        pathname: `/tickets/${ticketId}/reply`,
        status: res.statusCode,
        ok: true,
        requestId: 'rndr-ticket-201',
        json: res.body,
      }));

      // Regression guard: legacy 200 expectation or missing ticketMessage fails with sanitized details and zero private content leakage
      assert.throws(
        () => assertTicketReplyResponse({
          method: 'POST',
          pathname: `/tickets/${ticketId}/reply`,
          status: 200,
          ok: true,
          requestId: 'rndr-legacy-200',
          json: res.body,
        }),
        /expected HTTP 201.*got HTTP 200.*rndr-legacy-200/
      );

      const safeSummary = sanitizeApiBody({
        success: false,
        code: 'INTERNAL_ERROR',
        message: 'Safe server error',
        ticketMessage: { message: 'SECRET_PRIVATE_TICKET_BODY' },
        token: 'SECRET_JWT_TOKEN',
      });
      assert.deepEqual(safeSummary, { success: false, code: 'INTERNAL_ERROR', message: 'Safe server error' });
      const formatted = formatApiFailure({
        method: 'POST',
        pathname: `/tickets/${ticketId}/reply`,
        status: 500,
        requestId: 'rndr-500-trace',
        json: { success: false, message: 'Failed to add reply.', ticketMessage: { message: 'SECRET_PRIVATE_TICKET_BODY' } },
      }, 'Admin ticket reply failed');
      assert.match(formatted, /HTTP 500.*requestId=rndr-500-trace/);
      assert.equal(formatted.includes('SECRET_PRIVATE_TICKET_BODY'), false);
      assert.throws(
        () => assertApiStatus({ method: 'GET', pathname: '/tickets/all', status: 403, requestId: 'rndr-403', json: { message: 'Forbidden' } }, 200, 'Admin list'),
        /expected HTTP 200.*GET \/tickets\/all, got HTTP 403.*rndr-403/
      );
    } finally {
      SupportTicket.findById = origFindTicket;
      SupportTicketMessage.create = origMsgCreate;
      SupportTicket.findByIdAndUpdate = origTicketUpdate;
      SupportTicketMessage.findById = origMsgFind;
      Notification.create = origNotifCreate;
    }
  });

  it('Coding sync error classification maps GitHub 403 rate limits and LeetCode 429 rate limits cleanly instead of 500', async () => {
    assert.equal(resolveSyncErrorStatus({ statusCode: 429, message: 'rate limit' }), 429);
    assert.equal(resolveSyncErrorStatus(new Error('LeetCode API rate limit exceeded')), 429);
    assert.equal(resolveSyncErrorStatus(new Error('GitHub profile not found for: nobody')), 404);
    assert.equal(resolveSyncErrorStatus(new Error('GitHub authentication failed or token expired')), 503);
    assert.equal(resolveSyncErrorStatus(new Error('API error (502)')), 502);
    assert.equal(resolveSyncErrorStatus(new Error('Unexpected database glitch')), 500);

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({
        ok: false,
        status: 403,
        headers: new Headers({ 'x-ratelimit-remaining': '0' }),
        text: async () => JSON.stringify({ message: 'API rate limit exceeded' }),
      });
      await assert.rejects(
        () => fetchGithubMetrics('octocat'),
        (err) => err.message === 'GitHub API rate limit exceeded' && resolveSyncErrorStatus(err) === 429
      );

      globalThis.fetch = async () => ({
        ok: false,
        status: 429,
        headers: new Headers(),
        text: async () => 'Too Many Requests',
      });
      await assert.rejects(
        () => fetchLeetcodeMetrics('neal_wu'),
        (err) => err.message === 'LeetCode API rate limit exceeded' && resolveSyncErrorStatus(err) === 429
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Staging acceptance assertGithubSyncedProfile accepts SYNCED snapshots and rejects PARTIAL with redacted request failure details', () => {
    const synced = assertGithubSyncedProfile(
      {
        developerScore: 24,
        githubScore: 24,
        scoreBreakdown: { githubWeight: 0.55 },
        codingStats: { rawMetrics: { github: { calendarAvailable: true, prSearchAvailable: true } } },
        platformSyncStates: { github: { syncStatus: 'SYNCED', lastSuccessfulSync: new Date().toISOString() } },
      },
      { syncStatus: 'SYNCED', partial: false },
      'rndr-gh-synced'
    );
    assert.equal(synced.syncStatus, 'SYNCED');
    assert.equal(synced.githubWeight, 0.55);

    const samplePat = `${'ghp'}_secret123456`;
    assert.throws(
      () => assertGithubSyncedProfile(
        {
          developerScore: 18,
          scoreBreakdown: { githubWeight: 0.3 },
          codingStats: {
            rawMetrics: {
              github: {
                calendarAvailable: false,
                prSearchAvailable: false,
                calendarError: `GraphQL permissions insufficient with ${samplePat}`,
                prsError: 'GITHUB_TOKEN missing scope read:user',
                errorCode: 'INSUFFICIENT_PERMISSIONS',
              },
            },
          },
          platformSyncStates: { github: { syncStatus: 'PARTIAL', errorCode: 'INSUFFICIENT_PERMISSIONS' } },
        },
        { syncStatus: 'PARTIAL', partial: true },
        'rndr-gh-partial'
      ),
      (err) => (
        /status=PARTIAL/.test(err.message)
        && /GraphQL contributionCalendar:.*\[REDACTED_PAT\]/.test(err.message)
        && /GraphQL\/Search PR & issue analytics:.*server provider authorization/.test(err.message)
        && !err.message.includes(samplePat)
        && !err.message.includes('GITHUB_TOKEN')
      )
    );
  });

  it('Password reset promptHiddenLine parser and extractResetToken handle Windows bracketed paste, split ANSI chunks, Ctrl+V, wrapped URLs, and SafeLinks', () => {
    const hex64 = 'a1b2c3d4'.repeat(8);

    // 1. Single-chunk bracketed paste with internal newline + Enter
    const p1 = createHiddenInputParser();
    const c1 = consumeHiddenInputChunk(p1, `\u001b[200~https://scholr-board-staging.vercel.app/reset-password?token=\r\n${hex64}\u001b[201~\r`);
    assert.equal(c1.submitted, true);
    assert.equal(extractResetToken(p1.value), hex64);

    // 2. Split ESC CSI sequence across data chunks + Ctrl+V (\x16) control char
    const p2 = createHiddenInputParser();
    assert.equal(consumeHiddenInputChunk(p2, `\u0016\u001b[200~<https://scholr-board-staging.vercel.app/reset-password?token=${hex64}>\u001b`).submitted, false);
    assert.equal(consumeHiddenInputChunk(p2, '[201~').submitted, false);
    assert.equal(consumeHiddenInputChunk(p2, '\r').submitted, true);
    assert.equal(extractResetToken(p2.value), hex64);

    // 3. Empty Enter submits empty input without blocking
    const p3 = createHiddenInputParser();
    assert.equal(consumeHiddenInputChunk(p3, '\r').submitted, true);
    assert.equal(p3.value, '');

    // 4. Residual ANSI/SafeLinks/quoted URL extraction never forwards corrupted tokens
    assert.equal(
      extractResetToken(`https://scholr-board-staging.vercel.app/reset-password?token=${hex64}\u001b[201~`),
      hex64
    );
    assert.equal(
      extractResetToken(`https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(`https://scholr-board-staging.vercel.app/reset-password?token=${hex64}`)}&data=1`),
      hex64
    );
    assert.equal(extractResetToken('https://scholr-board-staging.vercel.app/login'), '');
  });

  it('authController.resetPassword trims token, logs redacted reason without leaking tokens, and distinguishes malformed vs expired vs consumed', async () => {
    const origFindOne = User.findOne;
    const origWarn = console.warn;
    const warnings = [];
    const hex64 = 'f0e1d2c3'.repeat(8);
    const hash64 = crypto.createHash('sha256').update(hex64).digest('hex');

    try {
      console.warn = (...args) => warnings.push(args.join(' '));
      const makeRes = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

      // 1. Malformed token (e.g. CSI wrapper or URL fragment) -> reason=malformed_format, hex64=false
      User.findOne = () => ({ select: async () => null });
      const r1 = makeRes();
      await resetPassword({ body: { token: 'bad[201~', password: 'ValidPassword123!' } }, r1);
      assert.equal(r1.statusCode, 400);
      assert.ok(warnings.some((w) => w.includes('reason=malformed_format') && w.includes('hex64=false') && !w.includes('bad[201~')));

      // 2. Expired 64-hex token -> reason=expired, hex64=true (zero token/hash printed)
      warnings.length = 0;
      let call = 0;
      User.findOne = () => ({
        select: async () => {
          call += 1;
          if (call === 1) return null;
          return { isActive: true, role: 'student', resetPasswordExpires: new Date(Date.now() - 10_000) };
        },
      });
      const r2 = makeRes();
      await resetPassword({ body: { token: `  ${hex64}  `, password: 'ValidPassword123!' } }, r2);
      assert.equal(r2.statusCode, 400);
      assert.ok(warnings.some((w) => w.includes('reason=expired') && w.includes('tokenLength=64') && w.includes('hex64=true')));
      assert.equal(warnings.some((w) => w.includes(hex64) || w.includes(hash64)), false);
    } finally {
      User.findOne = origFindOne;
      console.warn = origWarn;
    }
  });

  it('getPersonalizedRecommendations returns an array of structured items even when MOCK_AI returns a non-array object', async () => {
    const origProfileFindOne = Profile.findOne;
    const origActivityFind = Activity.find;
    const origMockAi = process.env.MOCK_AI;
    try {
      process.env.MOCK_AI = 'true';
      Profile.findOne = () => ({ populate: async () => ({ skills: ['JavaScript'], careerTrack: 'SDE' }) });
      Activity.find = () => ({ sort: () => ({ limit: () => ({ select: async () => [] }) }) });
      const res = {
        statusCode: 200,
        body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
      };
      await getPersonalizedRecommendations({ user: { _id: new mongoose.Types.ObjectId() } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body?.success, true);
      assert.ok(Array.isArray(res.body?.recommendations));
      assert.ok(res.body.recommendations.length > 0);
      for (const rec of res.body.recommendations) {
        assert.equal(typeof rec.text, 'string');
        assert.ok(rec.text.length > 0);
        assert.ok(['high', 'medium', 'low'].includes(rec.priority));
      }
    } finally {
      Profile.findOne = origProfileFindOne;
      Activity.find = origActivityFind;
      if (origMockAi === undefined) delete process.env.MOCK_AI;
      else process.env.MOCK_AI = origMockAi;
    }
  });

  it('Playwright config allows test discovery without replica env while globalSetup and execution fail closed', async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.SCHOLR_TEST_RUN_ID;
    delete cleanEnv.MONGODB_URI;
    delete cleanEnv.MONGODB_URI_TEST;
    delete cleanEnv.CI;

    const globalSetupHref = new URL('../../../testing/global-setup.js', import.meta.url).href;
    await assert.rejects(
      () => {
        try {
          execFileSync(
            process.execPath,
            ['--input-type=module', '-e', `import(${JSON.stringify(globalSetupHref)}).then((m) => m.default())`],
            { cwd: repoRoot, env: { ...cleanEnv, NODE_ENV: 'test' }, stdio: 'pipe', encoding: 'utf8' }
          );
          return Promise.resolve();
        } catch (err) {
          return Promise.reject(new Error(err.stderr || err.message));
        }
      },
      /A disposable test run ID and NODE_ENV=test are required/
    );

    const playwrightCli = path.join(repoRoot, 'testing/node_modules/playwright/cli.js');
    if (fs.existsSync(playwrightCli)) {
      const listOut = execFileSync(
        process.execPath,
        [playwrightCli, 'test', '-c', path.join(repoRoot, 'testing/playwright.config.js'), '--list'],
        { cwd: path.join(repoRoot, 'testing'), env: cleanEnv, stdio: 'pipe', encoding: 'utf8' }
      );
      assert.match(listOut, /\[chromium\]/);

      await assert.rejects(
        () => {
          try {
            execFileSync(
              process.execPath,
              [playwrightCli, 'test', '-c', path.join(repoRoot, 'testing/playwright.config.js')],
              { cwd: path.join(repoRoot, 'testing'), env: cleanEnv, stdio: 'pipe', encoding: 'utf8' }
            );
            return Promise.resolve();
          } catch (err) {
            return Promise.reject(new Error((err.stderr || '') + (err.stdout || '') || err.message));
          }
        },
        /A disposable test run ID and NODE_ENV=test are required/
      );

      const cfgHref = new URL('../../../testing/playwright.config.js', import.meta.url).href;
      const discoveryCfgOut = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `process.argv.push('test-server'); import(${JSON.stringify(cfgHref)}).then((m) => console.log(JSON.stringify({ hasWebServer: Boolean(m.default.webServer) })));`,
        ],
        { cwd: repoRoot, env: cleanEnv, stdio: 'pipe', encoding: 'utf8' }
      );
      assert.match(discoveryCfgOut, /"hasWebServer":false/);

      await assert.rejects(
        () => {
          try {
            execFileSync(
              process.execPath,
              [
                '--input-type=module',
                '-e',
                `process.argv.push('test-server'); await import(${JSON.stringify(cfgHref)});`,
              ],
              {
                cwd: repoRoot,
                env: { ...cleanEnv, MONGODB_URI_TEST: 'mongodb+srv://unsafe.example.com/test' },
                stdio: 'pipe',
                encoding: 'utf8',
              }
            );
            return Promise.resolve();
          } catch (err) {
            return Promise.reject(new Error((err.stderr || '') + (err.stdout || '') || err.message));
          }
        },
        /A disposable test run ID and NODE_ENV=test are required/
      );
    }
  });

  it('assertDashboardRecommendationsResponse validates normalized array responses and rejects non-array objects', () => {
    const validSummary = assertDashboardRecommendationsResponse({
      method: 'GET',
      pathname: '/ai/recommendations',
      status: 200,
      requestId: 'rndr-recs-ok',
      json: {
        success: true,
        degraded: false,
        recommendations: [
          { text: 'Build one production-style project.', priority: 'high', category: 'career' },
        ],
      },
    });
    assert.deepEqual(validSummary, { count: 1, degraded: false, requestId: 'rndr-recs-ok' });

    assert.throws(
      () => assertDashboardRecommendationsResponse({
        method: 'GET',
        pathname: '/ai/recommendations',
        status: 200,
        requestId: 'rndr-recs-obj',
        json: {
          success: true,
          recommendations: { recommendations: [{ text: 'Nested object shape', priority: 'medium' }] },
        },
      }),
      /must return success=true and a non-empty array.*type=object/
    );

    assert.throws(
      () => assertDashboardRecommendationsResponse({
        method: 'GET',
        pathname: '/ai/recommendations',
        status: 200,
        requestId: 'rndr-recs-empty',
        json: { success: true, recommendations: [] },
      }),
      /type=array\(0\)/
    );
  });

  it('verifyDashboardRecommendationsUi handles slow live responses, cached responses, API failures, navigation errors, and page closure without unhandled rejections', async () => {
    const createFakePage = ({
      cardVisible = false,
      cardText = '',
      priorityWaitReject = null,
    } = {}) => {
      const page = new EventEmitter();
      let closed = false;
      page.isClosed = () => closed;
      page.url = () => 'https://scholr-board-staging.vercel.app/student';
      page.close = async () => {
        if (!closed) {
          closed = true;
          page.emit('close');
        }
      };
      page._setCard = (visible, text) => {
        cardVisible = visible;
        cardText = text;
      };
      page.locator = () => ({
        filter: () => ({
          first: () => ({
            isVisible: async () => cardVisible,
            waitFor: async () => {
              if (!cardVisible) throw new Error('card not visible');
            },
            innerText: async () => cardText,
            getByText: () => ({
              first: () => ({
                waitFor: async () => {
                  if (priorityWaitReject) throw priorityWaitReject;
                  if (!/\b(HIGH|MEDIUM|LOW) PRIORITY\b/i.test(cardText)) {
                    throw new Error('priority badge missing');
                  }
                },
              }),
            }),
          }),
        }),
      });
      return page;
    };

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Slow live response arriving AFTER triggerNavigationFn resolves
      const slowPage = createFakePage();
      const slowPromise = verifyDashboardRecommendationsUi(slowPage, async () => {
        setTimeout(() => {
          slowPage._setCard(true, 'AI Smart Suggestions\nHIGH PRIORITY\nBuild an end-to-end project.');
          slowPage.emit('response', {
            url: () => 'https://scholrboard-staging.onrender.com/api/ai/recommendations',
            request: () => ({ method: () => 'GET' }),
            status: () => 200,
            headers: () => ({ 'rndr-id': 'rndr-slow-200' }),
            json: async () => ({
              success: true,
              degraded: false,
              recommendations: [{ text: 'Build an end-to-end project.', priority: 'high', category: 'career' }],
            }),
          });
        }, 25);
      }, { timeoutMs: 2000, uiTimeoutMs: 500 });
      const slowOut = await slowPromise;
      assert.deepEqual(slowOut, { source: 'api', count: 1, degraded: false, requestId: 'rndr-slow-200' });
      assert.equal(slowPage.listenerCount('response'), 0);
      assert.equal(slowPage.listenerCount('close'), 0);

      // 2. Cached dashboard UI when allowCached=true vs strict allowCached=false
      const cachedPage = createFakePage({
        cardVisible: true,
        cardText: 'AI Smart Suggestions\nMEDIUM PRIORITY\nCached recommendation card',
      });
      const cachedOut = await verifyDashboardRecommendationsUi(cachedPage, async () => {}, {
        allowCached: true,
        timeoutMs: 1000,
        phaseLabel: 'cached_case',
      });
      assert.deepEqual(cachedOut, {
        source: 'cache',
        rendered: true,
        count: null,
        degraded: false,
        requestId: 'cached',
      });

      await assert.rejects(
        () => verifyDashboardRecommendationsUi(cachedPage, async () => {}, {
          allowCached: false,
          timeoutMs: 40,
          phaseLabel: 'strict_no_cache_timeout',
        }),
        /Timed out after 40ms waiting for response in strict_no_cache_timeout/
      );

      const cachedErrorPage = createFakePage({
        cardVisible: true,
        cardText: 'AI Smart Suggestions\nAI recommendations unavailable',
      });
      await assert.rejects(
        () => verifyDashboardRecommendationsUi(cachedErrorPage, async () => {}, {
          allowCached: true,
          timeoutMs: 300,
          phaseLabel: 'cached_error_case',
        }),
        /rendered error state/
      );

      // 3. Navigation failure preserves original ERR_CONNECTION_RESET without masking via browser.close()
      let launchCalls = 0;
      const fakeChromium = {
        launch: async () => {
          launchCalls += 1;
          return {
            close: async () => {
              throw new Error('simulated close error must not mask root cause');
            },
          };
        },
      };
      const fakeNavPage = createFakePage();
      await assert.rejects(
        () => openStagingUiSession(
          fakeChromium,
          'https://scholr-board-staging.vercel.app',
          'https://scholrboard-staging.onrender.com/api',
          async () => {
            await verifyDashboardRecommendationsUi(
              fakeNavPage,
              async () => {
                throw new Error('page.goto: net::ERR_CONNECTION_RESET at https://scholr-board-staging.vercel.app/student');
              },
              { timeoutMs: 2000, phaseLabel: 'nav_reset_case' }
            );
          },
          { waitFn: async () => {} }
        ),
        (err) => /ERR_CONNECTION_RESET/.test(err.message) && !/Target page, context or browser has been closed/.test(err.message)
      );
      assert.ok(launchCalls >= 1);
      assert.equal(fakeNavPage.listenerCount('response'), 0);

      // 4. Browser/page closure mid-wait rejects explicitly and leaves zero listeners
      const closingPage = createFakePage();
      setTimeout(() => { closingPage.close(); }, 20);
      await assert.rejects(
        () => verifyDashboardRecommendationsUi(closingPage, async () => {}, {
          timeoutMs: 2000,
          phaseLabel: 'page_close_midwait',
        }),
        /Target page was closed during page_close_midwait/
      );
      assert.equal(closingPage.listenerCount('close'), 0);

      // 5. Backend API HTTP 502 fails immediately with status & requestId
      const apiFailPage = createFakePage();
      await assert.rejects(
        () => verifyDashboardRecommendationsUi(apiFailPage, async () => {
          apiFailPage.emit('response', {
            url: () => 'https://scholrboard-staging.onrender.com/api/ai/recommendations',
            request: () => ({ method: () => 'GET' }),
            status: () => 502,
            headers: () => ({ 'rndr-id': 'rndr-recs-502' }),
            json: async () => ({ success: false, message: 'Bad Gateway' }),
          });
        }, { timeoutMs: 1000 }),
        /got HTTP 502.*rndr-recs-502/
      );

      // Flush microtask queue so any deferred unhandledRejection would surface before assertion
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandled.length, 0, `Unexpected unhandledRejection(s): ${unhandled.map((e) => e?.message || e).join('; ')}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('getPersonalizedRecommendations degrades cleanly to DEFAULT_RECOMMENDATIONS within AI_RECOMMENDATIONS_TOTAL_BUDGET_MS on slow Gemini models', async () => {
    const origProfileFindOne = Profile.findOne;
    const origActivityFind = Activity.find;
    const origMockAi = process.env.MOCK_AI;
    const origBudget = process.env.AI_RECOMMENDATIONS_TOTAL_BUDGET_MS;
    const origGeminiKey = process.env.GEMINI_API_KEY;
    try {
      process.env.MOCK_AI = 'false';
      process.env.AI_RECOMMENDATIONS_TOTAL_BUDGET_MS = '35';
      process.env.GEMINI_API_KEY = 'synthetic-budget-test-key';
      Profile.findOne = () => ({ populate: async () => ({ skills: ['TypeScript'], careerTrack: 'SDE' }) });
      Activity.find = () => ({ sort: () => ({ limit: () => ({ select: async () => [] }) }) });
      setGeminiClientFactoryForTest(() => ({
        getGenerativeModel: () => ({
          generateContent: () => new Promise((_, reject) => {
            setTimeout(() => reject(Object.assign(new Error('Gemini model overloaded'), { status: 503 })), 25);
          }),
        }),
      }));

      const res = makeRes();
      await getPersonalizedRecommendations({ user: { _id: new mongoose.Types.ObjectId() } }, res);
      assert.equal(res.out.statusCode, 200);
      assert.equal(res.out.body?.success, true);
      assert.equal(res.out.body?.degraded, true);
      assert.ok(Array.isArray(res.out.body?.recommendations));
      assert.ok(res.out.body.recommendations.length > 0);
    } finally {
      setGeminiClientFactoryForTest(null);
      Profile.findOne = origProfileFindOne;
      Activity.find = origActivityFind;
      if (origMockAi === undefined) delete process.env.MOCK_AI;
      else process.env.MOCK_AI = origMockAi;
      if (origBudget === undefined) delete process.env.AI_RECOMMENDATIONS_TOTAL_BUDGET_MS;
      else process.env.AI_RECOMMENDATIONS_TOTAL_BUDGET_MS = origBudget;
      if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origGeminiKey;
    }
  });

  it('navigateWithRetry and openStagingUiSession recover from transient ERR_NETWORK_IO_SUSPENDED, report retries, preserve diagnostics, and keep non-idempotent flows unretried', async () => {
    assert.equal(matchTransientNavError(new Error('page.goto: net::ERR_NETWORK_IO_SUSPENDED at https://scholr-board-staging.vercel.app/login/faculty')), 'ERR_NETWORK_IO_SUSPENDED');
    assert.equal(matchTransientNavError(new Error('page.goto: net::ERR_NETWORK_CHANGED')), 'ERR_NETWORK_CHANGED');
    assert.equal(matchTransientNavError(new Error('Target page was closed')), null);

    // 1. Bounded recovery on transient ERR_NETWORK_IO_SUSPENDED + ERR_NETWORK_CHANGED with retry telemetry
    let gotoCalls = 0;
    const retries = [];
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const okPage = {
        isClosed: () => false,
        goto: async () => {
          gotoCalls += 1;
          if (gotoCalls === 1) throw new Error('page.goto: net::ERR_NETWORK_IO_SUSPENDED at https://scholr-board-staging.vercel.app/login/faculty');
          if (gotoCalls === 2) throw new Error('page.goto: net::ERR_NETWORK_CHANGED at https://scholr-board-staging.vercel.app/login/faculty');
          return { status: () => 200 };
        },
      };
      const navRes = await navigateWithRetry(okPage, 'https://scholr-board-staging.vercel.app/login/faculty', {
        maxAttempts: 3,
        baseDelayMs: 5,
        phaseLabel: 'faculty_login_nav',
        onRetry: (evt) => retries.push(evt),
        waitFn: async () => {},
      });
      assert.equal(navRes.status(), 200);
      assert.equal(gotoCalls, 3);
      assert.equal(retries.length, 2);
      assert.deepEqual(retries.map((r) => [r.attempt, r.code]), [[1, 'ERR_NETWORK_IO_SUSPENDED'], [2, 'ERR_NETWORK_CHANGED']]);
      assert.equal(warnings.filter((w) => w.includes('[RETRY faculty_login_nav]')).length, 2);

      // 2. Exhausting retries preserves original ERR_NETWORK_IO_SUSPENDED diagnostics and retryTrail
      const failingPage = {
        isClosed: () => false,
        goto: async () => {
          throw new Error('page.goto: net::ERR_NETWORK_IO_SUSPENDED at https://scholr-board-staging.vercel.app/login/faculty');
        },
      };
      await assert.rejects(
        () => navigateWithRetry(failingPage, 'https://scholr-board-staging.vercel.app/login/faculty', {
          maxAttempts: 3,
          baseDelayMs: 1,
          phaseLabel: 'faculty_exhausted',
          waitFn: async () => {},
        }),
        (err) => /after 3 attempts in faculty_exhausted/.test(err.message)
          && /ERR_NETWORK_IO_SUSPENDED/.test(err.message)
          && Array.isArray(err.retryTrail)
          && err.retryTrail.length === 3
      );

      // 3. Non-transient error fails immediately on attempt 1 with zero retries
      let nonTransientCalls = 0;
      const nonTransientPage = {
        isClosed: () => false,
        goto: async () => {
          nonTransientCalls += 1;
          throw new Error('Cannot navigate to invalid URL');
        },
      };
      await assert.rejects(
        () => navigateWithRetry(nonTransientPage, 'bad-url', { maxAttempts: 3, waitFn: async () => {} }),
        /Cannot navigate to invalid URL/
      );
      assert.equal(nonTransientCalls, 1);

      // 4. openStagingUiSession retries read-only flow once when allowSessionRetry=true,
      //    and NEVER retries non-idempotent flows when allowSessionRetry=false (e.g., reset password submit)
      let readOnlyLaunches = 0;
      const readOnlyResult = await openStagingUiSession(
        {
          launch: async () => {
            readOnlyLaunches += 1;
            return { close: async () => {} };
          },
        },
        'https://scholr-board-staging.vercel.app',
        'https://scholrboard-staging.onrender.com/api',
        async () => {
          if (readOnlyLaunches === 1) throw new Error('page.goto: net::ERR_NETWORK_IO_SUSPENDED');
          return { recovered: true };
        },
        { allowSessionRetry: true, waitFn: async () => {}, retryDelayMs: 1, phaseLabel: 'readonly_ui_test' }
      );
      assert.deepEqual(readOnlyResult, { recovered: true });
      assert.equal(readOnlyLaunches, 2);

      let resetLaunches = 0;
      await assert.rejects(
        () => openStagingUiSession(
          {
            launch: async () => {
              resetLaunches += 1;
              return { close: async () => {} };
            },
          },
          'https://scholr-board-staging.vercel.app',
          'https://scholrboard-staging.onrender.com/api',
          async () => {
            throw new Error('POST /api/auth/reset-password failed: net::ERR_NETWORK_IO_SUSPENDED');
          },
          { allowSessionRetry: false, waitFn: async () => {}, phaseLabel: 'reset_no_retry' }
        ),
        /ERR_NETWORK_IO_SUSPENDED/
      );
      assert.equal(resetLaunches, 1);

      // 5. matchTransientNavError recognizes page.goto Timeout (NAV_TIMEOUT) & transport drops, rejects non-goto waits
      assert.equal(
        matchTransientNavError(new Error('page.goto: Timeout 25000ms exceeded.\nNavigating to https://scholr-board-staging.vercel.app/login/faculty, waiting until domcontentloaded')),
        'NAV_TIMEOUT'
      );
      assert.equal(matchTransientNavError(new Error('page.goto: net::ERR_CONNECTION_TIMED_OUT')), 'ERR_CONNECTION_TIMED_OUT');
      assert.equal(matchTransientNavError(new Error('locator.waitFor: Timeout 15000ms exceeded')), null);
      assert.equal(sanitizeDiagnosticUrl('https://scholr-board-staging.vercel.app/reset-password?token=secret123#frag'), 'https://scholr-board-staging.vercel.app/reset-password');

      // 6. navigateWithRetry recovers from page.goto Timeout 25000ms, attaches sanitized navDiag (stripping query tokens)
      let timeoutAttempts = 0;
      const timeoutPage = {
        isClosed: () => false,
        url: () => 'https://scholr-board-staging.vercel.app/reset-password?token=topsecret999',
        goto: async () => {
          timeoutAttempts += 1;
          if (timeoutAttempts === 1) throw new Error('page.goto: Timeout 25000ms exceeded.');
          return { status: () => 200 };
        },
      };
      const recoveredTimeoutRes = await navigateWithRetry(timeoutPage, 'https://scholr-board-staging.vercel.app/reset-password?token=topsecret999', {
        maxAttempts: 2,
        baseDelayMs: 1,
        phaseLabel: 'unit_nav_timeout_recovery',
        waitFn: async () => {},
      });
      assert.equal(recoveredTimeoutRes.status(), 200);
      assert.equal(timeoutAttempts, 2);

      const alwaysTimeoutPage = {
        isClosed: () => false,
        url: () => 'https://scholr-board-staging.vercel.app/login/faculty?token=leakedcheck',
        goto: async () => {
          throw new Error('page.goto: Timeout 25000ms exceeded.');
        },
      };
      await assert.rejects(
        () => navigateWithRetry(alwaysTimeoutPage, 'https://scholr-board-staging.vercel.app/login/faculty?token=leakedcheck', {
          maxAttempts: 2,
          baseDelayMs: 1,
          phaseLabel: 'unit_nav_timeout_exhausted',
          waitFn: async () => {},
        }),
        (err) => {
          assert.match(err.message, /NAV_TIMEOUT/);
          assert.match(err.message, /\[navDiag=/);
          assert.doesNotMatch(err.message, /leakedcheck/);
          assert.equal(err.isReadOnlyNavigationError, true);
          return true;
        }
      );

      // 7. openStagingUiSession retries read-only NAV_TIMEOUT before mutations, and NEVER retries after markStateChangingAction()
      let readOnlyTimeoutLaunches = 0;
      const recoveredReadOnly = await openStagingUiSession(
        {
          launch: async () => {
            readOnlyTimeoutLaunches += 1;
            return { close: async () => {} };
          },
        },
        'https://scholr-board-staging.vercel.app',
        'https://scholrboard-staging.onrender.com/api',
        async () => {
          if (readOnlyTimeoutLaunches === 1) {
            const err = new Error('page.goto: Timeout 25000ms exceeded.');
            err.isReadOnlyNavigationError = true;
            throw err;
          }
          return { recoveredAfterTimeout: true };
        },
        { allowSessionRetry: true, waitFn: async () => {}, retryDelayMs: 1, phaseLabel: 'readonly_timeout_retry' }
      );
      assert.deepEqual(recoveredReadOnly, { recoveredAfterTimeout: true });
      assert.equal(readOnlyTimeoutLaunches, 2);

      let postMutationLaunches = 0;
      await assert.rejects(
        () => openStagingUiSession(
          {
            launch: async () => {
              postMutationLaunches += 1;
              return { close: async () => {} };
            },
          },
          'https://scholr-board-staging.vercel.app',
          'https://scholrboard-staging.onrender.com/api',
          async (_browser, { markStateChangingAction }) => {
            markStateChangingAction();
            const err = new Error('page.goto: net::ERR_NETWORK_IO_SUSPENDED after POST submit');
            err.isReadOnlyNavigationError = true;
            throw err;
          },
          { allowSessionRetry: true, waitFn: async () => {}, retryDelayMs: 1, phaseLabel: 'post_mutation_no_retry' }
        ),
        /ERR_NETWORK_IO_SUSPENDED/
      );
      assert.equal(postMutationLaunches, 1);

      // 8. waitForPortalLoginReady verifies portal readiness separately and rejects error boundaries cleanly
      const mkReadyPage = (boundaryCount) => ({
        url: () => 'https://scholr-board-staging.vercel.app/login/faculty',
        waitForURL: async () => {},
        getByTestId: () => ({ count: async () => boundaryCount }),
        getByRole: () => ({ waitFor: async () => {} }),
        locator: (sel) => ({
          waitFor: async () => {},
          innerText: async () => (sel === '.auth-overlay-title' ? 'Faculty access' : ''),
          allInnerTexts: async () => ['Faculty access'],
        }),
      });
      await waitForPortalLoginReady(mkReadyPage(0), 'faculty', { phaseLabel: 'unit_ready_ok' });
      await assert.rejects(
        () => waitForPortalLoginReady(mkReadyPage(1), 'faculty', { phaseLabel: 'unit_ready_boundary' }),
        /Login page readiness failed for role "faculty".*RouteErrorBoundary rendered fallback UI/
      );

      // 9. Critical-path HTML/overlay optimizations stay intact
      const indexHtml = fs.readFileSync(path.join(repoRoot, 'client/index.html'), 'utf8');
      const authOverlaySrc = fs.readFileSync(path.join(repoRoot, 'client/src/components/auth/AuthOverlay.jsx'), 'utf8');
      const headWithoutNoscript = indexHtml.replace(/<noscript>[\s\S]*?<\/noscript>/gi, '');
      assert.equal(/<link[^>]+fonts\.googleapis\.com/i.test(headWithoutNoscript), false);
      assert.equal(authOverlaySrc.includes('<LandingPage />'), false);
    } finally {
      console.warn = origWarn;
    }
  });

  it('--ui-only CLI validation rejects conflicting targeted flags and missing Step 7 credentials before launching Playwright', () => {
    const scriptPath = path.join(repoRoot, 'testing/scripts/verify-staging-acceptance.mjs');
    const baseEnv = {
      ...process.env,
      SCHOLR_QA_STAGING_API_URL: 'https://scholrboard-staging.onrender.com/api',
      SCHOLR_QA_STAGING_FRONTEND_URL: 'https://scholr-board-staging.vercel.app',
      QA_ADMIN_EMAIL: '',
      QA_ADVISOR_EMAIL: '',
      QA_COORDINATOR_EMAIL: '',
      SCHOLR_QA_STUDENT_EMAIL: '',
      QA_SEED_PASSWORD: '',
    };

    const conflict = spawnSync(process.execPath, [scriptPath, '--ui-only', '--reset-only'], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /Specify only one targeted mode flag/);

    const missingCreds = spawnSync(process.execPath, [scriptPath, '--ui-only'], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.equal(missingCreds.status, 1);
    assert.match(missingCreds.stderr, /Missing required QA acceptance credential env: adminEmail/);

    const extendedMissingCoord = spawnSync(process.execPath, [scriptPath, '--extended-ui-only'], {
      cwd: repoRoot,
      env: { ...baseEnv, SCHOLR_QA_STUDENT_EMAIL: 'stu@example.com', QA_SEED_PASSWORD: 'secret' },
      encoding: 'utf8',
    });
    assert.equal(extendedMissingCoord.status, 1);
    assert.match(extendedMissingCoord.stderr, /Missing required QA acceptance credential env: coordinatorEmail/);

    const aiCoachMissingStudent = spawnSync(process.execPath, [scriptPath, '--ai-coach-only'], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.equal(aiCoachMissingStudent.status, 1);
    assert.match(aiCoachMissingStudent.stderr, /Missing required QA acceptance credential env: studentEmail/);

    const resumeMissingStudent = spawnSync(process.execPath, [scriptPath, '--resume-only'], {
      cwd: repoRoot,
      env: { ...baseEnv, SCHOLR_QA_STUDENT_EMAIL: 'stu@example.com' },
      encoding: 'utf8',
    });
    assert.equal(resumeMissingStudent.status, 1);
    assert.match(resumeMissingStudent.stderr, /Missing required QA acceptance credential env: studentPass/);

    const modeConflict = spawnSync(process.execPath, [scriptPath, '--ai-coach-only', '--resume-only'], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.equal(modeConflict.status, 1);
    assert.match(modeConflict.stderr, /Specify only one targeted mode flag/);
  });

  it('Coordinator routing/gating, resume state sync, withdrawal 410 guards, and Render-first Vercel gating hold in source', () => {
    const coordDash = fs.readFileSync(path.join(repoRoot, 'client/src/pages/CoordinatorDashboard.jsx'), 'utf8');
    const facDash = fs.readFileSync(path.join(repoRoot, 'client/src/pages/FacultyDashboard.jsx'), 'utf8');
    const facOd = fs.readFileSync(path.join(repoRoot, 'client/src/pages/FacultyOdApprovals.jsx'), 'utf8');
    const facApp = fs.readFileSync(path.join(repoRoot, 'client/src/pages/FacultyApprovals.jsx'), 'utf8');
    const resumePage = fs.readFileSync(path.join(repoRoot, 'client/src/pages/ResumeAnalyzerPage.jsx'), 'utf8');
    const odCtrl = fs.readFileSync(path.join(repoRoot, 'server/controllers/odController.js'), 'utf8');
    const uploadCtrl = fs.readFileSync(path.join(repoRoot, 'server/controllers/uploadController.js'), 'utf8');
    const vercelCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'client/vercel.json'), 'utf8'));

    assert.equal(/onClick=\{\(\) => navigate\('\/faculty\/od-approvals'\)\}>[\s\S]{0,260}Pending OD Requests/.test(coordDash), true);
    assert.equal(/onClick=\{\(\) => navigate\('\/faculty\/approvals'\)\}>[\s\S]{0,260}Pending OD Requests/.test(coordDash), false);
    assert.equal(/export function FacultyDashboard\(\)[\s\S]*if \(isCoordinator\)\s*\{\s*return <CoordinatorDashboard \/>;\s*\}\s*return <AdvisorDashboard \/>;/.test(facDash), true);
    assert.equal(facOd.includes('Advisor review only'), true);
    assert.equal(facApp.includes('Advisor review only'), true);
    assert.equal(odCtrl.includes("populate('studentId', 'name studentId department semester advisorId')"), true);
    assert.equal(resumePage.includes('analysis.isCurrent'), true);
    assert.equal(resumePage.includes('busyAction'), true);
    assert.equal(resumePage.includes('versionActionLockRef'), true);
    assert.equal(resumePage.includes('disabled={Boolean(busyAction)}'), true);
    assert.equal(resumePage.includes('disabled={busyActionId ==='), false);
    assert.equal(uploadCtrl.includes("res.status(410).send('Document withdrawn')"), true);
    assert.equal(vercelCfg.git?.deploymentEnabled?.main, false);
    assert.equal(vercelCfg.git?.deploymentEnabled?.['release/v14-stabilization'], false);
  });

  it('authSession rejects mismatched/expired cached role claims and prevents unauthorized portal flash', () => {
    const mkToken = (payloadObj) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      return `${h}.${p}.fakesig`;
    };
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const coordToken = mkToken({ userId: 'u_coord_1', role: 'faculty', facultyLevel: 'coordinator', exp: futureExp });
    const expiredToken = mkToken({ userId: 'u_coord_1', role: 'admin', exp: Math.floor(Date.now() / 1000) - 60 });

    assert.equal(parseJwtPayload(coordToken)?.role, 'faculty');
    assert.equal(parseJwtPayload('not-a-jwt'), null);

    // Matching valid cache stays fast
    const okState = getValidatedCachedUser(coordToken, { _id: 'u_coord_1', role: 'faculty', facultyLevel: 'coordinator' });
    assert.equal(okState.tokenValid, true);
    assert.equal(okState.user?.role, 'faculty');

    // Stale or tampered admin cache alongside faculty JWT MUST drop cached user until /auth/me resolves
    const tampered = getValidatedCachedUser(coordToken, { _id: 'u_coord_1', role: 'admin' });
    assert.equal(tampered.tokenValid, true);
    assert.equal(tampered.user, null);
    assert.equal(tampered.reason, 'role_mismatch');

    // Expired token clears stale cache synchronously
    let cleared = false;
    const expiredInit = getSafeInitialAuthState(
      () => expiredToken,
      () => ({ _id: 'u_coord_1', role: 'admin' }),
      () => { cleared = true; }
    );
    assert.equal(cleared, true);
    assert.equal(expiredInit.user, null);
    assert.equal(expiredInit.loading, false);
  });

  it('assertRoleRouteBlocked waits for async redirect settlement and emits sanitized diagnostics on failure', async () => {
    const createMockPage = (redirectDelayMs, leakedTexts = []) => {
      const listeners = { request: [], response: [] };
      let currentUrl = 'https://scholr-board-staging.vercel.app/faculty';
      return {
        on: (evt, fn) => listeners[evt]?.push(fn),
        off: (evt, fn) => {
          listeners[evt] = (listeners[evt] || []).filter((f) => f !== fn);
        },
        url: () => currentUrl,
        goto: async (url) => {
          currentUrl = url;
          if (redirectDelayMs !== null) {
            setTimeout(() => {
              currentUrl = 'https://scholr-board-staging.vercel.app/faculty';
            }, redirectDelayMs);
          }
          return { status: () => 200 };
        },
        waitForURL: async (predicate, { timeout = 2000 } = {}) => {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (predicate(new URL(currentUrl))) return;
            await new Promise((r) => setTimeout(r, 15));
          }
          throw new Error(`waitForURL timeout at ${currentUrl}`);
        },
        locator: () => ({
          waitFor: async () => {},
          allInnerTexts: async () => (currentUrl.endsWith('/admin') ? ['Admin Dashboard'] : ['Department Coordinator Portal']),
          innerText: async () => leakedTexts.join(' '),
        }),
        evaluate: async () => ({ role: 'faculty', facultyLevel: 'coordinator' }),
      };
    };

    // Async redirect after domcontentloaded (120ms later) must PASS cleanly
    const asyncRedirectPage = createMockPage(120);
    const settled = await assertRoleRouteBlocked(asyncRedirectPage, 'https://scholr-board-staging.vercel.app/admin', {
      phaseLabel: 'unit_async_redirect',
      expectedRole: 'faculty',
      expectedFacultyLevel: 'coordinator',
      forbiddenPrefix: '/admin',
      expectedSettledPrefix: '/faculty',
      expectedHeading: 'Department Coordinator Portal',
      timeoutMs: 1000,
    });
    assert.equal(settled.initialPathname, '/admin');
    assert.equal(settled.finalPathname, '/faculty');

    // Never redirecting away from /admin must fail with sanitized role & path diagnostics (no secrets)
    const stuckAdminPage = createMockPage(null);
    await assert.rejects(
      () => assertRoleRouteBlocked(stuckAdminPage, 'https://scholr-board-staging.vercel.app/admin', {
        phaseLabel: 'unit_stuck_admin',
        expectedRole: 'faculty',
        expectedFacultyLevel: 'coordinator',
        forbiddenPrefix: '/admin',
        expectedSettledPrefix: '/faculty',
        expectedHeading: 'Department Coordinator Portal',
        timeoutMs: 120,
      }),
      (err) => {
        assert.match(err.message, /did not settle to \/faculty/);
        assert.match(err.message, /"expectedRole":"faculty"/);
        assert.match(err.message, /"actualRole":"faculty"/);
        assert.match(err.message, /"finalPathname":"\/admin"/);
        assert.doesNotMatch(err.message, /Bearer|password|token/i);
        return true;
      }
    );

    // Leaked forbidden text on settled page must also reject cleanly
    const leakedDomPage = createMockPage(20, ['Admin Portal']);
    await assert.rejects(
      () => assertRoleRouteBlocked(leakedDomPage, 'https://scholr-board-staging.vercel.app/admin', {
        phaseLabel: 'unit_leaked_dom',
        expectedRole: 'faculty',
        expectedFacultyLevel: 'coordinator',
        forbiddenPrefix: '/admin',
        expectedSettledPrefix: '/faculty',
        expectedHeading: 'Department Coordinator Portal',
        timeoutMs: 500,
      }),
      /Forbidden portal text "Admin Portal"/
    );
  });

  it('matchApiEndpointResponse, awaitResponseAcrossAction, extractRenderableChatSnippet, and cleanupUploadedResumeIds avoid Response.method misuse and duplicate cleanups', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Playwright Response shape has request().method() and NEVER exposes Response.method()
      const pwResponseWithTrap = {
        url: () => 'https://scholrboard-staging.onrender.com/api/ai/chat',
        request: () => ({
          method: () => 'POST',
          postDataJSON: () => ({ message: 'follow-up', conversationId: 'conv_abc_123' }),
        }),
        status: () => 200,
        headers: () => ({ 'rndr-id': 'rndr-chat-2' }),
        json: async () => ({ success: true, response: 'Revise DBMS, OS, and SQL.' }),
      };
      Object.defineProperty(pwResponseWithTrap, 'method', {
        get() {
          throw new Error('Response.method() must never be accessed when Response.request() exists');
        },
      });

      assert.equal(
        matchApiEndpointResponse(pwResponseWithTrap, '/api/ai/chat', 'POST', 'https://scholrboard-staging.onrender.com/api'),
        true
      );
      assert.equal(
        matchApiEndpointResponse(pwResponseWithTrap, '/api/ai/chat', 'GET', 'https://scholrboard-staging.onrender.com/api'),
        false
      );
      assert.equal(
        matchApiEndpointResponse(pwResponseWithTrap, '/api/ai/chat', 'POST', 'https://other-origin.example.com/api'),
        false
      );

      // Unrelated suffix / collection routes must not false-match
      const listResponse = {
        url: () => 'https://scholrboard-staging.onrender.com/api/upload/resume/analyses',
        request: () => ({ method: () => 'POST' }),
      };
      const chatsResponse = {
        url: () => 'https://scholrboard-staging.onrender.com/api/ai/chats',
        request: () => ({ method: () => 'POST' }),
      };
      const prodChatResponse = {
        url: () => 'https://scholrboard.onrender.com/api/ai/chat',
        request: () => ({ method: () => 'POST' }),
      };
      assert.equal(matchApiEndpointResponse(listResponse, '/api/upload/resume', 'POST', 'https://scholrboard-staging.onrender.com/api'), false);
      assert.equal(matchApiEndpointResponse(chatsResponse, '/api/ai/chat', 'POST', 'https://scholrboard-staging.onrender.com/api'), false);
      assert.equal(matchApiEndpointResponse(prodChatResponse, '/api/ai/chat', 'POST', 'https://scholrboard-staging.onrender.com/api'), false);

      // 2. awaitResponseAcrossAction skips unrelated traffic and preserves requestPostData on match
      const fakePage = new EventEmitter();
      fakePage.isClosed = () => false;
      fakePage.url = () => 'https://scholr-board-staging.vercel.app/student/ai-chat';
      fakePage.context = () => new EventEmitter();

      const { matched } = await awaitResponseAcrossAction(fakePage, {
        predicate: (r) => matchApiEndpointResponse(r, '/api/ai/chat', 'POST', 'https://scholrboard-staging.onrender.com/api'),
        actionFn: async () => {
          fakePage.emit('response', {
            url: () => 'https://scholrboard-staging.onrender.com/api/ai/recommendations',
            request: () => ({ method: () => 'GET' }),
            status: () => 200,
            headers: () => ({}),
          });
          fakePage.emit('response', chatsResponse);
          fakePage.emit('response', pwResponseWithTrap);
        },
        timeoutMs: 1000,
        phaseLabel: 'unit_ai_chat_turn_2',
      });
      assert.equal(matched.status, 200);
      assert.equal(matched.requestMethod, 'POST');
      assert.equal(matched.requestId, 'rndr-chat-2');
      assert.deepEqual(matched.requestPostData, { message: 'follow-up', conversationId: 'conv_abc_123' });
      assert.equal(fakePage.listenerCount('response'), 0);
      assert.equal(fakePage.listenerCount('request'), 0);
      assert.equal(fakePage.listenerCount('requestfailed'), 0);

      // 2b. Timeout diagnostics clearly report whether request was never issued, stayed pending, or failed
      await assert.rejects(
        () => awaitResponseAcrossAction(fakePage, {
          predicate: (r) => matchApiEndpointResponse(r, '/api/documents/resume/res_none', 'DELETE', 'https://scholrboard-staging.onrender.com/api'),
          actionFn: async () => {},
          timeoutMs: 25,
          phaseLabel: 'unit_never_issued',
        }),
        /requestIssued=false, requestCount=0, failedCount=0, pendingCount=0, matchedResponse=false/
      );
      await assert.rejects(
        () => awaitResponseAcrossAction(fakePage, {
          predicate: (r) => matchApiEndpointResponse(r, '/api/documents/resume/res_pending', 'DELETE', 'https://scholrboard-staging.onrender.com/api'),
          actionFn: async () => {
            fakePage.emit('request', {
              url: () => 'https://scholrboard-staging.onrender.com/api/documents/resume/res_pending?secret=hide',
              method: () => 'DELETE',
            });
          },
          timeoutMs: 25,
          phaseLabel: 'unit_pending_req',
        }),
        /requestIssued=true, requestCount=1, failedCount=0, pendingCount=1, matchedResponse=false/
      );
      await assert.rejects(
        () => awaitResponseAcrossAction(fakePage, {
          predicate: (r) => matchApiEndpointResponse(r, '/api/documents/resume/res_fail', 'DELETE', 'https://scholrboard-staging.onrender.com/api'),
          actionFn: async () => {
            const req = {
              url: () => 'https://scholrboard-staging.onrender.com/api/documents/resume/res_fail?token=redact',
              method: () => 'DELETE',
              failure: () => ({ errorText: 'net::ERR_FAILED' }),
            };
            fakePage.emit('request', req);
            fakePage.emit('requestfailed', req);
          },
          timeoutMs: 25,
          phaseLabel: 'unit_failed_req',
        }),
        (err) => /requestIssued=true, requestCount=1, failedCount=1, pendingCount=0, matchedResponse=false, requestFailed=\[DELETE \/api\/documents\/resume\/res_fail: net::ERR_FAILED\]/.test(err.message)
          && !err.message.includes('redact')
      );
      assert.equal(fakePage.listenerCount('request'), 0);
      assert.equal(fakePage.listenerCount('requestfailed'), 0);

      // 3. Action throwing mid-flight never leaks an unhandledRejection
      await assert.rejects(
        () => awaitResponseAcrossAction(fakePage, {
          predicate: (r) => matchApiEndpointResponse(r, '/api/ai/chat', 'POST', 'https://scholrboard-staging.onrender.com/api'),
          actionFn: async () => {
            throw new Error('click intercepted');
          },
          timeoutMs: 1000,
          phaseLabel: 'unit_action_throws',
        }),
        /Action failed in unit_action_throws: click intercepted/
      );

      // 4. extractRenderableChatSnippet stays on a single rendered Markdown line
      assert.equal(
        extractRenderableChatSnippet('### Deloitte Role\n- **Analyst Trainee** in Systems Engineering'),
        'Deloitte Role'
      );
      assert.equal(
        extractRenderableChatSnippet('Focus on SQL joins, REST APIs, and System Design basics.'),
        'Focus on SQL joins,'
      );
      assert.equal(extractRenderableChatSnippet(''), '');

      // 5. cleanupUploadedResumeIds skips already-withdrawn IDs and deduplicates orphans
      const deletedCalls = [];
      const cleanupSummary = await cleanupUploadedResumeIds({
        apiBase: 'https://scholrboard-staging.onrender.com/api',
        uploadedIds: ['res_1', 'res_2', 'res_3', 'res_2'],
        withdrawnIds: new Set(['res_1', 'res_2']),
        token: 'tok-safe',
        requestFn: async (_base, pathname, opts) => {
          deletedCalls.push({ pathname, method: opts.method });
          return { status: 202 };
        },
      });
      assert.deepEqual(cleanupSummary.skipped, ['res_1', 'res_2']);
      assert.deepEqual(cleanupSummary.attempted, ['res_3']);
      assert.deepEqual(deletedCalls, [{ pathname: '/documents/resume/res_3', method: 'DELETE' }]);

      await new Promise((r) => setTimeout(r, 25));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
