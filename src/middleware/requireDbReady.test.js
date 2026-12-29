import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequireDbReady, DB_UNAVAILABLE_MESSAGE } from './requireDbReady.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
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

test('requireDbReady calls next when readyState is 1', () => {
  const middleware = createRequireDbReady(() => 1);
  const res = createMockRes();
  let called = false;
  middleware({}, res, () => { called = true; });
  assert.equal(called, true);
  assert.equal(res.statusCode, 200);
});

test('requireDbReady returns 503 when readyState is not 1', () => {
  for (const state of [0, 2, 3, 99]) {
    const middleware = createRequireDbReady(() => state);
    const res = createMockRes();
    let called = false;
    middleware({}, res, () => { called = true; });
    assert.equal(called, false);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: DB_UNAVAILABLE_MESSAGE });
  }
});
