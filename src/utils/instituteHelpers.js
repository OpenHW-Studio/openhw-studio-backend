import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export const INSTITUTE_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const INSTITUTE_OTP_MAX_ATTEMPTS = 5;
export const INSTITUTE_PORTAL_MESSAGE = 'Please sign in at /institute/login';
export const CAMPUS_SYNC_TOKEN_TTL_DAYS = 90;
export const CAMPUS_SYNC_TOKEN_TTL_MS = CAMPUS_SYNC_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 254 && BASIC_EMAIL_RE.test(email.trim());
}

/**
 * Evaluate a single Institute OTP attempt with brute-force lockout.
 */
export function evaluateOtpAttempt({ otp, expectedHash, expiresAt, attempts = 0, nowMs = Date.now() }) {
  if (!expiresAt || new Date(expiresAt).getTime() < nowMs) {
    return { ok: false, status: 401, clearOtp: true, message: 'OTP expired. Please sign in again.' };
  }
  if (attempts >= INSTITUTE_OTP_MAX_ATTEMPTS) {
    return { ok: false, status: 429, clearOtp: true, message: 'Too many failed OTP attempts. Please sign in again.' };
  }
  if (!verifyOtpHash(otp, expectedHash)) {
    const nextAttempts = attempts + 1;
    const locked = nextAttempts >= INSTITUTE_OTP_MAX_ATTEMPTS;
    return {
      ok: false,
      status: locked ? 429 : 401,
      clearOtp: locked,
      attempts: locked ? 0 : nextAttempts,
      message: locked
        ? 'Too many failed OTP attempts. Please sign in again.'
        : 'Invalid verification code.',
    };
  }
  return { ok: true, status: 200, clearOtp: true, attempts: 0 };
}

export function generateInstituteOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp || '').trim()).digest('hex');
}

export function verifyOtpHash(otp, expectedHash) {
  const normalized = String(otp || '').trim();
  if (!/^\d{6}$/.test(normalized) || !expectedHash) return false;
  const actualBuf = Buffer.from(hashOtp(normalized), 'hex');
  const expectedBuf = Buffer.from(String(expectedHash), 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function maskEmail(email = '') {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '***';
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function generateCampusSyncToken() {
  return `ohw_sync_${crypto.randomBytes(24).toString('hex')}`;
}

export function buildSyncTokenRotationMetadata(nowMs = Date.now(), ttlMs = CAMPUS_SYNC_TOKEN_TTL_MS) {
  return {
    rotatedAt: new Date(nowMs),
    expiresAt: new Date(nowMs + ttlMs),
  };
}

export function isSyncTokenRotationDue(expiresAt, warnWindowMs = 7 * 24 * 60 * 60 * 1000, nowMs = Date.now()) {
  if (!expiresAt) return true;
  const ts = new Date(expiresAt).getTime();
  if (!Number.isFinite(ts)) return true;
  return ts - nowMs <= warnWindowMs;
}

export async function sendWithRetry(
  fn,
  {
    delaysMs = [250, 750],
    onRetry,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  let lastError;
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= delaysMs.length) break;
      const delayMs = delaysMs[attempt];
      if (typeof onRetry === 'function') {
        onRetry(err, attempt + 1, delayMs);
      }
      await sleep(delayMs);
    }
  }
  throw lastError;
}

export function isCampusOnline(lastSeenAt, thresholdMs = 5 * 60 * 1000, nowMs = Date.now()) {
  if (!lastSeenAt) return false;
  const ts = new Date(lastSeenAt).getTime();
  return Number.isFinite(ts) && nowMs - ts <= thresholdMs;
}

export function isInstituteScopedMatch(user, targetInstituteId) {
  if (!user || user.role !== 'institute_admin') return false;
  if (!user.instituteId || !targetInstituteId) return false;
  return String(user.instituteId) === String(targetInstituteId);
}

export function signPendingInstituteToken(payload, secret = process.env.JWT_SECRET) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return jwt.sign(
    {
      purpose: 'institute_otp',
      id: String(payload.id),
      instituteId: payload.instituteId ? String(payload.instituteId) : null,
    },
    secret,
    { expiresIn: '10m' },
  );
}

export function verifyPendingInstituteToken(token, secret = process.env.JWT_SECRET) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  const decoded = jwt.verify(token, secret);
  if (decoded?.purpose !== 'institute_otp' || !decoded?.id) {
    throw new Error('Invalid pending OTP token');
  }
  return decoded;
}

/**
 * Pure hierarchical relationship graph builder for Institutes, Managers,
 * Teachers, Classrooms, and Students. Never includes password/OTP hashes.
 *
 * Hierarchy edges:
 *   - institute -> manager (`manages`)
 *   - institute -> teacher (`employs`)
 *   - teacher -> classroom (`teaches`) [or institute -> classroom if unassigned]
 *   - classroom -> student (`enrolled`)
 *   - institute -> student (`member`) for students not enrolled in any classroom
 */
