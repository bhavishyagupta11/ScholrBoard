import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { validateIntegrationTestDatabaseUri } from '../helpers/testDatabaseGuard.js';
import Profile from '../../models/Profile.js';
import Placement from '../../models/Placement.js';
import { applyToPlacement, getMyPlacements } from '../../controllers/placementController.js';

function response() {
  return {
    code: 200,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('legacy placement listing and application use the same academic eligibility', async () => {
  const uri = process.env.MONGODB_URI_TEST;
  validateIntegrationTestDatabaseUri(uri);
  await mongoose.connect(uri);
  const user = { _id: new mongoose.Types.ObjectId(), semester: 4, department: 'QA' };
  const rival = { ...user, _id: new mongoose.Types.ObjectId() };
  const id = new mongoose.Types.ObjectId();
  try {
    await Profile.create({ userId: user._id, gpa: 3, gpaScale: 4 });
    await Placement.create({
      _id: id, postedBy: user._id, role: 'QA intern', company: 'QA', jobType: 'Internship',
      minGPA: 8, maxApplicants: 1, eligibleDepartments: ['QA'], deadline: new Date(Date.now() + 86400000),
    });
    const listed = async () => {
      const res = response();
      await getMyPlacements({ user, query: { limit: 100 } }, res);
      assert.equal(res.code, 200);
      return res.body.placements.some(p => p._id.equals(id));
    };
    const apply = async (applicant = user) => {
      const res = response();
      await applyToPlacement({ user: applicant, params: { id } }, res);
      return res.code;
    };
    assert.equal(await listed(), false);
    assert.equal(await apply(), 400);
    await Placement.updateOne({ _id: id }, { $set: { minGPA: 7.5 } });
    assert.equal(await listed(), false); // 3/4 has no ten-point equivalence.
    const attested = value => ({ value, verifiedBy: user._id, verifiedAt: new Date() });
    await Profile.updateOne({ userId: user._id }, { $set: { gpa: 7.5, gpaScale: 10, academicVerification: { gpa: attested(7.5), gpaScale: attested(10) } } });
    assert.equal(await listed(), true);
    assert.deepEqual((await Promise.all([apply(), apply()])).sort(), [200, 409]);
    assert.equal((await Placement.findById(id)).applicants.length, 1);
    await Profile.create({ userId:rival._id, gpa:7.5, gpaScale:10, academicVerification:{gpa:attested(7.5),gpaScale:attested(10)} });
    await Placement.updateOne({_id:id},{$set:{applicants:[]}});
    assert.deepEqual((await Promise.all([apply(user),apply(rival)])).sort(),[200,409]);
    assert.equal((await Placement.findById(id)).applicants.length,1);
  } finally {
    await Promise.all([Profile.deleteMany({ userId: { $in: [user._id,rival._id] } }), Placement.deleteOne({ _id: id })]);
    await mongoose.disconnect();
  }
});
