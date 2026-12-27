import crypto from 'node:crypto';

const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'on']);
const ALLOWED_ALGS = new Set(['RS256', 'EdDSA']);
const DEFAULT_JWKS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_CLOCK_TOLERANCE_SEC = 30;

let jwksCache = {
  url: null,
  keys: null,
  fetchedAt: 0,
};

/**
 * Check whether Campus (Hybrid Cloud-Auth + LAN) mode is enabled.
 */
export function isCampusMode(env = process.env) {
  const raw = String(env?.CAMPUS_MODE || '').trim().toLowerCase();
  return TRUTHY_VALUES.has(raw);
}

/**
 * Read campus auth configuration from environment variables.
 */
export function getCampusConfig(env = process.env) {
  const rawKey = env?.CAMPUS_CLOUD_PUBLIC_KEY
    ? String(env.CAMPUS_CLOUD_PUBLIC_KEY).replace(/\\n/g, '\n').trim()
    : '';
  const ttlRaw = Number(env?.CAMPUS_JWKS_TTL_MS);
  return {
    enabled: isCampusMode(env),
    publicKey: rawKey || null,
    jwksUrl: env?.CAMPUS_JWKS_URL ? String(env.CAMPUS_JWKS_URL).trim() : null,
    issuer: env?.CAMPUS_JWT_ISSUER ? String(env.CAMPUS_JWT_ISSUER).trim() : null,
    audience: env?.CAMPUS_JWT_AUDIENCE ? String(env.CAMPUS_JWT_AUDIENCE).trim() : null,
    jwksTtlMs: Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : DEFAULT_JWKS_TTL_MS,
    serverId: env?.CAMPUS_SERVER_ID ? String(env.CAMPUS_SERVER_ID).trim() : null,
  };
}

/**
 * Clear the in-memory JWKS key cache (useful for tests or manual key rotation).
 */
export function clearCampusKeyCache() {
  jwksCache = {
    url: null,
    keys: null,
    fetchedAt: 0,
  };
}

function base64UrlDecode(segment) {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new Error('Invalid base64url segment');
  }
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4;
  const padded = padding === 0 ? normalized : normalized + '='.repeat(4 - padding);
  return Buffer.from(padded, 'base64');
}

function parseJsonSegment(segment, label) {
  try {
    return JSON.parse(base64UrlDecode(segment).toString('utf8'));
  } catch {
    throw new Error(`Invalid JWT ${label}`);
  }
}

/**
 * Normalize a PEM string, KeyObject, JWK, array of keys, or JWKS object
 * into an array of `{ kid: string | null, keyObject: crypto.KeyObject }`.
 */
export function normalizeKeyEntries(keyInput) {
  if (!keyInput) return [];

  // JSON string (could be JWKS or single JWK)
  if (typeof keyInput === 'string') {
    const trimmed = keyInput.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return normalizeKeyEntries(JSON.parse(trimmed));
    }
    return [{ kid: null, keyObject: crypto.createPublicKey(trimmed) }];
  }

  // Already a KeyObject
  if (keyInput instanceof crypto.KeyObject) {
    return [{ kid: null, keyObject: keyInput }];
  }

  // JWKS wrapper object: { keys: [...] }
  if (Array.isArray(keyInput?.keys)) {
    return keyInput.keys.flatMap((entry) => normalizeKeyEntries(entry));
  }

  // Array of keys
  if (Array.isArray(keyInput)) {
    return keyInput.flatMap((entry) => normalizeKeyEntries(entry));
  }

  // Single JWK object
  if (typeof keyInput === 'object' && keyInput.kty) {
    return [{
      kid: keyInput.kid ? String(keyInput.kid) : null,
      keyObject: crypto.createPublicKey({ key: keyInput, format: 'jwk' }),
    }];
  }

  // Already normalized entry `{ kid, keyObject }`
  if (typeof keyInput === 'object' && keyInput.keyObject instanceof crypto.KeyObject) {
    return [{
      kid: keyInput.kid ? String(keyInput.kid) : null,
      keyObject: keyInput.keyObject,
    }];
  }

  // Wrapper object `{ kid, key }` or `{ kid, publicKey }`
  if (typeof keyInput === 'object' && (keyInput.key || keyInput.publicKey)) {
    const nested = normalizeKeyEntries(keyInput.key || keyInput.publicKey);
    return nested.map((entry) => ({
      kid: keyInput.kid ? String(keyInput.kid) : entry.kid,
      keyObject: entry.keyObject,
    }));
  }

  throw new Error('Unsupported public key format');
}

/**
 * Verify a Cloud-issued RS256 or Ed25519 (EdDSA) JWT synchronously using a
 * provided public key, JWK, or JWKS.
 */
