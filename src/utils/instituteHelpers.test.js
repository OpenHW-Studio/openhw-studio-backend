import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMPUS_SYNC_TOKEN_TTL_MS,
  buildInstituteGraph,
  buildSyncTokenRotationMetadata,
  evaluateOtpAttempt,
  generateCampusSyncToken,
  generateInstituteOtp,
  hashOtp,
  isCampusOnline,
  isInstituteScopedMatch,
  isSyncTokenRotationDue,
  maskEmail,
  sendWithRetry,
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

test('evaluateOtpAttempt enforces 5-attempt brute-force lockout and expiry', () => {
  const otp = '482910';
  const expectedHash = hashOtp(otp);
  const expiresAt = new Date(Date.now() + 60_000);

  // Attempt 1..4 fail with 401
  const fail1 = evaluateOtpAttempt({ otp: '000000', expectedHash, expiresAt, attempts: 0 });
  assert.equal(fail1.ok, false);
  assert.equal(fail1.status, 401);
  assert.equal(fail1.clearOtp, false);
  assert.equal(fail1.attempts, 1);

  // Attempt 5 triggers 429 lockout and clears OTP
  const fail5 = evaluateOtpAttempt({ otp: '000000', expectedHash, expiresAt, attempts: 4 });
  assert.equal(fail5.ok, false);
  assert.equal(fail5.status, 429);
  assert.equal(fail5.clearOtp, true);

  // Expired OTP rejected and cleared
  const expired = evaluateOtpAttempt({
    otp,
    expectedHash,
    expiresAt: new Date(Date.now() - 1000),
    attempts: 0,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 401);
  assert.equal(expired.clearOtp, true);

  // Valid OTP passes
  const ok = evaluateOtpAttempt({ otp, expectedHash, expiresAt, attempts: 2 });
  assert.equal(ok.ok, true);
  assert.equal(ok.clearOtp, true);
});

test('sync token rotation metadata sets 90-day expiry and detects rotation due', () => {
  const nowMs = Date.UTC(2026, 0, 1);
  const { rotatedAt, expiresAt } = buildSyncTokenRotationMetadata(nowMs);
  assert.equal(rotatedAt.getTime(), nowMs);
  assert.equal(expiresAt.getTime(), nowMs + CAMPUS_SYNC_TOKEN_TTL_MS);

  assert.equal(isSyncTokenRotationDue(null, undefined, nowMs), true);
  assert.equal(isSyncTokenRotationDue(expiresAt, 7 * 86_400_000, nowMs), false);
  // 5 days before expiry is within 7-day warning window
  assert.equal(
    isSyncTokenRotationDue(expiresAt, 7 * 86_400_000, expiresAt.getTime() - 5 * 86_400_000),
    true,
  );
  // Expired token
  assert.equal(
    isSyncTokenRotationDue(expiresAt, 7 * 86_400_000, expiresAt.getTime() + 1000),
    true,
  );
});

test('sendWithRetry retries with 250ms then 750ms backoff and succeeds or rethrows', async () => {
  const recordedDelays = [];
  let calls = 0;
  const result = await sendWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error(`transient-${calls}`);
      return 'sent';
    },
    {
      delaysMs: [250, 750],
      sleep: async (ms) => { recordedDelays.push(ms); },
    },
  );
  assert.equal(result, 'sent');
  assert.equal(calls, 3);
  assert.deepEqual(recordedDelays, [250, 750]);

  const failDelays = [];
  let failCalls = 0;
  await assert.rejects(
    () =>
      sendWithRetry(
        async () => {
          failCalls += 1;
          throw new Error('smtp-down');
        },
        {
          delaysMs: [250, 750],
          sleep: async (ms) => { failDelays.push(ms); },
        },
      ),
    /smtp-down/,
  );
  assert.equal(failCalls, 3);
  assert.deepEqual(failDelays, [250, 750]);
});
