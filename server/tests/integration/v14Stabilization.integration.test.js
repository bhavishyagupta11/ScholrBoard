import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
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
import { withdrawDocument, processDeletion, processDueDeletions } from '../../services/documentDeletion.js';
import { createActivity } from '../../controllers/activityController.js';
import { createOdRequest } from '../../controllers/odController.js';
import { verifyAcademics } from '../../controllers/profileController.js';
import { getSystemAnalytics } from '../../controllers/analyticsController.js';
import { sendChatMessage, extractCertificate, setGeminiClientFactoryForTest } from '../../controllers/aiController.js';
import { documentBufferCache } from '../../utils/documentBufferCache.js';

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
});
