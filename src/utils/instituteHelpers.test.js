import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
