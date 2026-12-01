/**
 * seedStagingQa.js — Safe, idempotent QA bootstrap script strictly scoped to `scholrboard_staging`.
 *
 * Security invariants:
 *   - Does NOT import `../config/env.js` so it never auto-loads `server/.env`.
 *   - Refuses to run in `NODE_ENV=test` or if the MongoDB URI targets any database
 *     other than `scholrboard_staging`.
 *   - Never embeds hardcoded passwords or logs secrets/connection strings.
 *
 * Required environment variables:
 *   - STAGING_MONGODB_URI (or MONGODB_URI) targeting `/scholrboard_staging`
 *   - QA_ADMIN_EMAIL
 *   - QA_SEED_PASSWORD (minimum 12 characters)
 *
 * Optional environment variables:
 *   - QA_ADVISOR_EMAIL
 *   - QA_COORDINATOR_EMAIL
 *   - QA_STUDENT_EMAIL
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Profile from '../models/Profile.js';
import Track from '../models/Track.js';
import { TEST_EMAIL_REGEX } from '../utils/testFilters.js';

const REQUIRED_DB_NAME = 'scholrboard_staging';

const TRACKS = [
  {
    name: 'Software Engineering Track',
    code: 'software_engineering',
    slug: 'software_engineering',
    dashboardType: 'engineering',
    description: 'CSE, IT, AI, AIML, AIDS, Data Science, Cyber Security, Cloud Computing, Computer Engineering, Software Engineering.',
    icon: '💻',
    color: '#3b82f6',
    enableCodingModule: true,
    enableDeveloperScore: true,
    enableTalentDiscovery: true,
    enableInternships: true,
    enableResearch: false,
    enablePlacements: true,
    enableActivities: true,
    enableCertifications: true,
    enableProjects: true,
  },
  {
    name: 'Core Engineering Track',
    code: 'core_engineering',
    slug: 'core_engineering',
    dashboardType: 'core_engineering',
    description: 'ECE, EEE, EE, Mechanical, Civil, Chemical, Biotech, Production, Automobile, Aerospace, Instrumentation, Metallurgy.',
    icon: '⚙️',
    color: '#10b981',
    enableCodingModule: false,
    enableDeveloperScore: false,
    enableTalentDiscovery: false,
    enableInternships: true,
    enableResearch: false,
    enablePlacements: true,
    enableActivities: true,
    enableCertifications: true,
    enableProjects: true,
  },
];

export function extractMongoDatabaseName(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  try {
    const parsed = new URL(uri.trim());
    return parsed.pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    const cleaned = uri.trim().split('?')[0];
    const lastSlash = cleaned.lastIndexOf('/');
    return lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : '';
  }
}

async function upsertQaUser({ email, password, name, role, facultyLevel, facultyId, studentId, department, semester, trackId, advisorId }) {
  if (TEST_EMAIL_REGEX.test(email)) {
    throw new Error(`Email rejected because it matches TEST_EMAIL_REGEX and would be hidden from staging analytics: ${email}`);
  }

  let user = await User.findOne({ email });
  const fields = {
    email,
    name,
    role,
    verified: true,
    isActive: true,
    ...(facultyLevel ? { facultyLevel } : {}),
    ...(facultyId ? { facultyId } : {}),
    ...(studentId ? { studentId } : {}),
    ...(department ? { department } : {}),
    ...(semester ? { semester } : {}),
    ...(trackId !== undefined ? { trackId } : {}),
    ...(advisorId !== undefined ? { advisorId } : {}),
  };

  if (user) {
    Object.assign(user, fields);
    user.password = password;
    await user.save();
  } else {
    user = await User.create({ ...fields, password });
  }

  await Profile.findOneAndUpdate(
    { userId: user._id },
    { $setOnInsert: { userId: user._id, bio: `Staging QA ${role} account` } },
    { upsert: true, new: true }
  );

  return user;
}

export async function runStagingQaSeed() {
  if (process.env.NODE_ENV === 'test') {
    throw new Error('Refusing to run staging QA seed under NODE_ENV=test');
  }

  const mongoUri = (process.env.STAGING_MONGODB_URI || process.env.MONGODB_URI || '').trim();
  const dbName = extractMongoDatabaseName(mongoUri);
  if (dbName !== REQUIRED_DB_NAME) {
    throw new Error(`Refusing to seed: target database "${dbName || 'unset'}" is not "${REQUIRED_DB_NAME}".`);
  }

  const adminEmail = (process.env.QA_ADMIN_EMAIL || '').trim().toLowerCase();
  const advisorEmail = (process.env.QA_ADVISOR_EMAIL || '').trim().toLowerCase();
  const coordinatorEmail = (process.env.QA_COORDINATOR_EMAIL || '').trim().toLowerCase();
  const studentEmail = (process.env.QA_STUDENT_EMAIL || '').trim().toLowerCase();
  const password = process.env.QA_SEED_PASSWORD || '';

  if (!adminEmail) {
    throw new Error('QA_ADMIN_EMAIL is required.');
  }
  if (password.length < 12) {
    throw new Error('QA_SEED_PASSWORD must be at least 12 characters long.');
  }

  await mongoose.connect(mongoUri, { dbName: REQUIRED_DB_NAME });
  try {
    if (mongoose.connection.name !== REQUIRED_DB_NAME) {
      throw new Error(`Connected DB "${mongoose.connection.name}" does not match "${REQUIRED_DB_NAME}".`);
    }

    let softwareTrack = null;
    for (const trackData of TRACKS) {
      const track = await Track.findOneAndUpdate(
        { slug: trackData.slug },
        { $set: trackData },
        { upsert: true, new: true }
      );
      if (trackData.slug === 'software_engineering') {
        softwareTrack = track;
      }
      console.log(`[STAGING-SEED] Track ready: ${track.slug} (${track._id})`);
    }

    const admin = await upsertQaUser({
      email: adminEmail,
      password,
      name: 'QA Staging Admin',
      role: 'admin',
    });
    console.log(`[STAGING-SEED] Admin ready: ${admin._id}`);

    let advisor = null;
    if (advisorEmail) {
      advisor = await upsertQaUser({
        email: advisorEmail,
        password,
        name: 'Dr. QA Faculty Advisor',
        role: 'faculty',
        facultyLevel: 'faculty',
        facultyId: 'QA-FAC-001',
        department: 'CSE',
      });
      console.log(`[STAGING-SEED] Advisor ready: ${advisor._id}`);
    }

    if (coordinatorEmail) {
      const coordinator = await upsertQaUser({
        email: coordinatorEmail,
        password,
        name: 'Prof. QA Coordinator',
        role: 'faculty',
        facultyLevel: 'coordinator',
        facultyId: 'QA-FAC-002',
        department: 'CSE',
      });
      console.log(`[STAGING-SEED] Coordinator ready: ${coordinator._id}`);
    }

    if (studentEmail) {
      const student = await upsertQaUser({
        email: studentEmail,
        password,
        name: 'QA Staging Student',
        role: 'student',
        studentId: 'QA-STU-001',
        department: 'CSE',
        semester: 6,
        trackId: softwareTrack?._id || null,
        advisorId: advisor?._id || null,
      });
      console.log(`[STAGING-SEED] Student ready: ${student._id} (advisor=${advisor?._id || 'none'})`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

const isEntryPoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntryPoint) {
  runStagingQaSeed()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[STAGING-SEED ERROR]', err.message);
      process.exit(1);
    });
}
