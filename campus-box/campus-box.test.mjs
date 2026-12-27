import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { generateQrMatrix, renderQrTerminal, renderQrSvg } from './qr.mjs';
import {
  isPrivateIpv4,
  detectLanIps,
  pickPrimaryLanIp,
  escapeEnvMultiline,
  buildCampusEnv,
  writeEnvFileSafe,
  formatJoinUrls,
  buildProjectorHtml,
  runWizard,
} from './setup-wizard.mjs';
import {
  loadPendingRecords,
  batchRecords,
  syncToCloud,
} from './sync-to-cloud.mjs';

test('LAN IP detection prefers private non-virtual IPv4 interfaces', () => {
  assert.equal(isPrivateIpv4('192.168.1.50'), true);
  assert.equal(isPrivateIpv4('10.0.0.12'), true);
  assert.equal(isPrivateIpv4('172.16.5.4'), true);
  assert.equal(isPrivateIpv4('8.8.8.8'), false);
  assert.equal(isPrivateIpv4('not-an-ip'), false);

  const mockIfaces = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    wlp2s0: [{ family: 'IPv4', internal: false, address: '192.168.1.50' }],
    eth0: [{ family: 'IPv4', internal: false, address: '198.51.100.10' }],
  };

  const detected = detectLanIps(mockIfaces);
  assert.equal(detected[0].address, '192.168.1.50');
  assert.equal(pickPrimaryLanIp(mockIfaces), '192.168.1.50');
  assert.equal(pickPrimaryLanIp({}), '127.0.0.1');
});

test('buildCampusEnv formats CAMPUS_MODE, escapes PEM newlines, and supports demo mode', () => {
  const pem = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----';
  assert.equal(
    escapeEnvMultiline(pem),
    '-----BEGIN PUBLIC KEY-----\\nMCowBQYDK2VwAyEAtest\\n-----END PUBLIC KEY-----'
  );

  const envStr = buildCampusEnv({
    lanIp: '192.168.1.50',
    hostname: 'openhw.local',
    serverId: 'lab-101',
    pairingCode: 'PAIR-1234',
    publicKey: pem,
    sessionSecret: 'super-secret-hex',
  });

  assert.match(envStr, /^CAMPUS_MODE=true$/m);
  assert.match(envStr, /^CAMPUS_SERVER_ID=lab-101$/m);
  assert.match(envStr, /^CAMPUS_LAN_IP=192\.168\.1\.50$/m);
  assert.match(envStr, /^CAMPUS_PAIRING_CODE=PAIR-1234$/m);
  assert.match(envStr, /^SESSION_SECRET=super-secret-hex$/m);
  assert.match(envStr, /CAMPUS_CLOUD_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----\\n/);

  const demoEnv = buildCampusEnv({ lanIp: '10.0.0.5', demoMode: true });
  assert.match(demoEnv, /^CAMPUS_DEMO_MODE=true$/m);
  assert.match(demoEnv, /CAMPUS_CLOUD_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----/);
});

