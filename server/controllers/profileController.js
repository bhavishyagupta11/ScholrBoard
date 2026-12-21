/**
 * profileController.js — Full CRUD for user profiles
 *
 * Profile is stored in a separate document from User (see models/Profile.js).
 * All mutations go through here — no direct writes from other controllers.
 *
 * Endpoints:
 *   GET    /api/profile/me          → get current user's profile
 *   GET    /api/profile/:userId     → get any user's profile (for faculty 360 view)
 *   PUT    /api/profile/me          → update profile fields
 *   POST   /api/profile/me/skills   → add/remove a skill
 *   PUT    /api/profile/me/coding   → update coding platform stats
 */
import { academicFields, academicUpdate } from '../services/academicPolicy.js';
import { mayReviewStudent } from '../services/studentAccess.js';
import { withTransaction } from '../utils/withTransaction.js';
import Profile from '../models/Profile.js';
import User from '../models/User.js';
import GpaScaleAuditLog from '../models/GpaScaleAuditLog.js';

// ─── GET current user's own profile ──────────────────────────────────────────
export const getMyProfile = async (req, res) => {
  try {
    // Find profile and populate user fields needed by the UI
    let profile = await Profile.findOne({ userId: req.user._id })
      .populate('userId', 'name email role department semester studentId facultyId avatar verified lastLogin');

    // If profile doesn't exist yet (shouldn't happen — created on register), create it
    if (!profile) {
      profile = await Profile.create({ userId: req.user._id });
      profile = await profile.populate('userId', 'name email role department semester studentId facultyId avatar verified lastLogin');
    }

    let profileData = profile.toObject();
    
    // Fetch latest resume analysis
    try {
      const { default: ResumeAnalysis } = await import('../models/ResumeAnalysis.js');
      const latestAnalysis = await ResumeAnalysis.findOne({ userId: req.user._id, isCurrent: true });
      if (latestAnalysis) {
        profileData.resumeAnalysis = {
          atsScore: latestAnalysis.atsScore,
          overallScore: latestAnalysis.overallScore,
          strengths: latestAnalysis.strengths,
          improvements: latestAnalysis.improvements,
          recommendedRoles: latestAnalysis.recommendedRoles
        };
      }
    } catch (err) {
      console.warn('[profile] Failed to fetch latest resume analysis for /me:', err.message);
    }

    if (req.user.role === 'faculty') {
      delete profileData.developerScore;
      delete profileData.githubScore;
      delete profileData.dsaScore;
      delete profileData.cpScore;
      delete profileData.codingStats;
      delete profileData.scoreBreakdown;
      delete profileData.developerScoreVersion;
      delete profileData.scoringFormulaVersion;
      delete profileData.lastScoreCalculatedAt;
      delete profileData.lastScoreCalculationReason;
    }

    return res.json({ success: true, profile: profileData });
  } catch (error) {
    console.error('getMyProfile error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch profile' });
  }
};

// ─── GET any user's profile (Faculty / Admin use) ────────────────────────────
export const getProfileByUserId = async (req, res) => {
  try {
    const { userId } = req.params;

    const profile = await Profile.findOne({ userId })
      .populate('userId', 'name email role department semester studentId facultyId avatar verified advisorId');

    if (!profile) {
      return res.status(404).json({ success: false, message: 'Profile not found' });
    }

    let profileData = profile.toObject();

    // Fetch latest resume analysis
    try {
      const { default: ResumeAnalysis } = await import('../models/ResumeAnalysis.js');
      const latestAnalysis = await ResumeAnalysis.findOne({ userId, isCurrent: true });
      if (latestAnalysis) {
        profileData.resumeAnalysis = {
          atsScore: latestAnalysis.atsScore,
          overallScore: latestAnalysis.overallScore,
          strengths: latestAnalysis.strengths,
          improvements: latestAnalysis.improvements,
          recommendedRoles: latestAnalysis.recommendedRoles
        };
      }
    } catch (err) {
      console.warn('[profile] Failed to fetch latest resume analysis for user:', err.message);
    }

    // Faculty can only view student profiles in their own department
    if (req.user.role === 'faculty') {
      const targetUser = profileData.userId;
      if (
        !mayReviewStudent(req.user, targetUser)
      ) {
        return res.status(403).json({
          success: false,
          message: 'Access denied — you can only view student profiles in your department',
        });
      }

      // Restrict coding profile metrics and scores from faculty
      delete profileData.developerScore;
      delete profileData.githubScore;
      delete profileData.dsaScore;
      delete profileData.cpScore;
      delete profileData.codingStats;
      delete profileData.scoreBreakdown;
      delete profileData.developerScoreVersion;
      delete profileData.scoringFormulaVersion;
      delete profileData.lastScoreCalculatedAt;
      delete profileData.lastScoreCalculationReason;
    }

    return res.json({ success: true, profile: profileData });
  } catch (error) {
    console.error('getProfileByUserId error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch profile' });
  }
};

