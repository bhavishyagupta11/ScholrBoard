import test from 'node:test';
import assert from 'node:assert/strict';
import { studyDay, studyStreaks } from '../../services/studyCalendar.js';
import { academicEligibility } from '../../services/academicPolicy.js';
import { mayReviewStudent } from '../../services/studentAccess.js';

test('Kolkata midnight, qualifying minutes, same-day sessions and one complete missed day', () => {
  const record = (utc, minutes) => ({ date: studyDay(new Date(utc)), calendarZone: 'Asia/Kolkata', totalMinutesStudied: minutes });
  const rows = [record('2026-11-27T18:29:59Z',1),record('2026-11-27T18:30:00Z',1),record('2026-11-28T01:00:00Z',2),
    record('2026-11-28T18:30:00Z',0), { date: new Date(), sessionsCount: 3, totalMinutesStudied: 12 }];
  assert.deepEqual(studyStreaks(rows, new Date('2026-11-29T18:29:59Z')), { currentStreak: 2, longestStreak: 2, legacyDaysForReview: 1 });
  assert.equal(studyStreaks(rows, new Date('2026-11-29T18:30:00Z')).currentStreak, 0);
});
test('missing academics only restrict specified drives and cross-scale thresholds are explicit', () => {
  const p = { gpa: 3, gpaScale: 4, graduationYear: 2026, attendanceOverall: 0 };
  assert.equal(academicEligibility(p, {}).eligible,true);
  assert.equal(academicEligibility(p, { minCGPA: 7.5 }).code,'VERIFICATION_REQUIRED');
  p.academicVerification = Object.fromEntries(Object.entries(p).map(([k,value]) => [k,{ value, verifiedBy: 'advisor', verifiedAt: new Date() }]));
  assert.equal(academicEligibility(p, { minCGPA: 7.5 }).code,'GPA_EQUIVALENCE_REVIEW');
  assert.equal(academicEligibility(p, { minCGPA: 7.5, gpaThresholds: [{ scale: 4, minimum: 3 }], minAttendance: 0, passingYear: 2026 }).eligible,true);
  p.graduationYear++;
  assert.equal(academicEligibility(p, { passingYear: 2027 }).code,'VERIFICATION_REQUIRED');
});
test('advisor assignment and coordinator department scope govern document review', () => {
  const s = { role: 'student', advisorId: 'advisor', department: 'CSE' };
  assert.equal(mayReviewStudent({role:'faculty',_id:'other'},s),false);
  assert.equal(mayReviewStudent({role:'faculty',_id:'advisor'},s),true);
  assert.equal(mayReviewStudent({role:'faculty',facultyLevel:'coordinator',department:'Other'},s),false);
});
