import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { validateIntegrationTestDatabaseUri } from '../helpers/testDatabaseGuard.js';
import User from '../../models/User.js';
import Profile from '../../models/Profile.js';
import OdRequest from '../../models/OdRequest.js';
import SupportTicket from '../../models/SupportTicket.js';
import ticketRoutes from '../../routes/tickets.js';
import analyticsRoutes from '../../routes/analytics.js';
import userRoutes from '../../routes/users.js';
import odRoutes from '../../routes/od.js';
import opportunityRoutes from '../../routes/opportunities.js';
import scholarshipRoutes from '../../routes/scholarships.js';
import placementRoutes from '../../routes/placements.js';
import announcementRoutes from '../../routes/announcements.js';
import profileRoutes from '../../routes/profile.js';
import supportRoutes from '../../routes/support.js';
import documentRoutes from '../../routes/documents.js';

describe('Role Authorization Matrix Integration Tests (Coordinator, Advisor, Student, Admin)', () => {
  const origSecret = process.env.JWT_SECRET;
  let server;
  let baseUrl;
  let student;
  let advisor;
  let coordinator;
  let admin;
  let unassignedOd;
  let assignedOd;
  let ticket;
  let studentToken;
  let advisorToken;
  let coordToken;
  let adminToken;

  const signToken = (u) => jwt.sign(
    { userId: u._id, _id: u._id, role: u.role, facultyLevel: u.facultyLevel || 'faculty' },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  const reqApi = async (method, urlPath, token, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };

  before(async () => {
    const uri = process.env.MONGODB_URI_TEST;
    validateIntegrationTestDatabaseUri(uri);
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'rbac_integration_test_secret_v14';
    await mongoose.connect(uri);
    await Promise.all([
      User.deleteMany({}),
      Profile.deleteMany({}),
      OdRequest.deleteMany({}),
      SupportTicket.deleteMany({}),
    ]);

    advisor = await User.create({
      name: 'Prof. Advisor RBAC',
      email: 'advisor.rbac@college.edu',
      password: 'Password@123',
      role: 'faculty',
      facultyLevel: 'faculty',
      facultyId: 'FAC-RBAC-1',
      department: 'CSE',
      isActive: true,
      verified: true,
    });
    coordinator = await User.create({
      name: 'Dr. Coordinator RBAC',
      email: 'coordinator.rbac@college.edu',
      password: 'Password@123',
      role: 'faculty',
      facultyLevel: 'coordinator',
      facultyId: 'FAC-RBAC-2',
      department: 'CSE',
      isActive: true,
      verified: true,
    });
    admin = await User.create({
      name: 'Admin RBAC',
      email: 'admin.rbac@college.edu',
      password: 'Password@123',
      role: 'admin',
      isActive: true,
      verified: true,
    });
    student = await User.create({
      name: 'Student RBAC',
      email: 'student.rbac@college.edu',
      password: 'Password@123',
      role: 'student',
      studentId: 'STU-RBAC-1',
      department: 'CSE',
      semester: 6,
      advisorId: advisor._id,
      isActive: true,
      verified: true,
    });
    await Profile.create({ userId: student._id, gpa: 8.5, gpaScale: 10 });

    const unassignedStudent = await User.create({
      name: 'Unassigned CSE Student',
      email: 'unassigned.rbac@college.edu',
      password: 'Password@123',
      role: 'student',
      studentId: 'STU-RBAC-2',
      department: 'CSE',
      semester: 6,
      advisorId: null,
      isActive: true,
      verified: true,
    });
    await Profile.create({ userId: unassignedStudent._id, gpa: 8.0, gpaScale: 10 });

    assignedOd = await OdRequest.create({
      studentId: student._id,
      eventName: 'Advisor Owned OD',
      eventDate: new Date('2026-11-25'),
      status: 'Pending',
    });
    unassignedOd = await OdRequest.create({
      studentId: unassignedStudent._id,
      eventName: 'Unassigned OD',
      eventDate: new Date('2026-11-26'),
      status: 'Pending',
    });
    ticket = await SupportTicket.create({
      subject: 'RBAC Support Ticket',
      description: 'RBAC verification ticket body',
      category: 'Other',
      priority: 'low',
      createdBy: student._id,
      targetRole: 'faculty',
      flow: 'student_to_faculty',
      assignedTo: advisor._id,
      department: 'CSE',
    });

    studentToken = signToken(student);
    advisorToken = signToken(advisor);
    coordToken = signToken(coordinator);
    adminToken = signToken(admin);

    const app = express();
    app.use(express.json());
    app.use('/api/tickets', ticketRoutes);
    app.use('/api/analytics', analyticsRoutes);
    app.use('/api/users', userRoutes);
    app.use('/api/od', odRoutes);
    app.use('/api/opportunities', opportunityRoutes);
    app.use('/api/scholarships', scholarshipRoutes);
    app.use('/api/placements', placementRoutes);
    app.use('/api/announcements', announcementRoutes);
    app.use('/api/profile', profileRoutes);
    app.use('/api/support', supportRoutes);
    app.use('/api/documents', documentRoutes);

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}/api`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (origSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origSecret;
  });

  beforeEach(async () => {
    await OdRequest.findByIdAndUpdate(assignedOd._id, { status: 'Pending' });
  });

  it('denies coordinator, advisor, and student on all admin-only endpoints (HTTP 403)', async () => {
    const adminOnlyCalls = [
      ['GET', '/tickets/all'],
      ['PATCH', `/tickets/${ticket._id}/assign`, { assignedToId: advisor._id }],
      ['PATCH', `/tickets/${ticket._id}/status`, { status: 'in_progress' }],
      ['GET', '/analytics/system'],
      ['GET', '/analytics/placements'],
      ['POST', '/users/faculty', { name: 'F', email: 'f@college.edu', password: 'Password@123', facultyId: 'F99', department: 'CSE' }],
      ['PUT', '/users/assign-advisor', { studentIds: [student._id], advisorId: advisor._id }],
      ['GET', '/users/advisor/health'],
      ['PUT', `/users/${coordinator._id}`, { role: 'admin' }],
      ['DELETE', `/users/${student._id}`],
      ['GET', '/od'],
      ['POST', '/opportunities', { companyName: 'TestCo', roleTitle: 'SDE' }],
      ['POST', '/scholarships', { name: 'Merit', provider: 'Inst' }],
      ['POST', '/placements', { companyName: 'OldCo', role: 'SDE' }],
      ['POST', '/announcements', { title: 'Notice', message: 'Body' }],
      ['PUT', `/profile/${student._id}/gpa-scale`, { gpaScale: 10 }],
      ['GET', '/support/contact'],
      ['GET', `/documents/owners/${student._id}`],
    ];

    for (const [roleName, token] of [['coordinator', coordToken], ['advisor', advisorToken], ['student', studentToken]]) {
      for (const [method, urlPath, body] of adminOnlyCalls) {
        const res = await reqApi(method, urlPath, token, body);
        assert.equal(res.status, 403, `Expected 403 for ${roleName} on ${method} ${urlPath}, got ${res.status}`);
      }
    }

    // Confirm privilege-escalation PUT did NOT alter coordinator role in MongoDB
    const persistedCoord = await User.findById(coordinator._id);
    assert.equal(persistedCoord.role, 'faculty');
    assert.equal(persistedCoord.facultyLevel, 'coordinator');
  });

  it('preserves legitimate coordinator, advisor, student, and admin permissions and department/advisee boundaries', async () => {
    // Coordinator retains coordinator analytics, pending OD list, assigned tickets, and dept student list
    assert.equal((await reqApi('GET', '/analytics/coordinator', coordToken)).status, 200);
    assert.equal((await reqApi('GET', '/od/pending', coordToken)).status, 200);
    assert.equal((await reqApi('GET', '/tickets/assigned', coordToken)).status, 200);
    assert.equal((await reqApi('GET', '/users/advisor/students', coordToken)).status, 200);

    // Coordinator cannot approve unassigned student's OD (403)
    const coordUnassignedReview = await reqApi('PUT', `/od/review/${unassignedOd._id}`, coordToken, {
      status: 'Approved',
      remarks: 'Unauthorized coordinator attempt',
    });
    assert.equal(coordUnassignedReview.status, 403);

    // Assigned advisor CAN review their advisee's OD (200)
    const advisorReview = await reqApi('PUT', `/od/review/${assignedOd._id}`, advisorToken, {
      status: 'Approved',
      remarks: 'Advisor approved',
    });
    assert.equal(advisorReview.status, 200);

    // Student stays blocked from faculty/coordinator routes (403)
    assert.equal((await reqApi('GET', '/analytics/coordinator', studentToken)).status, 403);
    assert.equal((await reqApi('GET', '/od/pending', studentToken)).status, 403);
    assert.equal((await reqApi('PUT', `/profile/${student._id}/academic-verification`, studentToken, { gpa: { verified: true } })).status, 403);

    // Admin retains access across admin endpoints (and gets 403 on student/faculty-only routes like /analytics/coordinator)
    assert.equal((await reqApi('GET', '/tickets/all', adminToken)).status, 200);
    assert.equal((await reqApi('GET', '/analytics/system', adminToken)).status, 200);
    assert.equal((await reqApi('GET', '/users/advisor/health', adminToken)).status, 200);
    assert.equal((await reqApi('GET', '/od', adminToken)).status, 200);
    assert.equal((await reqApi('GET', '/support/contact', adminToken)).status, 200);
    assert.equal((await reqApi('GET', '/analytics/coordinator', adminToken)).status, 403);
  });
});
