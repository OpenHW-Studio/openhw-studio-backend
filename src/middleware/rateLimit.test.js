import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from './rateLimit.js';

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('createRateLimiter allows requests up to max and returns 429 with retryAfter', () => {
  let currentTime = 1_000_000;
  const limiter = createRateLimiter({
    windowMs: 10_000,
    max: 2,
    keyPrefix: 'login',
    now: () => currentTime,
  });

  const req = { ip: '127.0.0.1' };
  let nextCount = 0;

  // Request 1 allowed
  limiter(req, createMockRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 1);

  // Request 2 allowed 3s later
  currentTime += 3_000;
  limiter(req, createMockRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 2);

  // Request 3 blocked with 429 and retryAfter = 7s (10s window - 3s elapsed)
  const resBlocked = createMockRes();
  limiter(req, resBlocked, () => { nextCount += 1; });
  assert.equal(nextCount, 2);
  assert.equal(resBlocked.statusCode, 429);
  assert.equal(resBlocked.body.retryAfter, 7);
  assert.equal(resBlocked.headers['retry-after'], '7');
  assert.match(resBlocked.body.message, /too many requests/i);

  // After oldest timestamp slides out of window (+7.001s), next request is allowed
  currentTime += 7_001;
  limiter(req, createMockRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 3);
});

test('createRateLimiter isolates keys per client IP', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, keyPrefix: 'otp' });
  let nextCount = 0;

  limiter({ ip: '10.0.0.1' }, createMockRes(), () => { nextCount += 1; });
  limiter({ ip: '10.0.0.2' }, createMockRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 2);

  const resBlocked = createMockRes();
  limiter({ ip: '10.0.0.1' }, resBlocked, () => { nextCount += 1; });
  assert.equal(resBlocked.statusCode, 429);
  assert.equal(nextCount, 2);
});
