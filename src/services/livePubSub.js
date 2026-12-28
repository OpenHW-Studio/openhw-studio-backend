import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const LIVE_PUBSUB_NODE_ID = crypto.randomBytes(8).toString('hex');

export function buildLiveSessionChannel(sessionCode = '') {
  return `live-sim:${String(sessionCode || '').trim().toUpperCase()}`;
}

export function createInMemoryPubSub() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  return {
    mode: 'memory',
    async publish(channel, message) {
      emitter.emit(channel, message);
    },
    subscribe(channel, handler) {
      emitter.on(channel, handler);
      return () => {
        emitter.off(channel, handler);
      };
    },
    async close() {
      emitter.removeAllListeners();
    },
  };
}

let activeAdapter = createInMemoryPubSub();

export function getLivePubSub() {
  if (!activeAdapter) {
    activeAdapter = createInMemoryPubSub();
  }
  return activeAdapter;
}

/**
 * Inject a multi-node Pub/Sub adapter (e.g. Redis) implementing
 * `{ publish(channel, message), subscribe(channel, handler), close() }`.
 */
export function setLivePubSubAdapter(adapter) {
  if (
    !adapter ||
    typeof adapter.publish !== 'function' ||
    typeof adapter.subscribe !== 'function'
  ) {
    throw new TypeError('Pub/Sub adapter must implement publish() and subscribe().');
  }
  const previous = activeAdapter;
  activeAdapter = adapter;
  return previous;
}

export function resetLivePubSubAdapter() {
  activeAdapter = createInMemoryPubSub();
  return activeAdapter;
}

export async function publishLiveEvent(sessionCode, payload, originNodeId = LIVE_PUBSUB_NODE_ID) {
  const channel = buildLiveSessionChannel(sessionCode);
  return getLivePubSub().publish(channel, {
    originNodeId,
    sessionCode: String(sessionCode || '').trim().toUpperCase(),
    payload,
  });
}

export function subscribeLiveEvents(sessionCode, handler, localNodeId = LIVE_PUBSUB_NODE_ID) {
  const channel = buildLiveSessionChannel(sessionCode);
  return getLivePubSub().subscribe(channel, (envelope) => {
    if (!envelope || envelope.originNodeId === localNodeId) return;
    handler(envelope.payload, envelope);
  });
}
