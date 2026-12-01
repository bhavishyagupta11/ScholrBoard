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
  const cgpa = getTenPointGpa(studentProfile);
  const department = studentUser.department || '';
  const points = studentProfile?.achievementPoints || 0;

  const {
    minCGPA = 0.0,
    eligibleDepartments = [],
    minAchievementPoints = 0,
    maxAnnualIncome = null,
  } = scholarship.eligibility;

  const hasVerifiedGpa = isVerified(studentProfile, 'gpa') && isVerified(studentProfile, 'gpaScale');
  const attestationPending = minCGPA > 0 && !hasVerifiedGpa;

  if (minCGPA > 0) {
    if (studentProfile?.gpaScale != null && studentProfile.gpaScale !== 10) {
      return {
        eligible: false,
        code: 'GPA_EQUIVALENCE_REVIEW',
        reason: 'GPA equivalence review required',
      };
    }
    if (studentProfile?.gpa == null) {
      return {
        eligible: false,
        code: 'MISSING_GPA',
        reason: 'GPA is not set on student profile',
      };
    }
    if (cgpa < minCGPA) {
      return { eligible: false, reason: `GPA of ${cgpa.toFixed(2)} is below the minimum required ${minCGPA.toFixed(2)}` };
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
    attestationPending,
    pendingVerificationFields: attestationPending ? ['gpa', 'gpaScale'] : [],
  };
};
