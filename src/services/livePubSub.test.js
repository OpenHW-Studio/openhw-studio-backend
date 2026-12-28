import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiveSessionChannel,
  createInMemoryPubSub,
  getLivePubSub,
  publishLiveEvent,
  resetLivePubSubAdapter,
  setLivePubSubAdapter,
  subscribeLiveEvents,
} from './livePubSub.js';

test('default livePubSub adapter uses in-memory mode and delivers remote-node events', async () => {
  resetLivePubSubAdapter();
  assert.equal(getLivePubSub().mode, 'memory');
  assert.equal(buildLiveSessionChannel('ab12cd'), 'live-sim:AB12CD');

  const received = [];
  const unsubscribe = subscribeLiveEvents(
    'AB12CD',
    (payload) => received.push(payload),
    'node-local',
  );

  // Same-origin event skipped
  await publishLiveEvent('AB12CD', { type: 'simulation_control', action: 'start' }, 'node-local');
  assert.equal(received.length, 0);

  // Remote-origin event delivered
  await publishLiveEvent('AB12CD', { type: 'simulation_control', action: 'stop' }, 'node-remote');
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { type: 'simulation_control', action: 'stop' });

  unsubscribe();
  await publishLiveEvent('AB12CD', { type: 'simulation_control', action: 'reset' }, 'node-remote');
  assert.equal(received.length, 1);
});

test('setLivePubSubAdapter allows injecting a custom Redis-like adapter and validates interface', async () => {
  const custom = { ...createInMemoryPubSub(), mode: 'redis' };
  const prev = setLivePubSubAdapter(custom);
  assert.equal(getLivePubSub().mode, 'redis');
  assert.ok(prev);

  assert.throws(() => setLivePubSubAdapter({}), TypeError);
  resetLivePubSubAdapter();
  assert.equal(getLivePubSub().mode, 'memory');
});
