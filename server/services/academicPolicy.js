import Profile from '../models/Profile.js';

export const academicFields = ['graduationYear', 'gpa', 'gpaScale', 'attendanceOverall'];
export function isVerified(profile, field) {
  const v = profile.academicVerification?.[field];
  return profile[field] != null && v?.value === profile[field] && Boolean(v.verifiedBy && v.verifiedAt);
}

export async function academicUpdate(userId, updates, session) {
  const fields = academicFields.filter(k => Object.hasOwn(updates, k));
  const change = { $set: updates };
  if (!fields.length) return change;
  const previous = await Profile.findOne({ userId }).session(session).lean() || {};
  const invalid = message => Object.assign(new Error(message), { name: 'ValidationError', errors: { academic: { message } } });
  const unset = {};
  for (const field of fields) {
    const value = updates[field];
    if (value !== null && !Number.isFinite(value)) throw invalid('Invalid ' + field);
    if ((previous[field] ?? null) !== value) unset['academicVerification.' + field] = '';
  }
  const values = { ...previous, ...updates };
  if (values.gpa != null && values.gpa > (values.gpaScale ?? 10)) throw invalid('GPA exceeds its scale');
  if (Object.keys(unset).length) change.$unset = unset;
  return change;
}

export function isVerificationEnforced() {
  return process.env.ACADEMIC_VERIFICATION_ENFORCEMENT !== 'advisory';
}

export function academicEligibility(profile, rules) {
  const enforced = isVerificationEnforced();
  const pendingVerificationFields = [];
  const pending = field => ({ eligible: false, code: 'VERIFICATION_REQUIRED', reason: 'Verification required: ' + field });

  for (const [field, threshold] of [['graduationYear', rules.passingYear], ['attendanceOverall', rules.minAttendance]]) {
    if (threshold == null) continue;
    if (!isVerified(profile, field)) {
      if (enforced) return pending(field);
      pendingVerificationFields.push(field);
    }
    if (profile[field] == null || (field === 'graduationYear' ? profile[field] !== threshold : profile[field] < threshold)) {
      return { eligible: false, reason: field === 'graduationYear' ? 'Graduation year does not match' : 'Attendance below minimum' };
    }
  }
  if (rules.minCGPA != null || rules.gpaThresholds?.length) {
    if (!isVerified(profile, 'gpa') || !isVerified(profile, 'gpaScale')) {
      if (enforced) return pending('GPA and scale');
      if (!isVerified(profile, 'gpa')) pendingVerificationFields.push('gpa');
      if (!isVerified(profile, 'gpaScale')) pendingVerificationFields.push('gpaScale');
    }
    const studentScale = profile.gpaScale ?? 10;
    const alternative = rules.gpaThresholds?.find(item => item.scale === studentScale);
    const cutoff = alternative?.minimum ?? (studentScale === (rules.gpaScale ?? 10) ? rules.minCGPA : null);
    if (cutoff == null) return { eligible: false, code: 'GPA_EQUIVALENCE_REVIEW', reason: 'GPA equivalence review required' };
    if (profile.gpa == null || profile.gpa < cutoff) return { eligible: false, reason: 'GPA is below the minimum on the recorded scale' };
  }
  return {
    eligible: true,
    reason: null,
    advisoryVerificationPending: pendingVerificationFields.length > 0,
    pendingVerificationFields,
  };
}
