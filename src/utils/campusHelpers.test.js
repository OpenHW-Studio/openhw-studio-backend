import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import campusRoutes from '../routes/campus.js';
import {
  generateCampusJoinCode,
  normalizeCampusJoinCode,
  normalizeLanServerUrl,
  verifyCampusSyncToken,
} from './campusHelpers.js';

function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/campus', campusRoutes);
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('normalizeLanServerUrl validates http/https and strips trailing slashes', () => {
  assert.equal(normalizeLanServerUrl(''), '');
  assert.equal(normalizeLanServerUrl(null), '');
  assert.equal(normalizeLanServerUrl('  http://192.168.1.50:5000/// '), 'http://192.168.1.50:5000');
  assert.equal(normalizeLanServerUrl('https://openhw.local/'), 'https://openhw.local');
  assert.equal(normalizeLanServerUrl('javascript:alert(1)'), null);
  assert.equal(normalizeLanServerUrl('ftp://files.local'), null);
  assert.equal(normalizeLanServerUrl('not-a-url'), null);
  assert.equal(normalizeLanServerUrl('https://user:pass@openhw.local'), null);
  assert.equal(normalizeLanServerUrl(`https://openhw.local/${'a'.repeat(520)}`), null);
});

test('normalizeCampusJoinCode and generateCampusJoinCode enforce 6-digit format', () => {
  assert.equal(normalizeCampusJoinCode(''), '');
  assert.equal(normalizeCampusJoinCode(' 482910 '), '482910');
  assert.equal(normalizeCampusJoinCode('12345'), null);
  assert.equal(normalizeCampusJoinCode('1234567'), null);
  assert.equal(normalizeCampusJoinCode('12ab56'), null);

  for (let i = 0; i < 10; i++) {
    const code = generateCampusJoinCode();
    assert.match(code, /^\d{6}$/);
  }
});

test('verifyCampusSyncToken validates x-campus-sync-token and Bearer headers', () => {
  const env = { CAMPUS_SYNC_TOKEN: 'secret-sync-token-123' };
  assert.equal(verifyCampusSyncToken({ headers: {} }, env), false);
  assert.equal(
    verifyCampusSyncToken({ headers: { 'x-campus-sync-token': 'wrong' } }, env),
    false,
  );
  assert.equal(
    verifyCampusSyncToken({ headers: { 'x-campus-sync-token': 'secret-sync-token-123' } }, env),
    true,
  );
  assert.equal(
    verifyCampusSyncToken({ headers: { authorization: 'Bearer secret-sync-token-123' } }, env),
    true,
  );
  assert.equal(
    verifyCampusSyncToken({ headers: { 'x-campus-sync-token': 'secret-sync-token-123' } }, {}),
    false,
  );
});

test('GET /api/campus/info reflects CAMPUS_MODE env settings', async () => {
  const prevMode = process.env.CAMPUS_MODE;
  const prevUrl = process.env.CAMPUS_LAN_URL;
  const prevCode = process.env.CAMPUS_JOIN_CODE;
  const prevId = process.env.CAMPUS_SERVER_ID;
  const { server, baseUrl } = await startServer();

  try {
    delete process.env.CAMPUS_MODE;
    const offRes = await fetch(`${baseUrl}/api/campus/info`);
    assert.equal(offRes.status, 200);
    assert.deepEqual(await offRes.json(), { campusMode: false });

    process.env.CAMPUS_MODE = 'true';
    process.env.CAMPUS_LAN_URL = 'https://openhw.local';
    process.env.CAMPUS_JOIN_CODE = '654321';
    process.env.CAMPUS_SERVER_ID = 'box-lab-1';

    const onRes = await fetch(`${baseUrl}/api/campus/info`);
    assert.equal(onRes.status, 200);
    assert.deepEqual(await onRes.json(), {
      campusMode: true,
      lanServerUrl: 'https://openhw.local',
      campusJoinCode: '654321',
      campusBoxId: 'box-lab-1',
    });
  } finally {
    server.close();
    if (prevMode === undefined) delete process.env.CAMPUS_MODE;
    else process.env.CAMPUS_MODE = prevMode;
    if (prevUrl === undefined) delete process.env.CAMPUS_LAN_URL;
    else process.env.CAMPUS_LAN_URL = prevUrl;
    if (prevCode === undefined) delete process.env.CAMPUS_JOIN_CODE;
    else process.env.CAMPUS_JOIN_CODE = prevCode;
    if (prevId === undefined) delete process.env.CAMPUS_SERVER_ID;
    else process.env.CAMPUS_SERVER_ID = prevId;
  }
});

test('GET /api/campus/resolve/:code rejects non-6-digit codes with 400', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await fetch(`${baseUrl}/api/campus/resolve/abc`);
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('POST /api/campus/heartbeat rejects invalid lanServerUrl even with sync token', async () => {
  const prevToken = process.env.CAMPUS_SYNC_TOKEN;
  process.env.CAMPUS_SYNC_TOKEN = 'test-heartbeat-token';
  const { server, baseUrl } = await startServer();
  try {
    const res = await fetch(`${baseUrl}/api/campus/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-campus-sync-token': 'test-heartbeat-token',
      },
      body: JSON.stringify({ lanServerUrl: 'javascript:alert(1)', campusBoxId: 'box-1' }),
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
    if (prevToken === undefined) delete process.env.CAMPUS_SYNC_TOKEN;
    else process.env.CAMPUS_SYNC_TOKEN = prevToken;
  }
});
