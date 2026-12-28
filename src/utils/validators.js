import {
  normalizeCampusJoinCode,
  normalizeLanServerUrl,
} from './campusHelpers.js';
import { isValidEmail } from './instituteHelpers.js';

const SIMULATION_ACTIONS = new Set(['start', 'pause', 'stop', 'reset']);
const POLICY_KEYS = ['requireCampusLan', 'allowPublicSharing', 'requireEmailOtp'];

const fail = (error) => ({ ok: false, error });
const ok = (value) => ({ ok: true, value });

export function validateCampusPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Request body must be a JSON object.');
  }

  const value = {};

  if (body.lanServerUrl !== undefined) {
    const normalized = normalizeLanServerUrl(body.lanServerUrl);
    if (normalized === null) {
      return fail('lanServerUrl must be a valid http:// or https:// URL.');
    }
    value.lanServerUrl = normalized;
  }

  if (body.campusBoxId !== undefined) {
    if (typeof body.campusBoxId !== 'string') {
      return fail('campusBoxId must be a string.');
    }
    const trimmed = body.campusBoxId.trim();
    if (trimmed.length > 128) {
      return fail('campusBoxId must be at most 128 characters.');
    }
    value.campusBoxId = trimmed;
  }

  if (body.campusJoinCode !== undefined) {
    const code = normalizeCampusJoinCode(body.campusJoinCode);
    if (code === null) {
      return fail('campusJoinCode must be 6 digits.');
    }
    value.campusJoinCode = code;
  }

  if (body.rotateJoinCode !== undefined) {
    if (typeof body.rotateJoinCode !== 'boolean') {
      return fail('rotateJoinCode must be a boolean.');
    }
    value.rotateJoinCode = body.rotateJoinCode;
  }

  if (body.rotateSyncToken !== undefined) {
    if (typeof body.rotateSyncToken !== 'boolean') {
      return fail('rotateSyncToken must be a boolean.');
    }
    value.rotateSyncToken = body.rotateSyncToken;
  }

  return ok(value);
}

export function validateTeacherCreate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Request body must be a JSON object.');
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body.password !== undefined ? String(body.password) : '';

  if (!name || !email) {
    return fail('Teacher name and email are required.');
  }
  if (name.length > 120) {
    return fail('Teacher name must be at most 120 characters.');
  }
  if (!isValidEmail(email)) {
    return fail('A valid teacher email address is required.');
  }
  if (password && password.length < 8) {
    return fail('Teacher password must be at least 8 characters.');
  }

  return ok({ name, email, password });
}

export function validateStudentImport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Request body must be a JSON object.');
  }

  if (!Array.isArray(body.students) || body.students.length === 0) {
    return fail('students array is required.');
  }

  return ok({ students: body.students.slice(0, 200) });
}

export function validateSettingsPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Request body must be a JSON object.');
  }

  const value = {};

  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return fail('name must be a non-empty string.');
    }
    const trimmed = body.name.trim();
    if (trimmed.length > 160) {
      return fail('name must be at most 160 characters.');
    }
    value.name = trimmed;
  }

  if (body.domain !== undefined) {
    if (typeof body.domain !== 'string') {
      return fail('domain must be a string.');
    }
    const trimmed = body.domain.trim().toLowerCase();
    if (trimmed.length > 254) {
      return fail('domain must be at most 254 characters.');
    }
    value.domain = trimmed;
  }

  if (body.policies !== undefined) {
    if (!body.policies || typeof body.policies !== 'object' || Array.isArray(body.policies)) {
      return fail('policies must be an object.');
    }
    const policies = {};
    for (const key of POLICY_KEYS) {
      if (body.policies[key] !== undefined) {
        if (typeof body.policies[key] !== 'boolean') {
          return fail(`policies.${key} must be a boolean.`);
        }
        policies[key] = body.policies[key];
      }
    }
    value.policies = policies;
  }

  return ok(value);
}

export function validateSimulationControl(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('Request body must be a JSON object.');
  }

  const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
  if (!SIMULATION_ACTIONS.has(action)) {
    return fail('action must be one of: start, pause, stop, reset.');
  }

  const value = { action };
  if (body.sessionCode !== undefined) {
    if (typeof body.sessionCode !== 'string' || !body.sessionCode.trim()) {
      return fail('sessionCode must be a non-empty string.');
    }
    value.sessionCode = body.sessionCode.trim();
  }

  return ok(value);
}
