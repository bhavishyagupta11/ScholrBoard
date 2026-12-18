import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  providerId: { type: String, required: true, unique: true },
  publicId: { type: String, required: true, index: true },
  url: { type: String, required: true, unique: true },
  owner: { type: mongoose.Schema.Types.ObjectId, required: true },
  cloud: { type: String, required: true },
  withdrawn: { type: Boolean, default: false },
  revision: { type: Number, default: 0 },
  holdReason: String,
}, { timestamps: true });
export default mongoose.model('DocumentAsset', schema);
