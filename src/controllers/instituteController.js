import argon2 from 'argon2';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { OAuth2Client } from 'google-auth-library';
import Institute from '../models/Institute.js';
import InstituteAuditLog from '../models/InstituteAuditLog.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import sendEmail from '../utils/sendEmail.js';
import logger from '../utils/logger.js';
import {
  validateCampusPatch,
  validateSettingsPatch,
  validateStudentImport,
  validateTeacherCreate,
} from '../utils/validators.js';
import {
  generateCampusJoinCode,
  normalizeCampusJoinCode,
  normalizeLanServerUrl,
} from '../utils/campusHelpers.js';
import {
  INSTITUTE_OTP_TTL_MS,
  buildInstituteGraph,
  buildSyncTokenRotationMetadata,
  evaluateOtpAttempt,
  generateCampusSyncToken,
  generateInstituteOtp,
  hashOtp,
  isCampusOnline,
  isSyncTokenRotationDue,
  isValidEmail,
  maskEmail,
  sendWithRetry,
  signPendingInstituteToken,
  verifyOtpHash,
  verifyPendingInstituteToken,
} from '../utils/instituteHelpers.js';

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

async function verifyPassword(storedHash, plainPassword) {
  if (!storedHash || !plainPassword) return false;
  if (String(storedHash).startsWith('$2')) {
    return bcrypt.compare(plainPassword, storedHash);
  }
  return argon2.verify(storedHash, plainPassword);
}

function issueInstituteJwt(user) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured');
  }
  return jwt.sign(
    {
      id: user._id,
      role: 'institute_admin',
      instituteId: user.instituteId ? String(user.instituteId) : null,
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' },
  );
}

async function sendInstituteOtpChallenge(user, res) {
  const otp = generateInstituteOtp();
  user.instituteOtpHash = hashOtp(otp);
  user.instituteOtpExpiresAt = new Date(Date.now() + INSTITUTE_OTP_TTL_MS);
  user.instituteOtpAttempts = 0;
  await user.save();

  const emailMasked = maskEmail(user.email);
  try {
    await sendWithRetry(
      () =>
        sendEmail({
          email: user.email,
          subject: 'OpenHW Studio Institute Login Code',
          message: `Your one-time verification code for the OpenHW Studio Institute Portal is: ${otp}\n\nThis code expires in 10 minutes.`,
        }),
      {
        delaysMs: [250, 750],
        onRetry: (err, attempt, delayMs) => {
          logger.warn('Institute OTP email send failed; retrying', {
            attempt,
            delayMs,
            emailMasked,
            error: err.message,
          });
        },
      },
    );
  } catch (err) {
    logger.warn('Institute OTP email send fallback after retries', {
      emailMasked,
      error: err.message,
    });
  }

  const pendingToken = signPendingInstituteToken({
    id: user._id,
    instituteId: user.instituteId,
  });

  return res.status(200).json({
    otpRequired: true,
    pendingToken,
    emailMasked,
  });
}

function sendControllerError(res, fallbackMessage, error) {
  if (error?.code === 11000) {
    return res.status(409).json({ message: 'A record with that unique value already exists.' });
  }
  if (error?.name === 'CastError') {
    return res.status(400).json({ message: 'Invalid identifier format.' });
  }
  return res.status(500).json({ message: fallbackMessage, error: error.message });
}

async function recordInstituteAudit({ instituteId, req, action, targetType = '', targetId = '', summary = '' }) {
  try {
    if (!instituteId || mongoose.connection.readyState !== 1) return;
    await InstituteAuditLog.create({
      instituteId,
      actorId: req?.user?._id || null,
      actorRole: req?.user?.role || 'institute_admin',
      action,
      targetType,
      targetId: targetId ? String(targetId) : '',
      summary,
    });
  } catch (err) {
    logger.warn('Institute audit log write failed', { action, error: err.message });
  }
}

