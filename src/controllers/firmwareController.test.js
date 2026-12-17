import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import firmwareRoutes from '../routes/firmwareRoutes.js';

function startServer() {
  const app = express();
  app.use('/api/firmware', firmwareRoutes);
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('GET /api/firmware lists flipper-zero and esp32mosaico and streams binaries safely', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const listRes = await fetch(`${baseUrl}/api/firmware`);
    assert.equal(listRes.status, 200);
    const body = await listRes.json();
    assert.ok(Array.isArray(body.firmware));
    const ids = body.firmware.map((f) => f.id);
    assert.ok(ids.includes('flipper-zero'));
    assert.ok(ids.includes('esp32mosaico'));

    const flipperMeta = body.firmware.find((f) => f.id === 'flipper-zero');
    assert.equal(flipperMeta.boardType, 'openhw-flipper-zero');
    assert.equal(flipperMeta.format, 'bin');
    assert.equal(flipperMeta.url, '/api/firmware/flipper-zero');
    assert.ok(flipperMeta.sizeBytes > 700_000);

    const binRes = await fetch(`${baseUrl}/api/firmware/flipper-zero`);
    assert.equal(binRes.status, 200);
    assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
    const buf = new Uint8Array(await binRes.arrayBuffer());
    assert.equal(buf.length, flipperMeta.sizeBytes);

    const mosaicoRes = await fetch(`${baseUrl}/api/firmware/esp32mosaico`);
    assert.equal(mosaicoRes.status, 200);
    const mosaicoBuf = new Uint8Array(await mosaicoRes.arrayBuffer());
    assert.ok(mosaicoBuf.length > 1_000_000);

    // Path traversal & unknown id rejection
    const trav1 = await fetch(`${baseUrl}/api/firmware/..%2F..%2Fpackage.json`);
    assert.ok(trav1.status === 400 || trav1.status === 404);

    const trav2 = await fetch(`${baseUrl}/api/firmware/nonexistent-board`);
    assert.equal(trav2.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

