import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCampusPatch,
  validateSettingsPatch,
  validateSimulationControl,
  validateStudentImport,
  validateTeacherCreate,
} from './validators.js';

test('validateCampusPatch accepts valid payloads and rejects bad URL/code/types', () => {
  const good = validateCampusPatch({
    lanServerUrl: 'http://192.168.1.10:5001/',
    campusBoxId: ' box-1 ',
    campusJoinCode: '123456',
    rotateJoinCode: true,
    rotateSyncToken: false,
  });
  assert.equal(good.ok, true);
  assert.equal(good.value.lanServerUrl, 'http://192.168.1.10:5001');
  assert.equal(good.value.campusBoxId, 'box-1');
  assert.equal(good.value.campusJoinCode, '123456');

  assert.equal(validateCampusPatch({ lanServerUrl: 'javascript:alert(1)' }).ok, false);
  assert.equal(validateCampusPatch({ campusJoinCode: 'abc' }).ok, false);
  assert.equal(validateCampusPatch({ rotateSyncToken: 'yes' }).ok, false);
  assert.equal(validateCampusPatch(null).ok, false);
});

test('validateTeacherCreate enforces name, email, and optional password length', () => {
  const good = validateTeacherCreate({ name: 'Ada', email: 'ADA@school.edu', password: 'strongpassword' });
  assert.equal(good.ok, true);
  assert.equal(good.value.email, 'ada@school.edu');

  assert.equal(validateTeacherCreate({ name: '', email: 'ada@school.edu' }).ok, false);
  assert.equal(validateTeacherCreate({ name: 'Ada', email: 'not-an-email' }).ok, false);
  assert.equal(validateTeacherCreate({ name: 'Ada', email: 'ada@school.edu', password: 'short' }).ok, false);
});

test('validateStudentImport requires non-empty students array and caps at 200', () => {
  assert.equal(validateStudentImport({}).ok, false);
  assert.equal(validateStudentImport({ students: [] }).ok, false);

  const many = Array.from({ length: 250 }, (_, i) => ({ name: `S${i}`, email: `s${i}@school.edu` }));
  const good = validateStudentImport({ students: many });
  assert.equal(good.ok, true);
  assert.equal(good.value.students.length, 200);
});

test('validateSettingsPatch checks name, domain, and boolean policies', () => {
  const good = validateSettingsPatch({
    name: 'OpenHW High',
    domain: 'SCHOOL.EDU',
    policies: { requireCampusLan: true, allowPublicSharing: false },
  });
  assert.equal(good.ok, true);
  assert.equal(good.value.domain, 'school.edu');
  assert.deepEqual(good.value.policies, { requireCampusLan: true, allowPublicSharing: false });

  assert.equal(validateSettingsPatch({ name: '   ' }).ok, false);
  assert.equal(validateSettingsPatch({ policies: { requireEmailOtp: 'true' } }).ok, false);
});

test('validateSimulationControl allows only start/pause/stop/reset', () => {
  for (const action of ['start', 'PAUSE', 'stop', 'reset']) {
    const res = validateSimulationControl({ action, sessionCode: 'LAB1' });
    assert.equal(res.ok, true);
    assert.equal(res.value.action, action.toLowerCase());
  }
  assert.equal(validateSimulationControl({ action: 'explode' }).ok, false);
  assert.equal(validateSimulationControl({ action: 'start', sessionCode: '   ' }).ok, false);
});
