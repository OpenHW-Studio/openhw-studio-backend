import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySimulationControl,
  canActorControlSession,
  normalizeSimulationState,
  replaceUserSocketInRoom,
  shouldRemoveSocketOnClose,
} from './liveSimulationService.js';

test('replaceUserSocketInRoom replaces stale socket for same user without clobbering new one', () => {
  const room = new Set();
  const oldSock = { id: 'old', liveMeta: { userId: 'u-1', role: 'student' } };
  const otherSock = { id: 'other', liveMeta: { userId: 'u-2', role: 'student' } };
  const newSock = { id: 'new', liveMeta: { userId: 'u-1', role: 'student' } };

  replaceUserSocketInRoom(room, oldSock);
  replaceUserSocketInRoom(room, otherSock);
  assert.equal(room.size, 2);

  const replaced = replaceUserSocketInRoom(room, newSock);
  assert.deepEqual(replaced, [oldSock]);
  assert.equal(room.size, 2);
  assert.equal(room.has(oldSock), false);
  assert.equal(room.has(newSock), true);
  assert.equal(room.has(otherSock), true);

  // Stale old socket close must NOT remove the newer socket
  assert.equal(shouldRemoveSocketOnClose(room, oldSock), false);
  assert.equal(shouldRemoveSocketOnClose(room, newSock), true);
});

test('normalizeSimulationState handles start, pause, stop, and reset actions cleanly', () => {
  const started = normalizeSimulationState({ action: 'start' });
  assert.equal(started.isRunning, true);
  assert.equal(started.isPaused, false);
  assert.equal(started.simState, 'running');

  const paused = normalizeSimulationState({ action: 'pause' }, started);
  assert.equal(paused.isRunning, false);
  assert.equal(paused.isPaused, true);
  assert.equal(paused.simState, 'paused');

  const stopped = normalizeSimulationState({ action: 'stop' }, paused);
  assert.equal(stopped.isRunning, false);
  assert.equal(stopped.isPaused, false);
  assert.equal(stopped.simState, 'stopped');

  const reset = normalizeSimulationState({ action: 'reset' }, started);
  assert.equal(reset.isRunning, false);
  assert.equal(reset.isPaused, false);
  assert.equal(reset.simState, 'reset');
});

test('canActorControlSession allows teachers, admins, and granted student editors only', () => {
  const session = { editorStudentIds: new Set(['s-editor']) };

  assert.equal(canActorControlSession({ role: 'teacher', userId: 't-1' }, session), true);
  assert.equal(canActorControlSession({ role: 'admin', userId: 'a-1' }, session), true);
  assert.equal(canActorControlSession({ role: 'student', userId: 's-editor' }, session), true);
  assert.equal(canActorControlSession({ role: 'student', userId: 's-viewer' }, session), false);
  assert.equal(canActorControlSession({ role: 'viewer', userId: 'v-1' }, session), false);
});

test('applySimulationControl updates snapshot.simulationState for late joiners and rejects unauthorized actors', () => {
  const session = {
    editorStudentIds: new Set(['s-editor']),
    snapshot: { name: 'Demo', board: 'arduino_uno', components: [], connections: [] },
    simulationState: normalizeSimulationState({}),
  };

  // Viewer student denied
  const denied = applySimulationControl(
    session,
    { action: 'start', sourceClientId: 'c-1' },
    { role: 'student', userId: 's-viewer' },
  );
  assert.equal(denied.ok, false);
  assert.equal(session.simulationState.isRunning, false);

  // Teacher starts simulation
  const started = applySimulationControl(
    session,
    { action: 'start', sourceClientId: 't-tab-1' },
    { role: 'teacher', userId: 't-1' },
  );
  assert.equal(started.ok, true);
  assert.equal(started.event.type, 'simulation_control');
  assert.equal(started.event.action, 'start');
  assert.equal(started.event.isRunning, true);
  assert.equal(started.event.senderId, 't-1');
  assert.equal(started.event.sourceClientId, 't-tab-1');
  // Late joiner reads snapshot.simulationState
  assert.equal(session.snapshot.simulationState.isRunning, true);
  assert.equal(session.snapshot.simulationState.simState, 'running');

  // Granted editor student stops simulation
  const stopped = applySimulationControl(
    session,
    { action: 'stop', sourceClientId: 's-tab-1' },
    { role: 'student', userId: 's-editor' },
  );
  assert.equal(stopped.ok, true);
  assert.equal(stopped.event.isRunning, false);
  assert.equal(session.snapshot.simulationState.isRunning, false);
  assert.equal(session.snapshot.simulationState.simState, 'stopped');

  // Invalid action rejected
  const bad = applySimulationStateTest(session);
  assert.equal(bad.ok, false);
});

function applySimulationStateTest(session) {
  return applySimulationControl(
    session,
    { action: 'explode' },
    { role: 'teacher', userId: 't-1' },
  );
}
