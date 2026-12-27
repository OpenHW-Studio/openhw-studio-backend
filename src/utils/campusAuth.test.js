import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  clearCampusKeyCache,
  getCampusConfig,
  isCampusMode,
  loadCachedPublicKey,
  normalizeCampusUserClaims,
  verifyCampusToken,
  verifyJwtWithPublicKey,
} from './campusAuth.js';

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signJwt({ header, payload, privateKey, alg }) {
  const headerB64 = b64url(JSON.stringify({ typ: 'JWT', alg, ...header }));
  const payloadB64 = b64url(JSON.stringify(payload));
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const sig =
    alg === 'RS256'
      ? crypto.sign('RSA-SHA256', signingInput, privateKey)
      : alg === 'EdDSA'
        ? crypto.sign(null, signingInput, privateKey)
        : Buffer.alloc(0);
  return `${headerB64}.${payloadB64}.${b64url(sig)}`;
}

const rsaPair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const edPair = crypto.generateKeyPairSync('ed25519');
const edPublicPem = edPair.publicKey.export({ type: 'spki', format: 'pem' });
const edPublicJwk = {
  ...edPair.publicKey.export({ format: 'jwk' }),
  kid: 'ed-key-1',
};

const nowSec = Math.floor(Date.now() / 1000);

test('isCampusMode parses truthy and falsy env values safely', () => {
  assert.equal(isCampusMode({}), false);
  assert.equal(isCampusMode({ CAMPUS_MODE: 'false' }), false);
  assert.equal(isCampusMode({ CAMPUS_MODE: '0' }), false);
  assert.equal(isCampusMode({ CAMPUS_MODE: 'true' }), true);
  assert.equal(isCampusMode({ CAMPUS_MODE: 'TRUE' }), true);
  assert.equal(isCampusMode({ CAMPUS_MODE: '1' }), true);
  assert.equal(isCampusMode({ CAMPUS_MODE: 'yes' }), true);
});

