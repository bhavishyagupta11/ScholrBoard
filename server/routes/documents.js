import express from 'express';
import auth from '../middleware/auth.js';
import requireRole from '../middleware/roleAuth.js';
import validateObjectId from '../middleware/validateObjectId.js';
import Resume from '../models/ResumeAnalysis.js';
import Profile from '../models/Profile.js';
import Deletion from '../models/DocumentDeletion.js';
import { withdrawDocument, processDeletion, selectCurrentResume } from '../services/documentDeletion.js';

export const deleteDocument = kind => async (req, res, next) => {
  try {
    const job = await withdrawDocument({ kind, documentId: req.params.id || req.params.certId, actor: req.user, reason: req.body?.reason });
    await processDeletion(job._id);
    const state = await Deletion.findById(job._id).select('status detail');
    res.status(state.status === 'erased' ? 200 : 202).json({ success: true, ...state.toObject() });
  } catch (error) { next(error); }
};
const router = express.Router();
router.use(auth);
router.get('/owners/:id', requireRole('admin'), validateObjectId('id'), async (req,res) => {
  const owner = req.params.id;
  const [versions, profile, jobs] = await Promise.all([
    Resume.find({ userId: owner }).select('fileName').lean(),
    Profile.findOne({ userId: owner }).select('certifications._id certifications.title').lean(),
    Deletion.find({ owner }).select('status kind detail attempts createdAt').lean(),
  ]);
  const documents = [...versions.map(v => ({ kind: 'resume', id: v._id, name: v.fileName })),
    ...(profile?.certifications || []).map(v => ({ kind: 'certificate', id: v._id, name: v.title }))];
  res.json({ success: true, documents, jobs });
});
router.get('/deletions', async (req,res) => {
  const filter = req.user.role === 'admin' ? {} : { owner: req.user._id };
  const jobs = await Deletion.find(filter).sort({ updatedAt: -1 }).limit(100).select('kind documentId status detail createdAt updatedAt attempts');
  res.json({ success: true, jobs });
});
router.delete('/resume/:id', requireRole('student','admin'), validateObjectId('id'), deleteDocument('resume'));
router.delete('/certificate/:id', requireRole('student','admin'), validateObjectId('id'), deleteDocument('certificate'));
router.put('/resume/:id/current', requireRole('student'), validateObjectId('id'), async (req,res) => {
  await selectCurrentResume(req.user._id, req.params.id);
  res.json({ success: true });
});
export default router;
