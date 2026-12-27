import argon2 from 'argon2';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { OAuth2Client } from 'google-auth-library';
import Institute from '../models/Institute.js';
import User from '../models/User.js';
import Class from '../models/Class.js';
import sendEmail from '../utils/sendEmail.js';
import {
  generateCampusJoinCode,
  normalizeCampusJoinCode,
  normalizeLanServerUrl,
} from '../utils/campusHelpers.js';
import {
  INSTITUTE_OTP_TTL_MS,
  generateCampusSyncToken,
  generateInstituteOtp,
  hashOtp,
  isCampusOnline,
  maskEmail,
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
  await user.save();

  const emailMasked = maskEmail(user.email);
  try {
    await sendEmail({
      email: user.email,
      subject: 'OpenHW Studio Institute Login Code',
      message: `Your one-time verification code for the OpenHW Studio Institute Portal is: ${otp}\n\nThis code expires in 10 minutes.`,
    });
  } catch (err) {
    console.warn('[InstituteAuth] Email send fallback:', err.message);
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
    if (!user.instituteOtpExpiresAt || new Date(user.instituteOtpExpiresAt).getTime() < Date.now()) {
      return res.status(401).json({ message: 'OTP expired. Please sign in again.' });
    }
    if (!verifyOtpHash(otp, user.instituteOtpHash)) {
      return res.status(401).json({ message: 'Invalid verification code.' });
    }

    user.instituteOtpHash = null;
    user.instituteOtpExpiresAt = null;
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

    const institute = await Institute.create({
      name,
      code,
      domain,
      campusJoinCode: generateCampusJoinCode(),
      campusSyncToken: generateCampusSyncToken(),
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
    return res.status(500).json({ message: 'Failed to create institute.', error: error.message });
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

    const { lanServerUrl, campusBoxId, rotateJoinCode, rotateSyncToken, campusJoinCode } = req.body || {};

    if (lanServerUrl !== undefined) {
      const normalized = normalizeLanServerUrl(lanServerUrl);
      if (normalized === null) {
        return res.status(400).json({ message: 'lanServerUrl must be a valid http:// or https:// URL.' });
      }
      institute.lanServerUrl = normalized;
    }

    if (campusBoxId !== undefined) {
      institute.campusBoxId = typeof campusBoxId === 'string' ? campusBoxId.trim() : '';
    }

    if (rotateJoinCode) {
      institute.campusJoinCode = generateCampusJoinCode();
    } else if (campusJoinCode !== undefined) {
      const code = normalizeCampusJoinCode(campusJoinCode);
      if (code === null) return res.status(400).json({ message: 'campusJoinCode must be 6 digits.' });
      institute.campusJoinCode = code;
    } else if (!institute.campusJoinCode) {
      institute.campusJoinCode = generateCampusJoinCode();
    }

    if (rotateSyncToken || !institute.campusSyncToken) {
      institute.campusSyncToken = generateCampusSyncToken();
    }

    await institute.save();
    return res.status(200).json({
      message: 'Campus configuration updated.',
      campus: {
        lanServerUrl: institute.lanServerUrl || '',
        campusBoxId: institute.campusBoxId || '',
        campusJoinCode: institute.campusJoinCode || '',
        campusSyncToken: institute.campusSyncToken || '',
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
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!name || !email) {
      return res.status(400).json({ message: 'Teacher name and email are required.' });
    }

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

    return res.status(201).json({ teacher: sanitizeUser(teacher) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to add teacher.', error: error.message });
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
    const rows = Array.isArray(req.body?.students) ? req.body.students : [];
    if (rows.length === 0) {
      return res.status(400).json({ message: 'students array is required.' });
    }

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
    if (newPassword && String(newPassword).length >= 6) {
      student.password = await argon2.hash(String(newPassword));
    }

    await student.save();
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

    const { name, domain, policies } = req.body || {};
    if (name !== undefined && String(name).trim()) institute.name = String(name).trim();
    if (domain !== undefined) institute.domain = String(domain).trim().toLowerCase();
    if (policies && typeof policies === 'object') {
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