test('writeEnvFileSafe refuses overwrite without force and creates backup with force', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-env-'));
  try {
    const envPath = path.join(tmpDir, '.env');
    const first = writeEnvFileSafe(envPath, 'CAMPUS_MODE=true\n', { force: false });
    assert.equal(first.backupPath, null);

    assert.throws(
      () => writeEnvFileSafe(envPath, 'CAMPUS_MODE=false\n', { force: false }),
      /Refusing to overwrite/
    );

    const second = writeEnvFileSafe(envPath, 'CAMPUS_MODE=true\nCAMPUS_SERVER_ID=new\n', {
      force: true,
      backup: true,
    });
    assert.ok(second.backupPath && fs.existsSync(second.backupPath));
    assert.match(fs.readFileSync(envPath, 'utf8'), /CAMPUS_SERVER_ID=new/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('join URL formatting, QR matrix/terminal/SVG rendering, and projector HTML generation', () => {
  const urls = formatJoinUrls({ lanIp: '192.168.1.50', backendPort: 5000, hostname: 'openhw.local' });
  assert.equal(urls.backendOrigin, 'http://192.168.1.50:5000');
  assert.equal(urls.mdnsOrigin, 'https://openhw.local');
  assert.equal(
    urls.studentJoinUrl,
    'http://192.168.1.50:5000?campus=http%3A%2F%2F192.168.1.50%3A5000'
  );

  const matrix = generateQrMatrix(urls.studentJoinUrl);
  assert.ok(Array.isArray(matrix) && matrix.length >= 21);
  assert.equal(matrix.length, matrix[0].length);

  const term = renderQrTerminal(matrix);
  assert.ok(term.includes('█') || term.includes('▀') || term.includes('▄'));

  const svg = renderQrSvg(matrix);
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<rect /);

  const html = buildProjectorHtml({ ...urls, serverId: 'lab-1', demoMode: true, qrSvg: svg });
  assert.match(html, /Join OpenHW Studio/);
  assert.match(html, /https:\/\/openhw\.local/);
  assert.match(html, /192\.168\.1\.50:5000/);
  assert.match(html, /<svg /);
});

test('setup-wizard runWizard non-interactive demo writes .env and projector-join.html', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-wizard-'));
  try {
    const envOut = path.join(tmpDir, '.env');
    const htmlOut = path.join(tmpDir, 'projector-join.html');
    const res = await runWizard([
      '--non-interactive',
      '--demo',
      '--yes',
      '--lan-ip', '192.168.50.10',
      '--server-id', 'test-lab',
      '--env-out', envOut,
      '--html-out', htmlOut,
    ]);

    assert.equal(res.demo, true);
    assert.ok(fs.existsSync(envOut));
    assert.ok(fs.existsSync(htmlOut));
    assert.match(fs.readFileSync(envOut, 'utf8'), /CAMPUS_LAN_IP=192\.168\.50\.10/);
    assert.match(fs.readFileSync(htmlOut, 'utf8'), /192\.168\.50\.10:5000/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sync-to-cloud dry-run previews batches without network writes and live push tracks state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-sync-'));
  try {
    const inputPath = path.join(tmpDir, 'queue.json');
    const statePath = path.join(tmpDir, 'state.json');

    const records = [
      { id: 'sub-1', assignmentId: 'a1', studentId: 's1', score: 95 },
      { id: 'sub-2', assignmentId: 'a1', studentId: 's2', score: 88 },
      { id: 'sub-3', assignmentId: 'a1', studentId: 's3', score: 100 },
    ];
    fs.writeFileSync(inputPath, JSON.stringify(records), 'utf8');

    const loaded = loadPendingRecords(inputPath, statePath);
    assert.equal(loaded.total, 3);
    assert.equal(loaded.pending.length, 3);
    assert.equal(batchRecords(loaded.pending, 2).length, 2);

    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls += 1;
      return { ok: true, status: 200 };
    };

    // Dry-run must not call fetch or mutate statePath.
    const drySummary = await syncToCloud({
      input: inputPath,
      state: statePath,
      batchSize: 2,
      dryRun: true,
      fetchImpl: mockFetch,
    });
    assert.equal(drySummary.dryRun, true);
    assert.equal(drySummary.pendingCount, 3);
    assert.equal(drySummary.batchCount, 2);
    assert.equal(drySummary.syncedCount, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(statePath), false);

    // Live push should check /api/health + POST 2 batches = 3 fetch calls.
    const liveSummary = await syncToCloud({
      input: inputPath,
      state: statePath,
      cloudUrl: 'https://cloud.example.org',
      token: 'sync-tok',
      batchSize: 2,
      dryRun: false,
      fetchImpl: mockFetch,
    });
    assert.equal(liveSummary.dryRun, false);
    assert.equal(liveSummary.syncedCount, 3);
    assert.equal(liveSummary.failedBatches, 0);
    assert.equal(fetchCalls, 3);
    assert.ok(fs.existsSync(statePath));

    // Re-running should skip all 3 already-synced records.
    const rerun = await syncToCloud({
      input: inputPath,
      state: statePath,
      dryRun: false,
      fetchImpl: mockFetch,
    });
    assert.equal(rerun.skipped, 3);
    assert.equal(rerun.pendingCount, 0);
    assert.equal(fetchCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
