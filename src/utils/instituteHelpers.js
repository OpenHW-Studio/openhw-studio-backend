import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export const INSTITUTE_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const INSTITUTE_PORTAL_MESSAGE = 'Please sign in at /institute/login';

export function generateInstituteOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp || '').trim()).digest('hex');
}

export function verifyOtpHash(otp, expectedHash) {
  const normalized = String(otp || '').trim();
  if (!/^\d{6}$/.test(normalized) || !expectedHash) return false;
  const actualBuf = Buffer.from(hashOtp(normalized), 'hex');
  const expectedBuf = Buffer.from(String(expectedHash), 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function maskEmail(email = '') {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '***';
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function generateCampusSyncToken() {
  return `ohw_sync_${crypto.randomBytes(24).toString('hex')}`;
}

export function isCampusOnline(lastSeenAt, thresholdMs = 5 * 60 * 1000, nowMs = Date.now()) {
  if (!lastSeenAt) return false;
  const ts = new Date(lastSeenAt).getTime();
  return Number.isFinite(ts) && nowMs - ts <= thresholdMs;
}

export function isInstituteScopedMatch(user, targetInstituteId) {
  if (!user || user.role !== 'institute_admin') return false;
  if (!user.instituteId || !targetInstituteId) return false;
  return String(user.instituteId) === String(targetInstituteId);
}

export function signPendingInstituteToken(payload, secret = process.env.JWT_SECRET) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return jwt.sign(
    {
      purpose: 'institute_otp',
      id: String(payload.id),
      instituteId: payload.instituteId ? String(payload.instituteId) : null,
    },
    secret,
    { expiresIn: '10m' },
  );
}

export function verifyPendingInstituteToken(token, secret = process.env.JWT_SECRET) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  const decoded = jwt.verify(token, secret);
  if (decoded?.purpose !== 'institute_otp' || !decoded?.id) {
    throw new Error('Invalid pending OTP token');
  }
  return decoded;
}
