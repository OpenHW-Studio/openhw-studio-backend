import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInstituteGraph,
  generateCampusSyncToken,
  generateInstituteOtp,
  hashOtp,
  isCampusOnline,
  isInstituteScopedMatch,
  maskEmail,
  signPendingInstituteToken,
  verifyOtpHash,
  verifyPendingInstituteToken,
} from './instituteHelpers.js';

test('OTP generation, hashing, and timing-safe verification', () => {
  const otp = generateInstituteOtp();
  assert.match(otp, /^\d{6}$/);
  const h = hashOtp(otp);
  assert.equal(verifyOtpHash(otp, h), true);
  assert.equal(verifyOtpHash('000000', h), otp === '000000');
  assert.equal(verifyOtpHash('12ab56', h), false);
  assert.equal(verifyOtpHash('', h), false);
});

test('maskEmail, generateCampusSyncToken, and isCampusOnline', () => {
  assert.equal(maskEmail('admin@school.edu'), 'ad***@school.edu');
  assert.equal(maskEmail('a@b.edu'), 'a***@b.edu');
  assert.match(generateCampusSyncToken(), /^ohw_sync_[a-f0-9]{48}$/);

  const now = Date.now();
  assert.equal(isCampusOnline(null, 300_000, now), false);
  assert.equal(isCampusOnline(new Date(now - 60_000), 300_000, now), true);
  assert.equal(isCampusOnline(new Date(now - 600_000), 300_000, now), false);
});

test('isInstituteScopedMatch enforces strict institute_admin tenant isolation', () => {
  assert.equal(
    isInstituteScopedMatch({ role: 'institute_admin', instituteId: 'inst-1' }, 'inst-1'),
    true,
  );
  assert.equal(
    isInstituteScopedMatch({ role: 'institute_admin', instituteId: 'inst-1' }, 'inst-2'),
    false,
  );
  assert.equal(
    isInstituteScopedMatch({ role: 'teacher', instituteId: 'inst-1' }, 'inst-1'),
    false,
  );
  assert.equal(
    isInstituteScopedMatch({ role: 'institute_admin', instituteId: null }, 'inst-1'),
    false,
  );
});

test('pending institute OTP token roundtrip and purpose check', () => {
  const secret = 'test-institute-secret';
  const token = signPendingInstituteToken({ id: 'u-1', instituteId: 'inst-1' }, secret);
  const decoded = verifyPendingInstituteToken(token, secret);
  assert.equal(decoded.id, 'u-1');
  assert.equal(decoded.instituteId, 'inst-1');
  assert.equal(decoded.purpose, 'institute_otp');
  assert.throws(() => verifyPendingInstituteToken(token, 'wrong-secret'));
});

test('buildInstituteGraph constructs hierarchy without exposing secrets', () => {
  const graph = buildInstituteGraph({
    institutes: [{ _id: 'inst-1', name: 'Demo High', code: 'DEMO1', status: 'active' }],
    users: [
      { _id: 'm1', name: 'IT Admin', email: 'it@demo.edu', role: 'institute_admin', instituteId: 'inst-1', password: 'secret', instituteOtpHash: 'hash' },
      { _id: 't1', name: 'Ada', email: 'ada@demo.edu', role: 'teacher', instituteId: 'inst-1', password: 'secret' },
      { _id: 's1', name: 'Bob', email: 'bob@demo.edu', role: 'student', instituteId: 'inst-1' },
      { _id: 's2', name: 'Cara', email: 'cara@demo.edu', role: 'student', instituteId: 'inst-1' },
    ],
    classrooms: [
      { _id: 'c1', name: 'Lab 101', joinCode: 'ABC123', teacher: 't1', students: ['s1'], instituteId: 'inst-1' },
    ],
  });

  assert.deepEqual(graph.summary, {
    institutes: 1,
    managers: 1,
    teachers: 1,
    classrooms: 1,
    students: 2,
    totalNodes: 6,
    totalEdges: 5,
  });

  const edgeSet = new Set(graph.edges.map((e) => `${e.from}->${e.to}:${e.relation}`));
  assert.ok(edgeSet.has('institute:inst-1->manager:m1:manages'));
  assert.ok(edgeSet.has('institute:inst-1->teacher:t1:employs'));
  assert.ok(edgeSet.has('teacher:t1->classroom:c1:teaches'));
  assert.ok(edgeSet.has('classroom:c1->student:s1:enrolled'));
  // Unassigned student links straight to institute
  assert.ok(edgeSet.has('institute:inst-1->student:s2:member'));

  // Never leaks password or OTP hashes
  const serialized = JSON.stringify(graph);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('instituteOtpHash'), false);
});