// ─── UPDATE current user's profile ───────────────────────────────────────────
export const updateMyProfile = async (req, res) => {
  try {
    const {
      bio, phone, dateOfBirth, gender,
      gpa, attendanceOverall,
      skills, interests, careerGoal, learningGoalMinutesPerDay, targetCompanies,
      socialLinks,
      projects, education, certifications,
    } = req.body;

    // Build update object — only include fields actually provided
    const updates = {};
    if (bio                  !== undefined) updates.bio                  = bio;
    // Empty phone must not be stored as "" (fails regex validator on Profile schema)
    if (phone                !== undefined) updates.phone                = phone === '' || phone == null ? null : phone;
    if (dateOfBirth          !== undefined) updates.dateOfBirth          = dateOfBirth;
    if (gender               !== undefined) updates.gender               = gender;
    if (gpa                  !== undefined) updates.gpa                  = gpa === '' || gpa == null ? null : gpa;
    if (attendanceOverall    !== undefined) updates.attendanceOverall    = attendanceOverall === '' || attendanceOverall == null ? null : attendanceOverall;
    for (const field of ['gpaScale', 'graduationYear']) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }
    if (skills               !== undefined) updates.skills               = skills;
    if (interests            !== undefined) updates.interests            = interests;
    if (careerGoal           !== undefined) updates.careerGoal           = careerGoal;
    if (learningGoalMinutesPerDay !== undefined) updates.learningGoalMinutesPerDay = learningGoalMinutesPerDay;
    if (targetCompanies      !== undefined) updates.targetCompanies      = targetCompanies;
    if (socialLinks          !== undefined) updates.socialLinks          = socialLinks;
    if (projects             !== undefined) updates.projects             = projects;
    if (education            !== undefined) updates.education            = education;
    if (certifications !== undefined) return res.status(400).json({ success: false, message: 'Use the individual certificate actions' });

    const profile = await withTransaction(async session => Profile.findOneAndUpdate(
      { userId: req.user._id }, await academicUpdate(req.user._id, updates, session),
      { new: true, runValidators: true, upsert: true, session }
    ).populate('userId', 'name email role department semester studentId facultyId avatar verified'));

    let profileData = profile.toObject();
    if (req.user.role === 'faculty') {
      delete profileData.developerScore;
      delete profileData.githubScore;
      delete profileData.dsaScore;
      delete profileData.cpScore;
      delete profileData.codingStats;
      delete profileData.scoreBreakdown;
      delete profileData.developerScoreVersion;
      delete profileData.scoringFormulaVersion;
      delete profileData.lastScoreCalculatedAt;
      delete profileData.lastScoreCalculationReason;
    }

    return res.json({
      success: true,
      message: 'Profile updated successfully',
      profile: profileData,
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({ success: false, message: 'Validation error', errors: messages });
    }
    console.error('updateMyProfile error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
};

// ─── UPDATE user's basic info (name, department — stored on User doc) ─────────
export const updateMyBasicInfo = async (req, res) => {
  try {
    const { name, avatar } = req.body;

    const allowedUpdates = {};
    if (name   !== undefined) allowedUpdates.name   = name.trim();
    if (avatar !== undefined) allowedUpdates.avatar = avatar;

    if (Object.keys(allowedUpdates).length === 0) {
      return res.status(400).json({ success: false, message: 'No valid fields to update' });
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: allowedUpdates },
      { new: true, runValidators: true }
    ).select('-__v -password');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.json({ success: true, message: 'Basic info updated', user });
  } catch (error) {
    console.error('updateMyBasicInfo error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update user info' });
  }
};

