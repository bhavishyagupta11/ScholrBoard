import { v2 as cloudinary } from 'cloudinary';
import Profile from '../models/Profile.js';
import Resume from '../models/ResumeAnalysis.js';
import Application from '../models/Application.js';
import Activity from '../models/Activity.js';
import OdRequest from '../models/OdRequest.js';
import TicketMessage from '../models/SupportTicketMessage.js';
import Asset from '../models/DocumentAsset.js';
import Deletion from '../models/DocumentDeletion.js';
import { findAsset, sourceDigest } from './documentAssets.js';
import { withTransaction } from '../utils/withTransaction.js';
import { documentBufferCache } from '../utils/documentBufferCache.js';

const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
export async function withdrawDocument({ kind, documentId, actor, reason }) {
  if (!['student','admin'].includes(actor.role)) throw failure(403, 'Document owner or admin required');
  if (actor.role === 'admin' && !reason?.trim()) throw failure(400, 'An administrative deletion reason is required');
  let withdrawnUrl;
  let createdWithdrawal = false;
  const job = await withTransaction(async session => {
    const existing = await Deletion.findOne({ kind, documentId }).session(session);
    if (existing) {
      if (actor.role !== 'admin' && !existing.owner.equals(actor._id)) throw failure(403, 'Not your document');
      return existing;
    }
    const resume = kind === 'resume' ? await Resume.findById(documentId).session(session) : null;
    const profile = kind === 'certificate' ? await Profile.findOne({ 'certifications._id': documentId }).session(session) : null;
    const cert = profile?.certifications.id(documentId);
    const owner = resume?.userId || profile?.userId;
    if (!owner) throw failure(404, 'Document not found');
    if (actor.role !== 'admin' && !owner.equals(actor._id)) throw failure(403, 'Not your document');
    const url = resume?.fileUrl || cert?.sourceFileUrl || cert?.credentialUrl;
    withdrawnUrl = url;
    const asset = await findAsset(url, session);
    if (asset) await Asset.updateOne({ _id: asset._id }, { $set: { withdrawn: true }, $inc: { revision: 1 } }, { session });
    if (resume) {
      await Resume.deleteOne({ _id: documentId }, { session });
      const siblingStillUsesUrl = await Resume.exists({ userId: owner, fileUrl: url }).session(session);
      if (!siblingStillUsesUrl) {
        await Profile.updateOne({ userId: owner, resumeUrl: url }, { $set: { resumeUrl: null }, $unset: { resumeUpdatedAt: 1 } }, { session });
      }
      await Profile.updateOne({ userId: owner, 'platformSyncStates.resume.analysisId': documentId },
        { $unset: { 'platformSyncStates.resume': 1 }, $set: { placementReadinessScore: null } }, { session });
    } else {
      await Profile.updateOne({ _id: profile._id }, { $pull: { certifications: { _id: documentId } } }, { session });
    }
    const [record] = await Deletion.create([{ documentId, kind, owner, actor: actor._id, reason,
      sourceDigest: sourceDigest(url), asset: asset?._id, status: asset ? 'pending' : 'review', detail: asset ? 'Provider confirmation pending' : 'Legacy storage identity requires inventory review',
    }], { session });
    createdWithdrawal = true;
    return record;
  });
  documentBufferCache.delete(job.owner, String(documentId));
  if (withdrawnUrl) documentBufferCache.delete(job.owner, withdrawnUrl);
  if (createdWithdrawal && kind === 'resume') {
    try {
      const ownerProfile = await Profile.findOne({ userId: job.owner }).select('_id');
      if (ownerProfile?._id) {
        const { recalculateAndSavePlacementScore } = await import('./placementReadinessService.js');
        await recalculateAndSavePlacementScore(ownerProfile._id, 'RESUME_WITHDRAWN');
      }
    } catch (err) {
      console.warn('[documentDeletion] Placement score recalculation warning:', err.message);
    }
  }
  return job;
}

async function holdReason(asset) {
  if (asset.holdReason) return 'Documented retention hold';
  // Include older URL references alongside new immutable identifiers. Cover signed and versioned delivery paths.
  const escaped = asset.publicId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp('/' + escaped + '(?:\\.[a-z0-9]+)?(?:[?#].*)?$');
  const checks = [
    [Application, { $or: [{ resumeAssetId: asset.providerId }, { resumeUrl: matcher }] }, 'Submitted application retains the file'],
    [Profile, { $or: [{ resumeUrl: matcher }, { 'certifications.sourceFileUrl': matcher }, { 'certifications.credentialUrl': matcher }] }, 'Another profile document retains the file'],
    [Resume, { $or: [{ providerAssetId: asset.providerId }, { fileUrl: matcher }] }, 'Another résumé version retains the file'],
    [Activity, { $or: [{ proofUrl: matcher }, { externalLink: matcher }] }, 'Activity retains the file'],
    [OdRequest, { proofUrl: matcher }, 'On-duty request retains the file'],
    [TicketMessage, { attachmentUrl: matcher }, 'Support attachment retains the file'],
  ];
  for (const [model, filter, reason] of checks) if (await model.exists(filter)) return reason;
  return null;
}

