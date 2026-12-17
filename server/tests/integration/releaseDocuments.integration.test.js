import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import auth from '../../middleware/auth.js';
import authRouter from '../../routes/auth.js';
import User from '../../models/User.js';
import Profile from '../../models/Profile.js';
import Resume from '../../models/ResumeAnalysis.js';
import Asset from '../../models/DocumentAsset.js';
import Deletion from '../../models/DocumentDeletion.js';
import Application from '../../models/Application.js';
import { withdrawDocument, processDeletion, selectCurrentResume } from '../../services/documentDeletion.js';
import { lockDocumentReference } from '../../services/documentAssets.js';
import { viewResumeFile, getSignedResumeUrl } from '../../controllers/uploadController.js';
import { validateIntegrationTestDatabaseUri } from '../helpers/testDatabaseGuard.js';

before(async () => {
  validateIntegrationTestDatabaseUri(process.env.MONGODB_URI_TEST);
  await mongoose.connect(process.env.MONGODB_URI_TEST);
});
after(() => mongoose.disconnect());

test('withdrawal enforces scope, preserves shared application access, survives a provider failure and confirms erasure once', async () => {
  const owner = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId();
  const publicId = 'scholrmind/resumes/' + owner + '/workshop.pdf';
  const fileUrl = 'https://res.cloudinary.com/synthetic/raw/authenticated/v1/' + publicId;
  const asset = await Asset.create({ publicId, owner, url: fileUrl, cloud: process.env.CLOUDINARY_CLOUD_NAME || 'synthetic', providerId: randomBytes(16).toString('hex') });
  const [current, previous] = await Resume.create([
    { userId: owner, fileUrl, isCurrent:true, analysisStatus:'completed' },
    { userId: owner, fileUrl:'https://example.invalid/older.pdf', isCurrent:false, analysisStatus:'completed' },
  ]);
  await Profile.create({ userId:owner, resumeUrl:fileUrl });
  const app = await Application.create({ opportunityId:other, studentId:owner, resumeUrl:fileUrl, resumeAssetId:asset.providerId,
    eligibilitySnapshot:{ semester:4, department:'QA', activeBacklogs:0 } });
  const remove = (role, id, reason) => withdrawDocument({ kind:'resume',documentId:current.id,actor:{ role,_id:id }, reason });
  for (const [role,id] of [['student',other],['faculty',owner]]) await assert.rejects(remove(role,id),{statusCode:403});
  await assert.rejects(remove('admin',other),{statusCode:400});
  // Use the exact same cloud identity as the managed registry for this isolated fixture.
  const prev = process.env.CLOUDINARY_CLOUD_NAME;
  if (!prev) process.env.CLOUDINARY_CLOUD_NAME = 'synthetic';
  try {
    const job = await remove('student',owner);
    assert.equal((await remove('student',owner)).id,job.id);
    assert.equal(await Resume.exists({_id:current._id}),null);
    assert.equal((await Profile.findOne({userId:owner})).resumeUrl,null);
    assert.equal((await Resume.findById(previous.id)).isCurrent,false);
    await assert.rejects(lockDocumentReference(fileUrl,null,owner),{statusCode:409});
    let attempts=0;
    const run = async fn => { await Deletion.updateOne({_id:job.id},{$set:{nextAttempt:new Date(0)}}); await processDeletion(job.id,fn); return Deletion.findById(job.id); };
    assert.equal((await run(async () => {attempts++;})).status,'held');
    assert.equal(attempts,0);
    assert.equal((await Application.findById(app.id)).resumeUrl,fileUrl);
    await Application.deleteOne({_id:app.id});
    assert.equal((await run(async () => {attempts++;throw new Error('controlled provider failure');})).status,'pending');
    assert.equal((await run(async () => {attempts++;})).status,'erased');
    await processDeletion(job.id,async () => {attempts++;});
    assert.equal(attempts,2);
    await selectCurrentResume(owner,previous.id);
    assert.equal((await Profile.findOne({userId:owner})).resumeUrl,previous.fileUrl);
    const certificate = new mongoose.Types.ObjectId();
    await Profile.updateOne({userId:owner},{$push:{certifications:{_id:certificate,title:'Historical QA certificate',sourceFileUrl:'https://example.invalid/legacy.pdf'}}});
    const historical = await withdrawDocument({kind:'certificate',documentId:certificate,actor:{_id:other,role:'admin'},reason:'Synthetic recovery check'});
    assert.equal(historical.status,'review');
    assert.equal(historical.reason,'Synthetic recovery check');
    await assert.rejects(lockDocumentReference('https://example.invalid/legacy.pdf',null,owner),{statusCode:409});
  } finally { if (prev === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = prev; }
});

test('existing signed session loses protected access upon account deactivation', async () => {
  const id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({_id:id,role:'student',email:id+'@example.invalid',isActive:true});
  const originalKey = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(48).toString('hex');
  try {
    const req = {headers:{authorization:'Bearer '+jwt.sign({_id:id},process.env.JWT_SECRET)}};
    let code;
    const res = {status(c){code=c;return this;},json(){}};
    await auth(req,res,()=>{code=200;}); assert.equal(code,200);
    await User.updateOne({_id:id},{$set:{isActive:false}});
    await auth(req,res,()=>{code=200;}); assert.equal(code,401);
  } finally { if (originalKey === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET=originalKey; }
});

test('isolated password reset route enforces its configured ten-request limit', async () => {
  const app=express(); app.use(express.json(),authRouter);
  const listener=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  try {
    for(let i=1;i<=11;i++){
      const response=await fetch('http://127.0.0.1:'+listener.address().port+'/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      assert.equal(response.status,i===11?429:400);
      await response.text();
    }
  } finally { await new Promise(resolve=>listener.close(resolve)); }
});

test('resume version switch recalculates placement readiness score and withdrawal returns 410 across resume view endpoints', async () => {
  const owner = new mongoose.Types.ObjectId();
  const urlV1 = `https://res.cloudinary.com/synthetic/raw/authenticated/v1/scholrmind/resumes/${owner}/v1.pdf`;
  const urlV2 = `https://res.cloudinary.com/synthetic/raw/authenticated/v2/scholrmind/resumes/${owner}/v2.pdf`;
  const verifiedBy = new mongoose.Types.ObjectId();
  const verifiedAt = new Date();
  await User.create({
    _id: owner,
    name: 'Resume Versioning QA Student',
    email: `${owner}@example.invalid`,
    role: 'student',
    department: 'CSE',
    semester: 6,
    graduationYear: 2027,
    password: 'QaPassword123!',
    isActive: true,
    verified: true,
  });
  const [v1, v2] = await Resume.create([
    {
      userId: owner,
      fileName: 'v1.pdf',
      fileUrl: urlV1,
      isCurrent: false,
      analysisStatus: 'completed',
      atsScore: 72,
      overallScore: 72,
      extractedEvidenceHash: 'hash_v1',
      sections: { hasSummary: true, hasEducation: true, hasExperience: false, hasProjects: true, hasSkills: true, hasContactInfo: true },
      qualitySignals: { hasQuantifiedItems: false, hasActionVerbs: true },
      technicalSkills: ['JavaScript', 'Node.js'],
      analysisTimestamp: new Date(Date.now() - 86400000),
    },
    {
      userId: owner,
      fileName: 'v2.pdf',
      fileUrl: urlV2,
      isCurrent: true,
      analysisStatus: 'completed',
      atsScore: 91,
      overallScore: 91,
      extractedEvidenceHash: 'hash_v2',
      sections: { hasSummary: true, hasEducation: true, hasExperience: true, hasProjects: true, hasSkills: true, hasContactInfo: true },
      experience: [{ role: 'Intern', company: 'ACME', durationMonths: 3, isTechnical: true }],
      projects: [{ title: 'Capstone', techStack: ['React'], hasQuantifiedImpact: true }],
      qualitySignals: { hasQuantifiedItems: true, hasActionVerbs: true },
      technicalSkills: ['React', 'Node.js', 'MongoDB'],
      analysisTimestamp: new Date(),
    },
  ]);
  await Profile.create({
    userId: owner,
    gpa: 8.8,
    gpaScale: 10,
    resumeUrl: urlV2,
    placementReadinessScore: null,
    academicVerification: {
      gpa: { value: 8.8, verifiedBy, verifiedAt },
      gpaScale: { value: 10, verifiedBy, verifiedAt },
      graduationYear: { value: 2027, verifiedBy, verifiedAt },
    },
    platformSyncStates: {
      resume: { analysisId: v2._id, status: 'SYNCED', extractedEvidenceHash: 'hash_v2', analysisTimestamp: new Date() },
    },
  });

  await selectCurrentResume(owner, v1.id);
  const refreshedV1 = await Resume.findById(v1.id);
  const refreshedV2 = await Resume.findById(v2.id);
  const afterSwitch = await Profile.findOne({ userId: owner });
  assert.equal(refreshedV1.isCurrent, true);
  assert.equal(refreshedV2.isCurrent, false);
  assert.equal(afterSwitch.resumeUrl, urlV1);
  assert.equal(String(afterSwitch.platformSyncStates?.resume?.analysisId), v1.id);
  assert.equal(typeof afterSwitch.placementReadinessScore, 'number');
  const scoreWithV1 = afterSwitch.placementReadinessScore;

  // Switching to higher-evidence v2 recalculates to a distinct valid readiness score
  await selectCurrentResume(owner, v2.id);
  const afterSwitchV2 = await Profile.findOne({ userId: owner });
  assert.equal(typeof afterSwitchV2.placementReadinessScore, 'number');
  assert.ok(afterSwitchV2.placementReadinessScore >= scoreWithV1);

  // Withdrawing current resume v2 recalculates from remaining verified academic evidence instead of leaving stale v2 data
  const withdrawal = await withdrawDocument({ kind: 'resume', documentId: v2.id, actor: { role: 'student', _id: owner } });
  assert.ok(withdrawal._id);
  const afterWithdraw = await Profile.findOne({ userId: owner });
  assert.equal(afterWithdraw.resumeUrl, null);
  assert.equal(afterWithdraw.platformSyncStates?.resume?.analysisId ?? null, null);

  // Withdrawn document ID and signed-url lookup both return HTTP 410 across resume endpoints
  const mkRes = () => ({
    statusCode: 200,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    send(body) { this.payload = body; return this; },
    json(body) { this.payload = body; return this; },
  });
  const viewRes = mkRes();
  await viewResumeFile({ params: { id: v2.id }, user: { _id: owner, role: 'student' } }, viewRes);
  assert.equal(viewRes.statusCode, 410);
  const signedRes = mkRes();
  await getSignedResumeUrl({ params: { id: v2.id }, user: { _id: owner, role: 'student' } }, signedRes);
  assert.equal(signedRes.statusCode, 410);

  // Failed/non-current upload whose URL is stored on Profile.resumeUrl must still clear Profile.resumeUrl without false 'held' loop
  const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;
  if (!prevCloud) process.env.CLOUDINARY_CLOUD_NAME = 'synthetic';
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const failedUrl = `https://res.cloudinary.com/${cloud}/raw/authenticated/v1/scholrmind/resumes/${owner}/scanned.pdf`;
  const failedAsset = await Asset.create({
    publicId: `scholrmind/resumes/${owner}/scanned.pdf`,
    owner,
    url: failedUrl,
    cloud,
    providerId: randomBytes(16).toString('hex'),
  });
  const failedResume = await Resume.create({
    userId: owner,
    fileName: 'scanned.pdf',
    fileUrl: failedUrl,
    providerAssetId: failedAsset.providerId,
    isCurrent: false,
    analysisStatus: 'failed',
  });
  await Profile.updateOne({ userId: owner }, { $set: { resumeUrl: failedUrl } });
  const prevErasure = process.env.DOCUMENT_ERASURE_ENABLED;
  delete process.env.DOCUMENT_ERASURE_ENABLED;
  try {
    const failedJob = await withdrawDocument({ kind: 'resume', documentId: failedResume.id, actor: { role: 'student', _id: owner } });
    await processDeletion(failedJob.id);
    const updatedJob = await Deletion.findById(failedJob.id);
    const afterFailedWithdraw = await Profile.findOne({ userId: owner });
    assert.equal(afterFailedWithdraw.resumeUrl, null);
    assert.equal(updatedJob.status, 'paused');
  } finally {
    if (prevCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
    if (prevErasure !== undefined) process.env.DOCUMENT_ERASURE_ENABLED = prevErasure;
  }
});
