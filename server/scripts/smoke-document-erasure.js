import '../config/env.js';
import mongoose from 'mongoose';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { uploadToCloudinary } from '../middleware/upload.js';
import { registerDocumentAsset } from '../services/documentAssets.js';
import { processDeletion, withdrawDocument } from '../services/documentDeletion.js';
import Deletion from '../models/DocumentDeletion.js';
import Profile from '../models/Profile.js';
import { validateIntegrationTestDatabaseUri } from '../tests/helpers/testDatabaseGuard.js';

async function main() {
  const uri=process.env.MONGODB_URI_TEST;
  validateIntegrationTestDatabaseUri(uri);
  if (!['CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET'].every(k=>process.env[k])) throw new Error('QA provider configuration missing');
  const bytes=await readFile(new URL('../../testing/fixtures/valid-pdf.pdf',import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex')!=='a14b94de66d30907e8bb46e0d5062bcd0d579ffb9d12871508897855ddc35c57') throw new Error('Fixture digest mismatch');
  await mongoose.connect(uri);
  const owner=new mongoose.Types.ObjectId(), cert=new mongoose.Types.ObjectId();
  const folder='scholrmind/certificates/'+owner;
  const name='qa-erasure-'+randomUUID()+'.pdf';
  const result=await uploadToCloudinary(bytes,folder,{public_id:name,overwrite:false,type:'authenticated',resource_type:'raw'});
  if (!result.asset_id || result.public_id!==folder+'/'+name || result.existing) throw new Error('New synthetic asset identity was not confirmed');
  await registerDocumentAsset({},owner,result);
  await Profile.create({userId:owner,certifications:[{_id:cert,title:'QA erasure workshop',sourceFileUrl:result.secure_url,providerAssetId:result.asset_id}]});
  const job=await withdrawDocument({kind:'certificate',documentId:cert,actor:{role:'student',_id:owner}});
  if (!job.asset || job.status!=='pending') throw new Error('Fresh asset did not resolve to the ledger');
  process.env.DOCUMENT_ERASURE_ENABLED='true';
  await processDeletion(job._id);
  const final=await Deletion.findById(job._id);
  if (final.status!=='erased') throw new Error(final.detail);
  console.log('PASS: synthetic certificate withdrawn and provider returned absence by immutable asset ID');
}
try { await main(); } catch (e) { console.error('Synthetic erasure check incomplete:',e.http_code || e.message);process.exitCode=1; }
finally { await mongoose.disconnect(); }