export async function eraseByAssetId(asset) {
  if (process.env.DOCUMENT_ERASURE_ENABLED !== 'true') throw new Error('Provider erasure awaiting operational enablement');
  if (asset.cloud !== process.env.CLOUDINARY_CLOUD_NAME || !/^[a-f0-9]{32}$/i.test(asset.providerId)) throw new Error('Provider identity mismatch');
  const url = new URL('https://api.cloudinary.com/v1_1/' + encodeURIComponent(asset.cloud) + '/resources');
  url.searchParams.set('asset_ids[]', asset.providerId);
  url.searchParams.set('invalidate', 'true');
  const auth = Buffer.from(process.env.CLOUDINARY_API_KEY + ':' + process.env.CLOUDINARY_API_SECRET).toString('base64');
  const response = await fetch(url, { method: 'DELETE', headers: { Authorization: 'Basic ' + auth }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Provider deletion unavailable');
  // Independently confirm absence, including retries after provider success and worker interruption.
  try { await cloudinary.api.resource_by_asset_id(asset.providerId); }
  catch (error) { if (error.http_code === 404 || error.error?.http_code === 404) return; throw new Error('Provider check unavailable'); }
  throw new Error('Provider still reports the asset');
}

export async function processDeletion(id, erase = eraseByAssetId) {
  if (erase === eraseByAssetId && process.env.DOCUMENT_ERASURE_ENABLED !== 'true') {
    const job = await Deletion.findOne({ _id: id, status: { $in: ['pending', 'held', 'paused'] } });
    if (!job) return;
    const asset = await Asset.findById(job.asset);
    if (!asset?.withdrawn) {
      await Deletion.updateOne({ _id: id }, { $set: { status: 'review', detail: 'Storage ledger unavailable for withdrawn document' } });
      return;
    }
    const hold = await holdReason(asset);
    if (hold) {
      await Deletion.updateOne({ _id: id }, { $set: { status: 'held', detail: hold, nextAttempt: new Date(Date.now() + 3600000) } });
      return;
    }
    await Deletion.updateOne(
      { _id: id },
      { $set: { status: 'paused', detail: 'Withdrawal recorded; remote storage erasure is paused awaiting DOCUMENT_ERASURE_ENABLED=true' } }
    );
    return;
  }

  const job = await Deletion.findOneAndUpdate(
    { _id: id, status: { $in: ['pending', 'held', 'paused'] }, nextAttempt: { $lte: new Date() } },
    { $inc: { attempts: 1 }, $set: { nextAttempt: new Date(Date.now() + 300000) } },
    { new: true }
  );
  if (!job) return;
  const claim = { _id: id, attempts: job.attempts };
  try {
    const asset = await Asset.findById(job.asset);
    if (!asset?.withdrawn) throw new Error('Storage ledger unavailable');
    const hold = await holdReason(asset);
    if (hold) {
      await Deletion.updateOne(claim, { $set: { status: 'held', detail: hold, nextAttempt: new Date(Date.now()+3600000) } });
      return;
    }
    await erase(asset);
    await Deletion.updateOne(claim, { $set: { status: 'erased', detail: 'Provider confirmed absence' } });
  } catch {
    await Deletion.updateOne(claim, { $set: { status: 'pending', detail: 'Provider or storage check failed; retry scheduled' } });
  }
}

export async function processDueDeletions() {
  if (process.env.DOCUMENT_ERASURE_ENABLED !== 'true') return;
  const due = await Deletion.find({ status: { $in: ['pending', 'held', 'paused'] }, nextAttempt: { $lte: new Date() } })
    .sort({ nextAttempt: 1 })
    .limit(25)
    .select('_id');
  for (const job of due) await processDeletion(job._id);
}

export async function selectCurrentResume(userId, id) {
  let profileId = null;
  await withTransaction(async session => {
    const selected = await Resume.findOne({ _id: id, userId, analysisStatus: 'completed' }).session(session);
    if (!selected) throw failure(404, 'Completed résumé version not found');
    const ts = selected.analysisTimestamp || selected.updatedAt || selected.createdAt || new Date();
    await Resume.updateMany({ userId, isCurrent: true }, { $set: { isCurrent: false } }, { session });
    await Resume.updateOne({ _id: id }, { $set: { isCurrent: true } }, { session });
    const updatedProfile = await Profile.findOneAndUpdate(
      { userId },
      {
        $set: {
          resumeUrl: selected.fileUrl,
          resumeUpdatedAt: new Date(),
          'platformSyncStates.resume.analysisId': id,
          'platformSyncStates.resume.analysisTimestamp': ts,
          'platformSyncStates.resume.lastVerifiedAt': new Date(),
          'platformSyncStates.resume.sourceDataUpdatedAt': ts,
          'platformSyncStates.resume.status': 'SYNCED',
          'platformSyncStates.resume.syncStatus': 'SYNCED',
          'platformSyncStates.resume.extractedEvidenceHash': selected.extractedEvidenceHash || null,
        },
      },
      { new: true, session }
    );
    profileId = updatedProfile?._id || null;
  });
  if (profileId) {
    try {
      const { recalculateAndSavePlacementScore } = await import('./placementReadinessService.js');
      await recalculateAndSavePlacementScore(profileId, 'RESUME_VERSION_SELECTED');
    } catch (err) {
      console.warn('[documentDeletion] Placement score recalculation warning:', err.message);
    }
  }
}