export function buildInstituteGraph({
  institutes = [],
  users = [],
  classrooms = [],
  includeManagers = true,
} = {}) {
  const nodes = [];
  const edges = [];
  const nodeIds = new Set();
  const edgeKeys = new Set();

  const addNode = (node) => {
    if (!node?.id || nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };

  const addEdge = (from, to, relation) => {
    if (!from || !to || !nodeIds.has(from) || !nodeIds.has(to)) return;
    const key = `${from}->${to}:${relation}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: key, from, to, relation });
  };

  const instIdSet = new Set();
  const counts = {
    institutes: 0,
    managers: 0,
    teachers: 0,
    classrooms: 0,
    students: 0,
  };

  for (const inst of institutes) {
    const rawId = String(inst._id || inst.id);
    const id = `institute:${rawId}`;
    instIdSet.add(rawId);
    counts.institutes += 1;
    addNode({
      id,
      rawId,
      type: 'institute',
      label: inst.name || inst.code || 'Institute',
      subtitle: inst.code || inst.domain || '',
      status: inst.status || 'active',
      instituteId: rawId,
      meta: {
        code: inst.code || '',
        domain: inst.domain || '',
        lanServerUrl: inst.lanServerUrl || '',
        campusBoxId: inst.campusBoxId || '',
        campusJoinCode: inst.campusJoinCode || '',
        campusLastSeenAt: inst.campusLastSeenAt || null,
        campusOnline: isCampusOnline(inst.campusLastSeenAt),
        seatLimit: inst.seatLimit || { teachers: 50, students: 500 },
      },
    });
  }

  const userById = new Map();
  const enrolledStudentIds = new Set();

  for (const u of users) {
    const rawId = String(u._id || u.id);
    userById.set(rawId, u);
    const instId = u.instituteId ? String(u.instituteId) : null;
    if (instId && !instIdSet.has(instId)) continue;

    if (u.role === 'institute_admin') {
      if (!includeManagers) continue;
      counts.managers += 1;
      const nodeId = `manager:${rawId}`;
      addNode({
        id: nodeId,
        rawId,
        type: 'manager',
        label: u.name || u.email || 'Manager',
        subtitle: u.email || '',
        status: u.isBlocked ? 'blocked' : u.status || 'active',
        instituteId: instId,
        meta: {
          email: u.email || '',
          isBlocked: Boolean(u.isBlocked),
          role: 'institute_admin',
        },
      });
      if (instId) addEdge(`institute:${instId}`, nodeId, 'manages');
    } else if (u.role === 'teacher') {
      counts.teachers += 1;
      const nodeId = `teacher:${rawId}`;
      addNode({
        id: nodeId,
        rawId,
        type: 'teacher',
        label: u.name || u.email || 'Teacher',
        subtitle: u.email || '',
        status: u.isBlocked ? 'blocked' : u.status || 'active',
        instituteId: instId,
        meta: {
          email: u.email || '',
          isBlocked: Boolean(u.isBlocked),
          role: 'teacher',
        },
      });
      if (instId) addEdge(`institute:${instId}`, nodeId, 'employs');
    } else if (u.role === 'student') {
      counts.students += 1;
      const nodeId = `student:${rawId}`;
      addNode({
        id: nodeId,
        rawId,
        type: 'student',
        label: u.name || u.email || 'Student',
        subtitle: u.email || '',
        status: u.isBlocked ? 'blocked' : u.status || 'active',
        instituteId: instId,
        meta: {
          email: u.email || '',
          isBlocked: Boolean(u.isBlocked),
          role: 'student',
        },
      });
    }
  }

  for (const cls of classrooms) {
    const rawId = String(cls._id || cls.id);
    const instId = cls.instituteId ? String(cls.instituteId) : null;
    if (instId && !instIdSet.has(instId)) continue;

    counts.classrooms += 1;
    const teacherRawId = cls.teacher
      ? String(typeof cls.teacher === 'object' ? cls.teacher._id || cls.teacher.id : cls.teacher)
      : null;
    const studentList = Array.isArray(cls.students)
      ? cls.students.map((s) => String(typeof s === 'object' ? s._id || s.id : s))
      : [];

    const clsNodeId = `classroom:${rawId}`;
    addNode({
      id: clsNodeId,
      rawId,
      type: 'classroom',
      label: cls.name || 'Classroom',
      subtitle: cls.joinCode ? `Code ${cls.joinCode}` : '',
      status: cls.archived ? 'archived' : 'active',
      instituteId: instId,
      meta: {
        joinCode: cls.joinCode || '',
        teacherId: teacherRawId,
        archived: Boolean(cls.archived),
        studentCount: studentList.length,
        lanServerUrl: cls.lanServerUrl || '',
        campusJoinCode: cls.campusJoinCode || '',
      },
    });

    if (teacherRawId && nodeIds.has(`teacher:${teacherRawId}`)) {
      addEdge(`teacher:${teacherRawId}`, clsNodeId, 'teaches');
    } else if (instId) {
      addEdge(`institute:${instId}`, clsNodeId, 'owns');
    }

    for (const sId of studentList) {
      const sNodeId = `student:${sId}`;
      if (nodeIds.has(sNodeId)) {
        enrolledStudentIds.add(sId);
        addEdge(clsNodeId, sNodeId, 'enrolled');
      }
    }
  }

  // Attach unassigned students directly to their institute node
  for (const u of users) {
    if (u.role !== 'student') continue;
    const rawId = String(u._id || u.id);
    if (enrolledStudentIds.has(rawId)) continue;
    const instId = u.instituteId ? String(u.instituteId) : null;
    if (instId && nodeIds.has(`institute:${instId}`) && nodeIds.has(`student:${rawId}`)) {
      addEdge(`institute:${instId}`, `student:${rawId}`, 'member');
    }
  }

  return {
    nodes,
    edges,
    summary: {
      ...counts,
      totalNodes: nodes.length,
      totalEdges: edges.length,
    },
  };
}
