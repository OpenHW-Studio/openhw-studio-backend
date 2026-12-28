import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, formatLogEntry } from './logger.js';

test('formatLogEntry produces structured JSON-safe object with ts, level, msg, and meta', () => {
  const entry = formatLogEntry('info', 'Server started', { port: 5001, ts: 'override-ignored' });
  assert.equal(entry.level, 'info');
  assert.equal(entry.msg, 'Server started');
  assert.equal(entry.port, 5001);
  assert.notEqual(entry.ts, 'override-ignored');
  assert.ok(Number.isFinite(Date.parse(entry.ts)));
});

test('createLogger emits JSON lines to level-specific sinks', () => {
  const captured = { info: [], warn: [], error: [] };
  const log = createLogger({
    info: (line) => captured.info.push(JSON.parse(line)),
    warn: (line) => captured.warn.push(JSON.parse(line)),
    error: (line) => captured.error.push(JSON.parse(line)),
  });

  log.info('hello', { requestId: 'r1' });
  log.warn('retrying', { attempt: 1 });
  log.error('boom', { code: 'E_FAIL' });

  assert.equal(captured.info.length, 1);
  assert.equal(captured.info[0].level, 'info');
  assert.equal(captured.info[0].msg, 'hello');
  assert.equal(captured.info[0].requestId, 'r1');

  assert.equal(captured.warn.length, 1);
  assert.equal(captured.warn[0].level, 'warn');
  assert.equal(captured.warn[0].attempt, 1);

  assert.equal(captured.error.length, 1);
  assert.equal(captured.error[0].level, 'error');
  assert.equal(captured.error[0].code, 'E_FAIL');
});