test('getCampusConfig unescapes newline-escaped PEM keys', () => {
  const escaped = rsaPair.publicKey.replace(/\n/g, '\\n');
  const cfg = getCampusConfig({
    CAMPUS_MODE: 'true',
    CAMPUS_CLOUD_PUBLIC_KEY: escaped,
    CAMPUS_JWT_ISSUER: 'https://cloud.openhw.test',
    CAMPUS_JWT_AUDIENCE: 'campus-lan',
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.publicKey, rsaPair.publicKey.trim());
  assert.equal(cfg.issuer, 'https://cloud.openhw.test');
  assert.equal(cfg.audience, 'campus-lan');
});

test('verifies valid RS256 token with PEM public key', () => {
  const token = signJwt({
    alg: 'RS256',
    privateKey: rsaPair.privateKey,
    payload: {
      sub: 'user-123',
      email: 'student@school.edu',
      role: 'student',
      iss: 'https://cloud.openhw.test',
      aud: 'campus-lan',
      exp: nowSec + 300,
    },
  });

  const decoded = verifyJwtWithPublicKey(token, rsaPair.publicKey, {
    issuer: 'https://cloud.openhw.test',
    audience: 'campus-lan',
  });
  assert.equal(decoded.sub, 'user-123');
  assert.equal(decoded.email, 'student@school.edu');

  const claims = normalizeCampusUserClaims(decoded);
  assert.equal(claims._id, 'user-123');
  assert.equal(claims.id, 'user-123');
  assert.equal(claims.isCampusFederated, true);
  assert.equal(claims.authSource, 'campus-cloud-jwt');
});

test('verifies valid Ed25519 (EdDSA) token with PEM public key', () => {
  const token = signJwt({
    alg: 'EdDSA',
    privateKey: edPair.privateKey,
    payload: {
      sub: 'teacher-42',
      role: 'teacher',
      classroomIds: ['cls-1', 'cls-2'],
      exp: nowSec + 300,
    },
  });

  const decoded = verifyJwtWithPublicKey(token, edPublicPem);
  assert.equal(decoded.sub, 'teacher-42');
  assert.deepEqual(decoded.classroomIds, ['cls-1', 'cls-2']);
});

test('rejects alg=none, HS256, wrong signature, expired, issuer and audience mismatches', () => {
  const basePayload = { sub: 'u1', iss: 'good-iss', aud: 'good-aud', exp: nowSec + 300 };

  // alg=none
  const noneToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(basePayload))}.`;
  assert.throws(() => verifyJwtWithPublicKey(noneToken, rsaPair.publicKey), /Unsupported JWT algorithm/);

  // HS256 algorithm confusion attempt
  const hsHeader = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const hsPayload = b64url(JSON.stringify(basePayload));
  const hsSig = crypto.createHmac('sha256', rsaPair.publicKey).update(`${hsHeader}.${hsPayload}`).digest();
  const hsToken = `${hsHeader}.${hsPayload}.${b64url(hsSig)}`;
  assert.throws(() => verifyJwtWithPublicKey(hsToken, rsaPair.publicKey), /Unsupported JWT algorithm/);

  // Tampered payload
  const validToken = signJwt({ alg: 'EdDSA', privateKey: edPair.privateKey, payload: basePayload });
  const parts = validToken.split('.');
  const tampered = `${parts[0]}.${b64url(JSON.stringify({ ...basePayload, role: 'admin' }))}.${parts[2]}`;
  assert.throws(() => verifyJwtWithPublicKey(tampered, edPublicPem), /Invalid JWT signature/);

  // Expired
  const expiredToken = signJwt({
    alg: 'EdDSA',
    privateKey: edPair.privateKey,
    payload: { ...basePayload, exp: nowSec - 120 },
  });
  assert.throws(() => verifyJwtWithPublicKey(expiredToken, edPublicPem), /JWT expired/);

  // Issuer mismatch
  assert.throws(
    () => verifyJwtWithPublicKey(validToken, edPublicPem, { issuer: 'wrong-iss' }),
    /issuer mismatch/,
  );

  // Audience mismatch
  assert.throws(
    () => verifyJwtWithPublicKey(validToken, edPublicPem, { audience: 'wrong-aud' }),
    /audience mismatch/,
  );
});

test('loads JWKS, caches it, matches kid, and falls back to stale cache when offline', async () => {
  clearCampusKeyCache();
  let calls = 0;
  const env = {
    CAMPUS_MODE: 'true',
    CAMPUS_JWKS_URL: 'https://cloud.openhw.test/.well-known/jwks.json',
    CAMPUS_JWKS_TTL_MS: '1000',
  };

  const fetchOnline = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return { keys: [edPublicJwk] };
      },
    };
  };

  const token = signJwt({
    alg: 'EdDSA',
    header: { kid: 'ed-key-1' },
    privateKey: edPair.privateKey,
    payload: { sub: 'offline-kid', exp: nowSec + 300 },
  });

  // First call fetches JWKS
  const verified1 = await verifyCampusToken(token, { env, fetchImpl: fetchOnline, nowMs: 1000 });
  assert.equal(verified1.sub, 'offline-kid');
  assert.equal(calls, 1);

  // Within TTL uses cache (no fetch)
  await loadCachedPublicKey({ env, fetchImpl: fetchOnline, nowMs: 1500 });
  assert.equal(calls, 1);

  // After TTL expires, if Cloud is unreachable, stale cached keys are reused
  const fetchOffline = async () => {
    calls += 1;
    throw new Error('ECONNREFUSED');
  };
  const verified2 = await verifyCampusToken(token, { env, fetchImpl: fetchOffline, nowMs: 5000 });
  assert.equal(verified2.sub, 'offline-kid');
  assert.equal(calls, 2);

  clearCampusKeyCache();
});