export const listInstituteAuditLogs = async (req, res) => {
  try {
    const rawLimit = Number(req.query?.limit || 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;
    const logs = await InstituteAuditLog.find({ instituteId: req.user.instituteId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return res.status(200).json({ logs, limit });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load audit logs.', error: error.message });
  }
};

function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u._id,
    _id: u._id,
    name: u.name,
    email: u.email,
    role: u.role,
    instituteId: u.instituteId || null,
    status: u.status || 'active',
    isBlocked: Boolean(u.isBlocked),
    image: u.image || null,
    createdAt: u.createdAt,
  };
}

// ─── Auth (/api/institute/auth/*) ───────────────────────────────────────────

export const instituteLogin = async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }

    const user = await User.findOne({ email });
    if (!user || user.role !== 'institute_admin') {
      return res.status(403).json({ message: 'Invalid institute admin credentials.' });
    }
    if (user.isBlocked || user.status === 'blocked' || user.status === 'suspended') {
      return res.status(403).json({ message: 'This institute admin account is disabled.' });
    }
    if (!user.password) {
      return res.status(401).json({ message: 'Use Google Sign-In for this account.' });
    }

    const ok = await verifyPassword(user.password, password);
    if (!ok) {
      return res.status(401).json({ message: 'Invalid institute admin credentials.' });
    }

    return sendInstituteOtpChallenge(user, res);
  } catch (error) {
    return res.status(500).json({ message: 'Institute login failed.', error: error.message });
  }
};

export const instituteGoogleLogin = async (req, res) => {
  try {
    const idToken = req.body?.idToken || req.body?.credential || req.body?.token;
    if (!idToken) {
      return res.status(400).json({ message: 'Google token is required.' });
    }

    let email = '';
    const ticket = await googleClient.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    email = String(payload?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ message: 'Google account has no verified email.' });
    }

    const user = await User.findOne({ email });
    if (!user || user.role !== 'institute_admin') {
      return res.status(403).json({ message: 'No institute admin account found for this Google email.' });
    }
    if (user.isBlocked || user.status === 'blocked' || user.status === 'suspended') {
      return res.status(403).json({ message: 'This institute admin account is disabled.' });
    }

    return sendInstituteOtpChallenge(user, res);
  } catch (error) {
    return res.status(401).json({ message: 'Google authentication failed.', error: error.message });
  }
};

export const instituteVerifyOtp = async (req, res) => {
  try {
    const pendingToken = String(req.body?.pendingToken || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!pendingToken || !otp) {
      return res.status(400).json({ message: 'pendingToken and 6-digit otp are required.' });
    }

    let decoded;
    try {
      decoded = verifyPendingInstituteToken(pendingToken);
    } catch {
      return res.status(401).json({ message: 'OTP session expired. Please sign in again.' });
    }

    const user = await User.findById(decoded.id);
    if (!user || user.role !== 'institute_admin') {
      return res.status(403).json({ message: 'Institute admin account not found.' });
    }
    const check = evaluateOtpAttempt({
      otp,
      expectedHash: user.instituteOtpHash,
      expiresAt: user.instituteOtpExpiresAt,
      attempts: user.instituteOtpAttempts || 0,
    });
    if (!check.ok) {
      if (check.clearOtp) {
        user.instituteOtpHash = null;
        user.instituteOtpExpiresAt = null;
        user.instituteOtpAttempts = 0;
      } else {
        user.instituteOtpAttempts = check.attempts;
      }
      await user.save();
      return res.status(check.status).json({ message: check.message });
    }

    user.instituteOtpHash = null;
    user.instituteOtpExpiresAt = null;
    user.instituteOtpAttempts = 0;
    await user.save();

    const token = issueInstituteJwt(user);
    return res.status(200).json({
      token,
      user: sanitizeUser(user),
    });
  } catch (error) {
    return res.status(500).json({ message: 'OTP verification failed.', error: error.message });
  }
};

// ─── Global Admin Bootstrap ─────────────────────────────────────────────────

