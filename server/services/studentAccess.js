import User from '../models/User.js';

export function mayReviewStudent(actor, student) {
  if (!student || student.role !== 'student') return false;
  if (actor.role === 'admin') return true;
  if (actor.role !== 'faculty') return false;
  if (actor.facultyLevel === 'coordinator') return Boolean(actor.department && actor.department === student.department);
  return Boolean(student.advisorId && String(student.advisorId) === String(actor._id));
}

export async function mayReadDocument(actor, ownerId) {
  if (!ownerId) return false;
  if (String(actor._id) === String(ownerId) || actor.role === 'admin') return true;
  if (actor.role !== 'faculty') return false;
  return mayReviewStudent(actor, await User.findById(ownerId).select('role advisorId department').lean());
}