export function verifyJwtWithPublicKey(token, keyInput, options = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Missing JWT token');
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = parseJsonSegment(headerB64, 'header');
  const payload = parseJsonSegment(payloadB64, 'payload');

  const alg = String(header?.alg || '');
  if (!ALLOWED_ALGS.has(alg)) {
    throw new Error(`Unsupported JWT algorithm: ${alg || 'none'}`);
  }

  const entries = normalizeKeyEntries(keyInput);
  if (entries.length === 0) {
    throw new Error('No campus public key configured');
  }

  const kid = header?.kid ? String(header.kid) : null;
  const candidates = kid
    ? entries.filter((entry) => entry.kid === kid)
    : entries;

  if (candidates.length === 0) {
    throw new Error(`No matching key found for kid "${kid}"`);
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = base64UrlDecode(signatureB64);

  let verified = false;
  for (const { keyObject } of candidates) {
    if (alg === 'RS256') {
      if (keyObject.asymmetricKeyType !== 'rsa') continue;
      if (crypto.verify('RSA-SHA256', signingInput, keyObject, signature)) {
        verified = true;
        break;
      }
    } else if (alg === 'EdDSA') {
      if (keyObject.asymmetricKeyType !== 'ed25519') continue;
      if (crypto.verify(null, signingInput, keyObject, signature)) {
        verified = true;
        break;
      }
    }
  }

  if (!verified) {
    throw new Error('Invalid JWT signature');
  }

  const nowSec = typeof options.nowMs === 'number'
    ? Math.floor(options.nowMs / 1000)
    : Math.floor(Date.now() / 1000);
  const toleranceSec = typeof options.clockToleranceSec === 'number'
    ? options.clockToleranceSec
    : DEFAULT_CLOCK_TOLERANCE_SEC;

  if (typeof payload.exp !== 'number') {
    throw new Error('JWT missing exp claim');
  }
  if (nowSec > payload.exp + toleranceSec) {
    throw new Error('JWT expired');
  }

  if (typeof payload.nbf === 'number' && nowSec < payload.nbf - toleranceSec) {
    throw new Error('JWT not yet valid');
  }

  if (options.issuer && payload.iss !== options.issuer) {
    throw new Error('JWT issuer mismatch');
  }

  if (options.audience) {
    const aud = payload.aud;
    const audList = Array.isArray(aud) ? aud : [aud];
    if (!audList.includes(options.audience)) {
      throw new Error('JWT audience mismatch');
    }
  }

  return payload;
}

/**
 * Resolve and cache the Cloud public key(s) for offline JWT verification.
 * Prefers CAMPUS_CLOUD_PUBLIC_KEY; falls back to fetching/caching CAMPUS_JWKS_URL.
 * If the Cloud JWKS endpoint is temporarily unreachable (offline LAN), a stale
 * cached keyset is reused so classrooms keep running without interruption.
 */
export async function loadCachedPublicKey(options = {}) {
  const env = options.env || process.env;
  const cfg = getCampusConfig(env);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (cfg.publicKey) {
    return normalizeKeyEntries(cfg.publicKey);
  }

  if (!cfg.jwksUrl) {
    throw new Error('CAMPUS_CLOUD_PUBLIC_KEY or CAMPUS_JWKS_URL is required in CAMPUS_MODE');
  }

  const cacheHit =
    jwksCache.url === cfg.jwksUrl &&
    jwksCache.keys &&
    jwksCache.keys.length > 0 &&
    nowMs - jwksCache.fetchedAt < cfg.jwksTtlMs;

  if (cacheHit) {
    return jwksCache.keys;
  }

  if (typeof fetchImpl !== 'function') {
    if (jwksCache.url === cfg.jwksUrl && jwksCache.keys?.length) {
      return jwksCache.keys;
    }
    throw new Error('fetch is unavailable for loading CAMPUS_JWKS_URL');
  }

  try {
    const res = await fetchImpl(cfg.jwksUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
    }
    const jwks = await res.json();
    const entries = normalizeKeyEntries(jwks);
    if (entries.length === 0) {
      throw new Error('JWKS endpoint returned no usable keys');
    }
    jwksCache = {
      url: cfg.jwksUrl,
      keys: entries,
      fetchedAt: nowMs,
    };
    return entries;
  } catch (err) {
    // Graceful offline fallback: keep serving with the last known good JWKS.
    if (jwksCache.url === cfg.jwksUrl && jwksCache.keys?.length) {
      return jwksCache.keys;
    }
    throw err;
  }
}

/**
 * Verify a Cloud-issued RS256/Ed25519 JWT using the configured campus key source.
 */
export async function verifyCampusToken(token, options = {}) {
  const env = options.env || process.env;
  const cfg = getCampusConfig(env);
  const keyInput = options.publicKey || (await loadCachedPublicKey({
    env,
    fetchImpl: options.fetchImpl,
    nowMs: options.nowMs,
  }));

  return verifyJwtWithPublicKey(token, keyInput, {
    issuer: options.issuer ?? cfg.issuer,
    audience: options.audience ?? cfg.audience,
    nowMs: options.nowMs,
    clockToleranceSec: options.clockToleranceSec,
  });
}

/**
 * Normalize verified Cloud JWT claims into the user shape expected by routes.
 */
export function normalizeCampusUserClaims(decoded = {}) {
  const id = decoded.sub || decoded.id || null;
  return {
    _id: id,
    id,
    email: decoded.email || null,
    name: decoded.name || decoded.email || 'Campus User',
    role: decoded.role || 'student',
    classroomIds: Array.isArray(decoded.classroomIds) ? decoded.classroomIds : [],
    campusId: decoded.campusId || null,
    authSource: 'campus-cloud-jwt',
    isCampusFederated: true,
  };
}