// ─── UPDATE coding platform stats ────────────────────────────────────────────
export const updateCodingStats = async (req, res) => {
  try {
    const { leetcodeProblemsSolved, leetcodeContestRating, leetcodeStreak,
            githubContributions, codeforcesRating, hackerrankBadges } = req.body;

    const codingUpdate = { 'codingStats.lastUpdated': new Date() };
    if (leetcodeProblemsSolved !== undefined) codingUpdate['codingStats.leetcodeProblemsSolved'] = leetcodeProblemsSolved;
    if (leetcodeContestRating  !== undefined) codingUpdate['codingStats.leetcodeContestRating']  = leetcodeContestRating;
    if (leetcodeStreak         !== undefined) codingUpdate['codingStats.leetcodeStreak']         = leetcodeStreak;
    if (githubContributions    !== undefined) codingUpdate['codingStats.githubContributions']    = githubContributions;
    if (codeforcesRating       !== undefined) codingUpdate['codingStats.codeforcesRating']       = codeforcesRating;
    if (hackerrankBadges       !== undefined) codingUpdate['codingStats.hackerrankBadges']       = hackerrankBadges;

    const profile = await Profile.findOneAndUpdate(
      { userId: req.user._id },
      { $set: codingUpdate },
      { new: true, upsert: true }
    );

    return res.json({ success: true, message: 'Coding stats updated', codingStats: profile.codingStats });
  } catch (error) {
    console.error('updateCodingStats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update coding stats' });
  }
};

export async function verifyAcademics(req, res, next) {
  try {
    if (req.user.role === 'faculty' && req.user.facultyLevel === 'coordinator') {
      return res.status(403).json({ success: false, message: 'Assigned advisor or admin required' });
    }
    const student = await User.findById(req.params.userId).select('role advisorId department');
    if (!student) {
      if (req.user.role === 'admin') {
        return res.status(404).json({ success: false, message: 'Student not found' });
      }
      return res.status(403).json({ success: false, message: 'Assigned advisor or admin required' });
    }
    if (!mayReviewStudent(req.user, student)) {
      return res.status(403).json({ success: false, message: 'Assigned advisor or admin required' });
    }
    const rawValues = req.body?.values;
    const isPlainValues = Boolean(rawValues && typeof rawValues === 'object' && !Array.isArray(rawValues));
    const entries = isPlainValues ? Object.entries(rawValues) : [];
    if (!entries.length || entries.some(([k, v]) => !academicFields.includes(k) || !Number.isFinite(v))) {
      return res.status(400).json({ success: false, message: 'Supply the academic values checked against institutional records' });
    }
    const filter = { userId: student._id }, update = {}, verifiedAt = new Date();
    for (const [field, value] of entries) {
      filter[field] = value;
      update['academicVerification.' + field] = { value, verifiedBy: req.user._id, verifiedAt };
    }
    const result = await Profile.updateOne(filter, { $set: update }, { runValidators: true });
    if (!result.matchedCount) return res.status(409).json({ success: false, message: 'Academic values changed. Reload before verification.' });
    res.json({ success: true, verifiedAt });
  } catch (error) { next(error); }
}

export const updateGpaScale = async (req, res) => {
  try {
    const { userId } = req.params;
    const { gpaScale, reason } = req.body;

    const scaleNum = Number(gpaScale);
    if (!Number.isFinite(scaleNum) || scaleNum <= 0 || scaleNum > 10) {
      return res.status(400).json({
        success: false,
        message: 'Invalid gpaScale. Must be a positive real number greater than 0 and less than or equal to 10.0',
      });
    }

    const oldValue = await withTransaction(async session => {
      const profile = await Profile.findOne({ userId }).session(session);
      if (!profile) throw Object.assign(new Error('Student profile not found'), { statusCode: 404 });
      if (profile.gpa != null && profile.gpa > scaleNum) throw Object.assign(new Error('Submit a GPA within the new scale first'), { statusCode: 400 });
      const previous = profile.gpaScale ?? 10;
      if (previous !== scaleNum) profile.set('academicVerification.gpaScale', undefined);
      profile.gpaScale = scaleNum;
      await profile.save({ session });
      await GpaScaleAuditLog.create([{ userId, field: 'gpaScale', oldValue: previous, newValue: scaleNum,
        changedBy: req.user._id, changedAt: new Date(), reason: reason || 'Admin GPA scale update' }], { session });
      return previous;
    });

    return res.json({
      success: true,
      message: 'GPA scale updated successfully',
      gpaScale: scaleNum,
      oldValue,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error('updateGpaScale error:', error.name);
    return res.status(500).json({ success: false, message: 'Failed to update GPA scale' });
  }
};
