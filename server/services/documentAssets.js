import { createHash } from 'node:crypto';
import Deletion from '../models/DocumentDeletion.js';
import Asset from '../models/DocumentAsset.js';
import { matchCloudinaryDocumentPath } from '../utils/cloudinaryHelper.js';

export async function registerDocumentAsset(file, owner, result) {
  if (!result.asset_id) return; // Local uploads and legacy files require a storage inventory.
  await Asset.updateOne({ providerId: result.asset_id }, { $setOnInsert: {
    publicId: result.public_id, url: result.secure_url, owner, cloud: process.env.CLOUDINARY_CLOUD_NAME,
  } }, { upsert: true, runValidators: true });
  file.providerAssetId = result.asset_id;
}

// Signed, transformed and versioned URLs can still address the same private document.
export function documentPublicId(url) {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'res.cloudinary.com') return null;
    const pathname = decodeURIComponent(parsed.pathname);
    const matchedPath = matchCloudinaryDocumentPath(pathname);
    if (!matchedPath) return null;
    return pathname.includes('/image/') ? matchedPath.replace(/\.[^/.]+$/, '') : matchedPath;
  } catch { return null; }
}

export function sourceDigest(url) {
  if (!url) return undefined;
  return createHash('sha256').update(documentPublicId(url) || url).digest('hex');
}

export async function isWithdrawn(url, session) {
  return Boolean(url && await Deletion.exists({ sourceDigest: sourceDigest(url) }).session(session ?? null));
}

export async function findAsset(url, session) {
  const publicId = documentPublicId(url);
  if (!publicId) return null;
  return Asset.findOne({ publicId, cloud: process.env.CLOUDINARY_CLOUD_NAME }).session(session ?? null);
}

// Reference creation and withdrawal contend on the same ledger row.
export async function lockDocumentReference(url, session, owner) {
  const asset = await findAsset(url, session);
  if (await isWithdrawn(url, session)) throw Object.assign(new Error('Document was withdrawn'), { statusCode: 409 });
  if (!asset) return null;
  const locked = await Asset.updateOne({ _id: asset._id, withdrawn: false, owner }, { $inc: { revision: 1 } }, { session });
  if (!locked.matchedCount) throw Object.assign(new Error('Document is no longer available for a new reference'), { statusCode: 409 });
  if (asset.url !== url) throw Object.assign(new Error('Use the stored document URL'), { statusCode: 400 });
  return asset.providerId;
}
