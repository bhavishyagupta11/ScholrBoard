/**
 * placementController.js — Job and internship posting management
 */
import Placement from '../models/Placement.js';
import Profile from '../models/Profile.js';
import '../models/User.js'; // Registers the model used by postedBy population.
import { isVerified } from '../services/academicPolicy.js';

async function eligiblePostings(user) {
  const profile = await Profile.findOne({ userId: user._id }).select('gpa gpaScale academicVerification').lean();
  const gpa = profile?.gpaScale === 10 && isVerified(profile, 'gpa') && isVerified(profile, 'gpaScale') ? profile.gpa : 0;
  const departments = [{ eligibleDepartments: { $size: 0 } }, { eligibleDepartments: null }];
  if (user.department) departments.push({ eligibleDepartments: user.department });
  return {
    isActive: true,
    deadline: { $gte: new Date() },
    $and: [
      { $or: departments },
      { $or: [{ minGPA: null }, { minGPA: { $lte: gpa } }] },
      { $or: [{ minSemester: null }, { minSemester: { $lte: user.semester ?? 1 } }] },
      { $or: [{ maxSemester: null }, { maxSemester: { $gte: user.semester ?? 8 } }] },
    ],
  };
}

// ─── ADMIN: Create a placement ────────────────────────────────────────────────
export const createPlacement = async (req, res) => {
  try {
    const placement = await Placement.create({
      ...req.body,
      postedBy: req.user._id,
    });
    return res.status(201).json({ success: true, message: 'Placement posted', placement });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false, message: 'Validation failed',
        errors: Object.values(error.errors).map((e) => e.message),
      });
    }
    console.error('createPlacement error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create placement' });
  }
};

// ─── GET personalized placements for a student ────────────────────────────────
export const getMyPlacements = async (req, res) => {
  try {
    const { jobType, page = 1, limit = 10 } = req.query;

    const query = await eligiblePostings(req.user);
    if (jobType) query.jobType = jobType;

    const skip = (Number(page) - 1) * Number(limit);

    const [placements, total] = await Promise.all([
      Placement.find(query)
        .sort({ deadline: 1 })
        .skip(skip)
        .limit(Number(limit))
        .populate('postedBy', 'name email')
        .select('-applicants'),        // don't expose other applicants to students
      Placement.countDocuments(query),
    ]);

    return res.json({
      success: true, placements,
      pagination: { currentPage: Number(page), totalPages: Math.ceil(total / Number(limit)), totalItems: total },
    });
  } catch (error) {
    console.error('getMyPlacements error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch placements' });
  }
};

// ─── STUDENT: Apply to a placement ───────────────────────────────────────────
export const applyToPlacement = async (req, res) => {
  try {
    const filter = await eligiblePostings(req.user);
    const result = await Placement.updateOne({
      ...filter,
      _id: req.params.id,
      'applicants.userId': { $ne: req.user._id },
      $expr: { $or: [
        { $eq: [{ $ifNull: ['$maxApplicants', null] }, null] },
        { $lt: [{ $size: { $ifNull: ['$applicants', []] } }, '$maxApplicants'] },
      ] },
    }, { $push: { applicants: { userId: req.user._id } } });
    if (result.modifiedCount) return res.json({ success: true, message: 'Application submitted successfully' });

    const placement = await Placement.findById(req.params.id);
    if (!placement || !placement.isActive) {
      return res.status(404).json({ success: false, message: 'Placement not found or no longer active' });
    }
    if (placement.deadline < new Date()) {
      return res.status(400).json({ success: false, message: 'Application deadline has passed' });
    }

    // Check already applied
    const alreadyApplied = placement.applicants.some(
      (a) => a.userId.toString() === req.user._id.toString()
    );
    if (alreadyApplied) {
      return res.status(409).json({ success: false, message: 'You have already applied for this placement' });
    }

    if (placement.maxApplicants != null && placement.applicants.length >= placement.maxApplicants) {
      return res.status(409).json({ success: false, message: 'This placement has reached its application limit' });
    }
    return res.status(400).json({ success: false, message: 'You do not meet this placement’s eligibility criteria' });
  } catch (error) {
    console.error('applyToPlacement error:', error);
    return res.status(500).json({ success: false, message: 'Failed to submit application' });
  }
};

// ─── ADMIN: Get all placements with applicants ────────────────────────────────
export const getAllPlacements = async (req, res) => {
  try {
    const { isActive, jobType, page = 1, limit = 20 } = req.query;
    const query = {};
    if (isActive !== undefined) query.isActive = isActive === 'true';
    if (jobType) query.jobType = jobType;

    const skip = (Number(page) - 1) * Number(limit);

    const [placements, total] = await Promise.all([
      Placement.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .populate('postedBy', 'name email'),
      Placement.countDocuments(query),
    ]);

    return res.json({
      success: true, placements,
      pagination: { currentPage: Number(page), totalPages: Math.ceil(total / Number(limit)), totalItems: total },
    });
  } catch (error) {
    console.error('getAllPlacements error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch placements' });
  }
};

// ─── ADMIN: Update placement ──────────────────────────────────────────────────
export const updatePlacement = async (req, res) => {
  try {
    const placement = await Placement.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!placement) return res.status(404).json({ success: false, message: 'Placement not found' });
    return res.json({ success: true, message: 'Placement updated', placement });
  } catch (error) {
    console.error('updatePlacement error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update placement' });
  }
};

// ─── ADMIN: Delete a placement ────────────────────────────────────────────────
export const deletePlacement = async (req, res) => {
  try {
    await Placement.findByIdAndDelete(req.params.id);
    return res.json({ success: true, message: 'Placement deleted' });
  } catch (error) {
    console.error('deletePlacement error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete placement' });
  }
};
