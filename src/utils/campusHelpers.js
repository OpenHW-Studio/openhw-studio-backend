import crypto from 'node:crypto';

const SIX_DIGIT_CODE_RE = /^\d{6}$/;
const MAX_URL_LENGTH = 512;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate and normalize a School LAN server URL.
 * - Empty/null/undefined returns "" (allows clearing).
 * - Rejects control chars, lengths > 512, embedded credentials, and non-http(s) schemes.
 * - Valid http:/https: URL returns normalized origin+path with no trailing slash.
 * - Invalid/unsafe URL returns null.
 */
export function normalizeLanServerUrl(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

/**
 * Validate and normalize a 6-digit Campus Join Code.
 * - Empty/null/undefined returns "".
 * - Valid 6-digit code returns the trimmed string.
 * - Anything else returns null.
 */
export function normalizeCampusJoinCode(raw) {
  if (raw === undefined || raw === null) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  return SIX_DIGIT_CODE_RE.test(trimmed) ? trimmed : null;
}

/**
 * Generate a random 6-digit Campus Join Code.
 */
export function generateCampusJoinCode() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Check a request for a valid CAMPUS_SYNC_TOKEN using timing-safe comparison.
 * Accepts either `x-campus-sync-token: <token>` or `Authorization: Bearer <token>`.
 */
export function verifyCampusSyncToken(req, env = process.env) {
  const expected = String(env?.CAMPUS_SYNC_TOKEN || '').trim();
  if (!expected) return false;

  const headerToken = String(req?.headers?.['x-campus-sync-token'] || '').trim();
  const authHeader = String(req?.headers?.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = headerToken || bearerToken;
  if (!provided) return false;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;

  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
