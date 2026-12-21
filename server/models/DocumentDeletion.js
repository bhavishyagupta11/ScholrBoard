import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  documentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  kind: { type: String, required: true, enum: ['resume', 'certificate'] },
  owner: { type: mongoose.Schema.Types.ObjectId, required: true },
  actor: { type: mongoose.Schema.Types.ObjectId, required: true },
  reason: { type: String, maxlength: 500 },
  sourceDigest: { type: String, index: true },
  asset: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentAsset' },
  status: { type: String, enum: ['pending','held','paused','review','erased'], default: 'pending' },
  detail: String, nextAttempt: { type: Date, default: Date.now }, attempts: { type: Number, default: 0 },
}, { timestamps: true });
schema.index({ kind: 1, documentId: 1 }, { unique: true });
schema.index({ status: 1, nextAttempt: 1 });
export default mongoose.model('DocumentDeletion', schema);