export const createInstitute = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const code = String(req.body?.code || '').trim().toUpperCase();
    const domain = String(req.body?.domain || '').trim().toLowerCase();
    const adminEmail = String(req.body?.adminEmail || '').trim().toLowerCase();
    const adminName = String(req.body?.adminName || 'Institute Admin').trim();
    const adminPassword = String(req.body?.adminPassword || '');

    if (!name || !code) {
      return res.status(400).json({ message: 'Institute name and code are required.' });
    }

    const existing = await Institute.findOne({ code });
    if (existing) {
      return res.status(409).json({ message: 'An institute with this code already exists.' });
    }

    const rotation = buildSyncTokenRotationMetadata();
    const institute = await Institute.create({
      name,
      code,
      domain,
      campusJoinCode: generateCampusJoinCode(),
      campusSyncToken: generateCampusSyncToken(),
      campusSyncTokenRotatedAt: rotation.rotatedAt,
      campusSyncTokenExpiresAt: rotation.expiresAt,
    });

    let adminUser = null;
    if (adminEmail) {
      adminUser = await User.findOne({ email: adminEmail });
      if (adminUser) {
        adminUser.role = 'institute_admin';
        adminUser.instituteId = institute._id;
        if (adminPassword) adminUser.password = await argon2.hash(adminPassword);
        await adminUser.save();
      } else {
        adminUser = await User.create({
          name: adminName,
          email: adminEmail,
          password: adminPassword ? await argon2.hash(adminPassword) : undefined,
          role: 'institute_admin',
          instituteId: institute._id,
          status: 'active',
        });
      }
      institute.admins = [adminUser._id];
      await institute.save();
    }

    return res.status(201).json({
      institute,
      admin: sanitizeUser(adminUser),
    });
  } catch (error) {
    return sendControllerError(res, 'Failed to create institute.', error);
  }
};

// ─── Dashboard APIs (Strictly Scoped to req.user.instituteId) ───────────────

