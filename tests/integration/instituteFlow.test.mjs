import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Institute from '../../src/models/Institute.js';
import User from '../../src/models/User.js';
import {
  buildSyncTokenRotationMetadata,
  generateCampusSyncToken,
  isSyncTokenRotationDue,
} from '../../src/utils/instituteHelpers.js';

const MONGO_URI = process.env.TEST_MONGO_URI || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/openhw_integration_test';

test('Institute + User integration flow with cleanup', async (t) => {
  let connected = false;
  try {
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 2000 });
    connected = mongoose.connection.readyState === 1;
  } catch {
    t.skip(`MongoDB not reachable at ${MONGO_URI}; skipping integration test.`);
    return;
  }

  if (!connected) {
    t.skip('MongoDB readyState is not 1; skipping integration test.');
    return;
  }

  const suffix = crypto.randomBytes(6).toString('hex');
  const code = `INT_${suffix.toUpperCase()}`;
  const email = `int-admin-${suffix}@example.test`;
  let instituteId = null;
  let userId = null;

  try {
    const rotation = buildSyncTokenRotationMetadata();
    const inst = await Institute.create({
      name: `Integration Test Institute ${suffix}`,
      code,
      domain: 'example.test',
      campusSyncToken: generateCampusSyncToken(),
      campusSyncTokenRotatedAt: rotation.rotatedAt,
      campusSyncTokenExpiresAt: rotation.expiresAt,
    });
    instituteId = inst._id;

    const user = await User.create({
      name: 'Integration Admin',
      email,
      role: 'institute_admin',
      instituteId,
      status: 'active',
    });
    userId = user._id;

    const loadedInst = await Institute.findById(instituteId).lean();
    assert.ok(loadedInst);
    assert.equal(loadedInst.code, code);
    assert.equal(isSyncTokenRotationDue(loadedInst.campusSyncTokenExpiresAt), false);

    const loadedUser = await User.findOne({ instituteId, role: 'institute_admin', status: 'active' }).lean();
    assert.ok(loadedUser);
    assert.equal(String(loadedUser._id), String(userId));
  } finally {
    if (userId) await User.deleteOne({ _id: userId });
    if (instituteId) await Institute.deleteOne({ _id: instituteId });
    await mongoose.disconnect();
  }
});
