// Run offline against a privately provisioned recovery target before enabling any application traffic.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import mongoose from 'mongoose';
import Profile from '../models/Profile.js';
import Resume from '../models/ResumeAnalysis.js';
import Asset from '../models/DocumentAsset.js';
import Deletion from '../models/DocumentDeletion.js';
import { withdrawDocument } from '../services/documentDeletion.js';
import { validateIntegrationTestDatabaseUri } from '../tests/helpers/testDatabaseGuard.js';

const [command, filename] = process.argv.slice(2);
const digest = data => createHash('sha256').update(data).digest('hex');
async function main() {
  if (!['inventory', 'export', 'replay'].includes(command)) throw new Error('Choose inventory, export or replay');
  if (command !== 'inventory' && !filename) throw new Error('A private manifest file path is required');
  const replay = command === 'replay';
  const uri = replay ? process.env.MONGODB_URI_TEST : process.env.DOCUMENT_INVENTORY_READONLY_URI;
  if (!uri) throw new Error('Explicit database target required');
  let rows;
  if (replay) {
    validateIntegrationTestDatabaseUri(uri);
    const bytes = await readFile(filename);
    if (digest(bytes) !== process.env.DOCUMENT_LEDGER_SHA256) throw new Error('Independent manifest digest mismatch');
    rows = JSON.parse(bytes);
    if (!Array.isArray(rows) || !rows.every(r => ['resume','certificate'].includes(r.kind) &&
      [r.documentId,r.owner,r.actor].every(id => mongoose.isObjectIdOrHexString(id)) &&
      (!r.sourceDigest || /^[0-9a-f]{64}$/.test(r.sourceDigest)) && Number.isFinite(Date.parse(r.createdAt)))) throw new Error('Invalid tombstone manifest');
  }
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 5000 });
  if (command === 'inventory') {
    const [versions, profiles, managedAssets, holds, missingResumeIdentity, certs, queue] = await Promise.all([
      Resume.countDocuments(), Profile.countDocuments(), Asset.countDocuments(), Asset.countDocuments({ holdReason: { $type: 'string', $ne: '' } }),
      Resume.countDocuments({ providerAssetId: null }),
      Profile.aggregate([{ $unwind: '$certifications' }, { $group: { _id: null, total: { $sum: 1 }, missingIdentity: { $sum: { $cond: [{ $ifNull: ['$certifications.providerAssetId', false] }, 0, 1] } } } }]),
      Deletion.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    console.log(JSON.stringify({ versions, profiles, managedAssets, holds, missingResumeIdentity, certificates: certs[0] || { total: 0, missingIdentity: 0 }, queue }));
  } else if (command === 'export') {
    const events = await Deletion.find().sort({ _id: 1 }).select('-_id documentId kind owner actor reason createdAt sourceDigest').lean();
    const bytes = JSON.stringify(events);
    await writeFile(filename, bytes, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ count: events.length, sha256: digest(bytes) }));
  } else {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (hello.setName !== 'qa_' + process.env.SCHOLR_TEST_RUN_ID) throw new Error('Unexpected recovery replica');
    for (const r of rows) {
      const key = { kind: r.kind, documentId: r.documentId };
      const resume = r.kind === 'resume' && await Resume.findById(r.documentId).select('userId').lean();
      const profile = r.kind === 'certificate' && await Profile.findOne({ 'certifications._id': r.documentId }).select('userId').lean();
      if (resume || profile) {
        if (String((resume || profile).userId) !== r.owner || await Deletion.exists(key)) throw new Error('Conflicting recovery record requires review');
        await withdrawDocument({ ...key, actor: { role: 'admin', _id: r.actor }, reason: r.reason || 'Replay approved withdrawal during isolated recovery' });
      }
      await Deletion.updateOne(key, { $setOnInsert: { owner: r.owner, actor: r.actor, reason: r.reason, status: 'review', detail: 'Recovered withdrawal requires provider reconciliation' },
        $set: { ...(r.sourceDigest && { sourceDigest: r.sourceDigest }), createdAt: new Date(r.createdAt) } }, { upsert: true, timestamps: false });
    }
    console.log(JSON.stringify({ withdrawalsReconciled: rows.length }));
  }
}
try { await main(); } catch (e) { console.error('Recovery operation stopped:', e.name); process.exitCode = 1; }
finally { await mongoose.disconnect(); }