export const getInstituteOverview = async (req, res) => {
  try {
    const instituteId = req.user.instituteId;
    const institute = await Institute.findById(instituteId).lean();
    if (!institute) {
      return res.status(404).json({ message: 'Institute not found.' });
    }

    const [teacherCount, studentCount, classroomCount] = await Promise.all([
      User.countDocuments({ instituteId, role: 'teacher' }),
      User.countDocuments({ instituteId, role: 'student' }),
      Class.countDocuments({ instituteId, archived: { $ne: true } }),
    ]);

    return res.status(200).json({
      institute: {
        _id: institute._id,
        name: institute.name,
        code: institute.code,
        domain: institute.domain,
        status: institute.status,
        seatLimit: institute.seatLimit,
        policies: institute.policies,
        lanServerUrl: institute.lanServerUrl,
        campusBoxId: institute.campusBoxId,
        campusJoinCode: institute.campusJoinCode,
        campusLastSeenAt: institute.campusLastSeenAt,
        campusOnline: isCampusOnline(institute.campusLastSeenAt),
      },
      counts: {
        teachers: teacherCount,
        students: studentCount,
        classrooms: classroomCount,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load overview.', error: error.message });
  }
};

export const getInstituteCampus = async (req, res) => {
  try {
    const institute = await Institute.findById(req.user.instituteId).lean();
    if (!institute) return res.status(404).json({ message: 'Institute not found.' });

    return res.status(200).json({
      campus: {
        lanServerUrl: institute.lanServerUrl || '',
        campusBoxId: institute.campusBoxId || '',
        campusJoinCode: institute.campusJoinCode || '',
        campusSyncToken: institute.campusSyncToken || '',
        syncTokenRotatedAt: institute.campusSyncTokenRotatedAt || null,
        syncTokenExpiresAt: institute.campusSyncTokenExpiresAt || null,
        syncTokenRotationDue: isSyncTokenRotationDue(institute.campusSyncTokenExpiresAt),
        campusLastSeenAt: institute.campusLastSeenAt || null,
        online: isCampusOnline(institute.campusLastSeenAt),
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load campus settings.', error: error.message });
  }
};

export const updateInstituteCampus = async (req, res) => {
  try {
    const institute = await Institute.findById(req.user.instituteId);
    if (!institute) return res.status(404).json({ message: 'Institute not found.' });

    const check = validateCampusPatch(req.body);
    if (!check.ok) {
      return res.status(400).json({ message: check.error });
    }
    const { lanServerUrl, campusBoxId, rotateJoinCode, rotateSyncToken, campusJoinCode } = check.value;

    if (lanServerUrl !== undefined) {
      institute.lanServerUrl = lanServerUrl;
    }

    if (campusBoxId !== undefined) {
      institute.campusBoxId = campusBoxId;
    }

    if (rotateJoinCode) {
      institute.campusJoinCode = generateCampusJoinCode();
    } else if (campusJoinCode !== undefined) {
      institute.campusJoinCode = campusJoinCode;
    } else if (!institute.campusJoinCode) {
      institute.campusJoinCode = generateCampusJoinCode();
    }

    if (rotateSyncToken || !institute.campusSyncToken) {
      const rotation = buildSyncTokenRotationMetadata();
      institute.campusSyncToken = generateCampusSyncToken();
      institute.campusSyncTokenRotatedAt = rotation.rotatedAt;
      institute.campusSyncTokenExpiresAt = rotation.expiresAt;
    }

    await institute.save();
    await recordInstituteAudit({
      instituteId: institute._id,
      req,
      action: 'campus.updated',
      targetType: 'campus',
      targetId: institute._id,
      summary: `Updated campus settings${rotateSyncToken ? ' (rotated sync token)' : ''}${rotateJoinCode ? ' (rotated join code)' : ''}`,
    });
    return res.status(200).json({
      message: 'Campus configuration updated.',
      campus: {
        lanServerUrl: institute.lanServerUrl || '',
        campusBoxId: institute.campusBoxId || '',
        campusJoinCode: institute.campusJoinCode || '',
        campusSyncToken: institute.campusSyncToken || '',
        syncTokenRotatedAt: institute.campusSyncTokenRotatedAt || null,
        syncTokenExpiresAt: institute.campusSyncTokenExpiresAt || null,
        syncTokenRotationDue: isSyncTokenRotationDue(institute.campusSyncTokenExpiresAt),
        campusLastSeenAt: institute.campusLastSeenAt || null,
        online: isCampusOnline(institute.campusLastSeenAt),
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update campus settings.', error: error.message });
  }
};

export const listInstituteTeachers = async (req, res) => {
  try {
    const teachers = await User.find({ instituteId: req.user.instituteId, role: 'teacher' })
      .select('-password -instituteOtpHash -instituteOtpExpiresAt')
      .sort({ createdAt: -1 })
      .lean();
    return res.status(200).json({ teachers: teachers.map(sanitizeUser) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to list teachers.', error: error.message });
  }
};

export const createInstituteTeacher = async (req, res) => {
  try {
    const check = validateTeacherCreate(req.body);
    if (!check.ok) {
      return res.status(400).json({ message: check.error });
    }
    const { name, email, password } = check.value;

    const exists = await User.findOne({ email });
    if (exists) {
      return res.status(409).json({ message: 'A user with this email already exists.' });
    }

    const teacher = await User.create({
      name,
      email,
      password: password ? await argon2.hash(password) : undefined,
      role: 'teacher',
      instituteId: req.user.instituteId,
      status: 'active',
    });

    await recordInstituteAudit({
      instituteId: req.user.instituteId,
      req,
      action: 'teacher.created',
      targetType: 'teacher',
      targetId: teacher._id,
      summary: `Created teacher ${teacher.email}`,
    });

    return res.status(201).json({ teacher: sanitizeUser(teacher) });
  } catch (error) {
    return sendControllerError(res, 'Failed to add teacher.', error);
  }
};

export const updateInstituteTeacher = async (req, res) => {
  try {
    const targetId = req.params.id || req.body?.id;
    if (!mongoose.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({ message: 'Valid teacher id is required.' });
    }

    const teacher = await User.findOne({
      _id: targetId,
      instituteId: req.user.instituteId,
      role: 'teacher',
    });
    if (!teacher) return res.status(404).json({ message: 'Teacher not found in this institute.' });

    const { status, isBlocked, name } = req.body || {};
    if (name !== undefined && String(name).trim()) teacher.name = String(name).trim();
    if (status && ['active', 'suspended', 'blocked'].includes(status)) {
      teacher.status = status;
      teacher.isBlocked = status === 'blocked';
    }
    if (typeof isBlocked === 'boolean') teacher.isBlocked = isBlocked;

    await teacher.save();
    await recordInstituteAudit({
      instituteId: req.user.instituteId,
      req,
      action: 'teacher.updated',
      targetType: 'teacher',
      targetId: teacher._id,
      summary: `Updated teacher ${teacher.email}`,
    });
    return res.status(200).json({ teacher: sanitizeUser(teacher) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update teacher.', error: error.message });
  }
};

export const listInstituteStudents = async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim();
    const filter = { instituteId: req.user.instituteId, role: 'student' };
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: re }, { email: re }, { username: re }];
    }
    const students = await User.find(filter)
      .select('-password -instituteOtpHash -instituteOtpExpiresAt')
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return res.status(200).json({ students: students.map(sanitizeUser) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to list students.', error: error.message });
  }
};

export const importInstituteStudents = async (req, res) => {
  try {
    const check = validateStudentImport(req.body);
    if (!check.ok) {
      return res.status(400).json({ message: check.error });
    }
    const rows = check.value.students;

    const created = [];
    const skipped = [];

    for (const row of rows.slice(0, 200)) {
      const name = String(row?.name || '').trim();
      const email = String(row?.email || '').trim().toLowerCase();
      const password = String(row?.password || '');
      if (!name || !email) {
        skipped.push({ email: email || '(empty)', reason: 'missing name or email' });
        continue;
      }
      const existing = await User.findOne({ email }).lean();
      if (existing) {
        skipped.push({ email, reason: 'already exists' });
        continue;
      }
      const student = await User.create({
        name,
        email,
        password: password ? await argon2.hash(password) : undefined,
        role: 'student',
        instituteId: req.user.instituteId,
        status: 'active',
      });
      created.push(sanitizeUser(student));
    }

    await recordInstituteAudit({
      instituteId: req.user.instituteId,
      req,
      action: 'students.imported',
      targetType: 'student',
      targetId: '',
      summary: `Imported ${created.length} students (${skipped.length} skipped)`,
    });
    return res.status(201).json({
      createdCount: created.length,
      skippedCount: skipped.length,
      created,
      skipped,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to import students.', error: error.message });
  }
};

export const updateInstituteStudent = async (req, res) => {
  try {
    const targetId = req.params.id || req.body?.id;
    if (!mongoose.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({ message: 'Valid student id is required.' });
    }

    const student = await User.findOne({
      _id: targetId,
      instituteId: req.user.instituteId,
      role: 'student',
    });
    if (!student) return res.status(404).json({ message: 'Student not found in this institute.' });

    const { status, unlock, newPassword } = req.body || {};
    if (status && ['active', 'suspended', 'blocked'].includes(status)) {
      student.status = status;
      student.isBlocked = status === 'blocked';
    }
    if (unlock) {
      student.failed_attempts = 0;
      student.account_locked_until = null;
      student.status = 'active';
      student.isBlocked = false;
    }
    if (newPassword !== undefined) {
      if (String(newPassword).length < 8) {
        return res.status(400).json({ message: 'New password must be at least 8 characters.' });
      }
      student.password = await argon2.hash(String(newPassword));
    }

    await student.save();
    await recordInstituteAudit({
      instituteId: req.user.instituteId,
      req,
      action: 'student.updated',
      targetType: 'student',
      targetId: student._id,
      summary: `Updated student ${student.email}`,
    });
    return res.status(200).json({ student: sanitizeUser(student) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update student.', error: error.message });
  }
};

export const listInstituteClassrooms = async (req, res) => {
  try {
    const classrooms = await Class.find({ instituteId: req.user.instituteId })
      .populate('teacher', 'name email role')
      .select('name joinCode teacher students archived lanServerUrl campusJoinCode campusLastSeenAt createdAt')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      classrooms: classrooms.map((c) => ({
        ...c,
        studentCount: Array.isArray(c.students) ? c.students.length : 0,
      })),
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to list classrooms.', error: error.message });
  }
};

export const updateInstituteClassroom = async (req, res) => {
  try {
    const classId = req.params.id || req.body?.id;
    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return res.status(400).json({ message: 'Valid classroom id is required.' });
    }

    const classroom = await Class.findOne({ _id: classId, instituteId: req.user.instituteId });
    if (!classroom) return res.status(404).json({ message: 'Classroom not found in this institute.' });

    const { teacherId, archived } = req.body || {};
    if (teacherId !== undefined) {
      if (!mongoose.Types.ObjectId.isValid(teacherId)) {
        return res.status(400).json({ message: 'Invalid teacherId.' });
      }
      const teacher = await User.findOne({
        _id: teacherId,
        instituteId: req.user.instituteId,
        role: 'teacher',
      });
      if (!teacher) return res.status(404).json({ message: 'Target teacher not found in this institute.' });
      classroom.teacher = teacher._id;
    }
    if (typeof archived === 'boolean') {
      classroom.archived = archived;
    }

    await classroom.save();
    await recordInstituteAudit({
      instituteId: req.user.instituteId,
      req,
      action: 'classroom.updated',
      targetType: 'classroom',
      targetId: classroom._id,
      summary: `Updated classroom ${classroom.name}`,
    });
    return res.status(200).json({ classroom });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update classroom.', error: error.message });
  }
};

export const getInstituteSettings = async (req, res) => {
  try {
    const institute = await Institute.findById(req.user.instituteId)
      .select('name code domain seatLimit status policies')
      .lean();
    if (!institute) return res.status(404).json({ message: 'Institute not found.' });
    return res.status(200).json({ settings: institute });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load settings.', error: error.message });
  }
};

export const updateInstituteSettings = async (req, res) => {
  try {
    const institute = await Institute.findById(req.user.instituteId);
    if (!institute) return res.status(404).json({ message: 'Institute not found.' });

    const check = validateSettingsPatch(req.body);
    if (!check.ok) {
      return res.status(400).json({ message: check.error });
    }
    const { name, domain, policies } = check.value;
    if (name !== undefined) institute.name = name;
    if (domain !== undefined) institute.domain = domain;
    if (policies) {
      if (typeof policies.requireCampusLan === 'boolean') {
        institute.policies.requireCampusLan = policies.requireCampusLan;
      }
      if (typeof policies.allowPublicSharing === 'boolean') {
        institute.policies.allowPublicSharing = policies.allowPublicSharing;
      }
      if (typeof policies.requireEmailOtp === 'boolean') {
        institute.policies.requireEmailOtp = policies.requireEmailOtp;
      }
    }

    await institute.save();
    await recordInstituteAudit({
      instituteId: institute._id,
      req,
      action: 'settings.updated',
      targetType: 'settings',
      targetId: institute._id,
      summary: `Updated institute settings for ${institute.name}`,
    });
    return res.status(200).json({
      message: 'Settings updated.',
      settings: {
        _id: institute._id,
        name: institute.name,
        code: institute.code,
        domain: institute.domain,
        seatLimit: institute.seatLimit,
        status: institute.status,
        policies: institute.policies,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update settings.', error: error.message });
  }
};

// ─── Global Admin CRUD & Relationship Graph ──────────────────────────────────

export const listAdminInstitutes = async (req, res) => {
  try {
    const institutes = await Institute.find().sort({ createdAt: -1 }).lean();
    const instIds = institutes.map((i) => i._id);

    const [users, classrooms] = await Promise.all([
      User.find({ instituteId: { $in: instIds } })
        .select('role instituteId')
        .lean(),
      Class.find({ instituteId: { $in: instIds } })
        .select('instituteId archived')
        .lean(),
    ]);

    const countsByInst = new Map();
    for (const id of instIds) {
      countsByInst.set(String(id), { managers: 0, teachers: 0, students: 0, classrooms: 0 });
    }
    for (const u of users) {
      const c = countsByInst.get(String(u.instituteId));
      if (!c) continue;
      if (u.role === 'institute_admin') c.managers += 1;
      else if (u.role === 'teacher') c.teachers += 1;
      else if (u.role === 'student') c.students += 1;
    }
    for (const cls of classrooms) {
      const c = countsByInst.get(String(cls.instituteId));
      if (!c) continue;
      c.classrooms += 1;
    }

    return res.status(200).json({
      institutes: institutes.map((inst) => ({
        _id: inst._id,
        name: inst.name,
        code: inst.code,
        domain: inst.domain || '',
        status: inst.status || 'active',
        lanServerUrl: inst.lanServerUrl || '',
        campusBoxId: inst.campusBoxId || '',
        campusJoinCode: inst.campusJoinCode || '',
        campusLastSeenAt: inst.campusLastSeenAt || null,
        campusOnline: isCampusOnline(inst.campusLastSeenAt),
        seatLimit: inst.seatLimit || { teachers: 50, students: 500 },
        policies: inst.policies || {},
        counts: countsByInst.get(String(inst._id)) || {
          managers: 0,
          teachers: 0,
          students: 0,
          classrooms: 0,
        },
        createdAt: inst.createdAt,
      })),
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to list institutes.', error: error.message });
  }
};

async function upsertInstituteMember({ instituteId, role, body, classroomId = null }) {
  const name = String(body?.name || '').trim();
  const email = String(body?.email || '').trim().toLowerCase();
  const password = String(body?.password || '');
  if (!isValidEmail(email)) {
    return { status: 400, message: 'A valid email address is required.' };
  }
  if (password && password.length < 8) {
    return { status: 400, message: 'Password must be at least 8 characters.' };
  }

  let user = await User.findOne({ email });
  if (user) {
    if (user.role === 'admin') {
      return { status: 403, message: 'Cannot modify a global admin account.' };
    }
    user.role = role;
    user.instituteId = instituteId;
    if (name) user.name = name;
    if (password) user.password = await argon2.hash(password);
    user.status = 'active';
    user.isBlocked = false;
    await user.save();
  } else {
    if (!name) {
      return { status: 400, message: 'Name is required when creating a new user.' };
    }
    user = await User.create({
      name,
      email,
      password: password ? await argon2.hash(password) : undefined,
      role,
      instituteId,
      status: 'active',
    });
  }

  if (role === 'institute_admin') {
    await Institute.findByIdAndUpdate(instituteId, { $addToSet: { admins: user._id } });
  }

  if (role === 'student' && classroomId && mongoose.Types.ObjectId.isValid(classroomId)) {
    await Class.findOneAndUpdate(
      { _id: classroomId, instituteId },
      { $addToSet: { students: user._id } },
    );
  }

  return { status: 201, user: sanitizeUser(user) };
}

export const addAdminInstituteManager = async (req, res) => {
  try {
    const instituteId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(instituteId)) {
      return res.status(400).json({ message: 'Invalid institute id.' });
    }
    const inst = await Institute.findById(instituteId);
    if (!inst) return res.status(404).json({ message: 'Institute not found.' });

    const result = await upsertInstituteMember({
      instituteId: inst._id,
      role: 'institute_admin',
      body: req.body || {},
    });
    if (result.status !== 201) return res.status(result.status).json({ message: result.message });
    return res.status(201).json({ manager: result.user });
  } catch (error) {
    return sendControllerError(res, 'Failed to add manager.', error);
  }
};

export const addAdminInstituteTeacher = async (req, res) => {
  try {
    const instituteId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(instituteId)) {
      return res.status(400).json({ message: 'Invalid institute id.' });
    }
    const inst = await Institute.findById(instituteId);
    if (!inst) return res.status(404).json({ message: 'Institute not found.' });

    const result = await upsertInstituteMember({
      instituteId: inst._id,
      role: 'teacher',
      body: req.body || {},
    });
    if (result.status !== 201) return res.status(result.status).json({ message: result.message });
    return res.status(201).json({ teacher: result.user });
  } catch (error) {
    return sendControllerError(res, 'Failed to add teacher.', error);
  }
};

export const addAdminInstituteStudent = async (req, res) => {
  try {
    const instituteId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(instituteId)) {
      return res.status(400).json({ message: 'Invalid institute id.' });
    }
    const inst = await Institute.findById(instituteId);
    if (!inst) return res.status(404).json({ message: 'Institute not found.' });

    const result = await upsertInstituteMember({
      instituteId: inst._id,
      role: 'student',
      body: req.body || {},
      classroomId: req.body?.classroomId || null,
    });
    if (result.status !== 201) return res.status(result.status).json({ message: result.message });
    return res.status(201).json({ student: result.user });
  } catch (error) {
    return sendControllerError(res, 'Failed to add student.', error);
  }
};

export const patchAdminInstituteNode = async (req, res) => {
  try {
    const { nodeType, nodeId } = req.params;
    const body = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(nodeId)) {
      return res.status(400).json({ message: 'Invalid nodeId.' });
    }

    if (nodeType === 'institute') {
      const institute = await Institute.findById(nodeId);
      if (!institute) return res.status(404).json({ message: 'Institute not found.' });

      if (body.status && ['active', 'suspended'].includes(body.status)) {
        institute.status = body.status;
      }
      if (body.lanServerUrl !== undefined) {
        const normalized = normalizeLanServerUrl(body.lanServerUrl);
        if (normalized === null) {
          return res.status(400).json({ message: 'lanServerUrl must be a valid http:// or https:// URL.' });
        }
        institute.lanServerUrl = normalized;
      }
      if (body.rotateJoinCode) {
        institute.campusJoinCode = generateCampusJoinCode();
      } else if (body.campusJoinCode !== undefined) {
        const code = normalizeCampusJoinCode(body.campusJoinCode);
        if (code === null) return res.status(400).json({ message: 'campusJoinCode must be 6 digits.' });
        institute.campusJoinCode = code;
      }
      await institute.save();
      return res.status(200).json({ ok: true, nodeType, node: institute });
    }

    if (nodeType === 'classroom') {
      const classroom = await Class.findById(nodeId);
      if (!classroom) return res.status(404).json({ message: 'Classroom not found.' });

      if (body.teacherId !== undefined && mongoose.Types.ObjectId.isValid(body.teacherId)) {
        classroom.teacher = body.teacherId;
      }
      if (typeof body.archived === 'boolean') {
        classroom.archived = body.archived;
      }
      if (body.instituteId !== undefined && mongoose.Types.ObjectId.isValid(body.instituteId)) {
        classroom.instituteId = body.instituteId;
      }
      if (body.lanServerUrl !== undefined) {
        const normalized = normalizeLanServerUrl(body.lanServerUrl);
        if (normalized === null) {
          return res.status(400).json({ message: 'lanServerUrl must be a valid http:// or https:// URL.' });
        }
        classroom.lanServerUrl = normalized;
      }
      if (body.enrollStudentId && mongoose.Types.ObjectId.isValid(body.enrollStudentId)) {
        if (!classroom.students.some((s) => String(s) === String(body.enrollStudentId))) {
          classroom.students.push(body.enrollStudentId);
        }
      }
      await classroom.save();
      return res.status(200).json({ ok: true, nodeType, node: classroom });
    }

    if (['manager', 'teacher', 'student'].includes(nodeType)) {
      const user = await User.findById(nodeId);
      if (!user) return res.status(404).json({ message: 'User not found.' });

      if (body.status && ['active', 'suspended', 'blocked'].includes(body.status)) {
        user.status = body.status;
        user.isBlocked = body.status === 'blocked';
      }
      if (typeof body.isBlocked === 'boolean') {
        user.isBlocked = body.isBlocked;
        if (body.isBlocked) user.status = 'blocked';
      }
      if (body.unlock) {
        user.failed_attempts = 0;
        user.account_locked_until = null;
        user.status = 'active';
        user.isBlocked = false;
      }
      if (body.newPassword !== undefined) {
        if (String(body.newPassword).length < 8) {
          return res.status(400).json({ message: 'New password must be at least 8 characters.' });
        }
        user.password = await argon2.hash(String(body.newPassword));
      }
      if (body.instituteId !== undefined && mongoose.Types.ObjectId.isValid(body.instituteId)) {
        user.instituteId = body.instituteId;
      }
      await user.save();
      return res.status(200).json({ ok: true, nodeType, node: sanitizeUser(user) });
    }

    return res.status(400).json({ message: `Unsupported nodeType: ${nodeType}` });
  } catch (error) {
    return sendControllerError(res, 'Failed to update node.', error);
  }
};

export const getAdminInstituteGraph = async (req, res) => {
  try {
    const instituteId = String(req.query?.instituteId || '').trim();
    const instFilter =
      instituteId && mongoose.Types.ObjectId.isValid(instituteId)
        ? { _id: instituteId }
        : {};

    const institutes = await Institute.find(instFilter).lean();
    const instIds = institutes.map((i) => i._id);

    const [users, classrooms] = await Promise.all([
      User.find({
        instituteId: { $in: instIds },
        role: { $in: ['institute_admin', 'teacher', 'student'] },
      })
        .select('name email role instituteId status isBlocked')
        .lean(),
      Class.find({ instituteId: { $in: instIds } })
        .select('name joinCode teacher students instituteId archived lanServerUrl campusJoinCode')
        .lean(),
    ]);

    const graph = buildInstituteGraph({
      institutes,
      users,
      classrooms,
      includeManagers: true,
    });
    return res.status(200).json(graph);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to build org graph.', error: error.message });
  }
};

export const getInstituteGraph = async (req, res) => {
  try {
    const instituteId = req.user.instituteId;
    const institute = await Institute.findById(instituteId).lean();
    if (!institute) return res.status(404).json({ message: 'Institute not found.' });

    const [users, classrooms] = await Promise.all([
      User.find({
        instituteId,
        role: { $in: ['teacher', 'student'] },
      })
        .select('name email role instituteId status isBlocked')
        .lean(),
      Class.find({ instituteId })
        .select('name joinCode teacher students instituteId archived lanServerUrl campusJoinCode')
        .lean(),
    ]);

    const graph = buildInstituteGraph({
      institutes: [institute],
      users,
      classrooms,
      includeManagers: false,
    });
    return res.status(200).json(graph);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to build institute graph.', error: error.message });
  }
};
