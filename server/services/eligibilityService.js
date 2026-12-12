/**
 * eligibilityService.js — Automated Eligibility Matching Engine
 */

import { academicEligibility, isVerified } from './academicPolicy.js';
export const getTenPointGpa = (profile) =>
  profile?.gpaScale != null && profile.gpaScale !== 10 ? null : profile?.gpa ?? 0;

/**
 * Checks student profile against placement opportunity eligibility rules.
 * Returns { eligible: boolean, reason: string | null }
 */
export const evaluatePlacementEligibility = (studentUser, studentProfile, opportunity) => {
  const academic = academicEligibility(studentProfile, opportunity.eligibility);
  if (!academic.eligible) return academic;
  const semester = studentUser.semester || 1;
  const department = studentUser.department || '';
  const activeBacklogs = studentProfile.backlogs || 0; // default 0 if backlogs field isn't populated
  const readinessScore = studentProfile.placementReadinessScore || 0;

  const {
    minCGPA = 0.0,
    eligibleDepartments = [],
    minSemester = 1,
    maxActiveBacklogs = null,
    minPlacementReadinessScore = null,
  } = opportunity.eligibility;


  if (eligibleDepartments.length > 0) {
    const isDeptMatched = eligibleDepartments.some(
      (dept) => dept.toLowerCase() === department.toLowerCase()
    );
    if (!isDeptMatched) {
      return { eligible: false, reason: `Department "${department}" is not eligible for this drive` };
    }
  }

  if (semester < minSemester) {
    return { eligible: false, reason: `Current semester (${semester}) is less than prerequisite semester ${minSemester}` };
  }

  if (maxActiveBacklogs != null && activeBacklogs > maxActiveBacklogs) {
    return { eligible: false, reason: `Active backlogs (${activeBacklogs}) exceed the allowed maximum (${maxActiveBacklogs})` };
  }

  if (minPlacementReadinessScore !== null && readinessScore < minPlacementReadinessScore) {
    return { eligible: false, reason: `Placement Readiness Score of ${readinessScore} is below required ${minPlacementReadinessScore}` };
  }

  return {
    eligible: true,
    reason: null,
    advisoryVerificationPending: Boolean(academic.advisoryVerificationPending),
    pendingVerificationFields: academic.pendingVerificationFields || [],
  };
};

/**
 * Checks student profile against scholarship eligibility rules.
 * Returns { eligible: boolean, reason: string | null }
 */
export const evaluateScholarshipEligibility = (studentUser, studentProfile, scholarship, annualIncome = 0) => {
  const department = studentUser.department || '';
  const points = studentProfile?.achievementPoints || 0;

  const {
    minCGPA = 0.0,
    gpaScale = 10,
    gpaThresholds = [],
    eligibleDepartments = [],
    minAchievementPoints = 0,
    maxAnnualIncome = null,
  } = scholarship.eligibility || {};

  const requiresGpa = (minCGPA != null && Number(minCGPA) > 0) || (Array.isArray(gpaThresholds) && gpaThresholds.length > 0);

  if (requiresGpa) {
    const pendingVerificationFields = [
      ...(!isVerified(studentProfile, 'gpa') ? ['gpa'] : []),
      ...(!isVerified(studentProfile, 'gpaScale') ? ['gpaScale'] : []),
    ];
    if (pendingVerificationFields.length > 0) {
      return {
        eligible: false,
        code: 'VERIFICATION_REQUIRED',
        reason: 'Verification required: GPA and scale',
        pendingVerificationFields,
      };
    }

    const studentScale = studentProfile.gpaScale;
    const alternative = Array.isArray(gpaThresholds)
      ? gpaThresholds.find((item) => item.scale === studentScale)
      : null;
    const ruleScale = gpaScale ?? 10;
    const cutoff = alternative?.minimum ?? (studentScale === ruleScale ? minCGPA : null);
    if (cutoff == null) {
      return {
        eligible: false,
        code: 'GPA_EQUIVALENCE_REVIEW',
        reason: 'GPA equivalence review required',
      };
    }
    if (studentProfile.gpa < cutoff) {
      return {
        eligible: false,
        reason: `GPA of ${Number(studentProfile.gpa).toFixed(2)} (/${studentScale}) is below the minimum required ${Number(cutoff).toFixed(2)} (/${studentScale})`,
      };
    }
  }

  if (eligibleDepartments.length > 0) {
    const isDeptMatched = eligibleDepartments.some(
      (dept) => dept.toLowerCase() === department.toLowerCase()
    );
    if (!isDeptMatched) {
      return { eligible: false, reason: `Department "${department}" is not eligible for this scholarship` };
    }
  }

  if (points < minAchievementPoints) {
    return { eligible: false, reason: `Achievement Points (${points}) are below the required ${minAchievementPoints} points` };
  }

  if (maxAnnualIncome !== null && annualIncome > maxAnnualIncome) {
    return { eligible: false, reason: `Declared annual income (₹${annualIncome.toLocaleString()}) exceeds the limit of ₹${maxAnnualIncome.toLocaleString()}` };
  }

  return {
    eligible: true,
    reason: null,
    pendingVerificationFields: [],
  };
};
