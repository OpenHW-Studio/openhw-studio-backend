import { Router } from 'express';
import {
  protectRoute,
  requireAdmin,
  requireInstituteAdmin,
} from '../middleware/authMiddleware.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { requireDbReady } from '../middleware/requireDbReady.js';
import {
  createInstitute,
  createInstituteTeacher,
  getInstituteCampus,
  getInstituteGraph,
  getInstituteOverview,
  getInstituteSettings,
  importInstituteStudents,
  instituteGoogleLogin,
  instituteLogin,
  instituteVerifyOtp,
  listInstituteAuditLogs,
  listInstituteClassrooms,
  listInstituteStudents,
  listInstituteTeachers,
  updateInstituteCampus,
  updateInstituteClassroom,
  updateInstituteSettings,
  updateInstituteStudent,
  updateInstituteTeacher,
} from '../controllers/instituteController.js';

const router = Router();
router.use(requireDbReady);

const instituteLoginLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: Math.max(1, Number(process.env.INSTITUTE_LOGIN_RATE_LIMIT_PER_MIN || 10)),
  keyPrefix: 'institute-login',
});
const instituteOtpLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: Math.max(1, Number(process.env.INSTITUTE_OTP_RATE_LIMIT_PER_MIN || 10)),
  keyPrefix: 'institute-otp',
});

// Strict isolated auth portal
router.post('/auth/login', instituteLoginLimiter, instituteLogin);
router.post('/auth/google', instituteGoogleLogin);
router.post('/auth/verify-otp', instituteOtpLimiter, instituteVerifyOtp);

// Global admin bootstrap
router.post('/bootstrap', protectRoute, requireAdmin, createInstitute);

// Institute dashboard (strictly scoped to req.user.instituteId)
const scoped = [protectRoute, requireInstituteAdmin];

router.get('/overview', ...scoped, getInstituteOverview);

router.get('/campus', ...scoped, getInstituteCampus);
router.patch('/campus', ...scoped, updateInstituteCampus);

router.get('/teachers', ...scoped, listInstituteTeachers);
router.post('/teachers', ...scoped, createInstituteTeacher);
router.patch('/teachers', ...scoped, updateInstituteTeacher);
router.patch('/teachers/:id', ...scoped, updateInstituteTeacher);

router.get('/students', ...scoped, listInstituteStudents);
router.post('/students', ...scoped, importInstituteStudents);
router.patch('/students', ...scoped, updateInstituteStudent);
router.patch('/students/:id', ...scoped, updateInstituteStudent);

router.get('/classrooms', ...scoped, listInstituteClassrooms);
router.patch('/classrooms', ...scoped, updateInstituteClassroom);
router.patch('/classrooms/:id', ...scoped, updateInstituteClassroom);

router.get('/settings', ...scoped, getInstituteSettings);
router.patch('/settings', ...scoped, updateInstituteSettings);
router.get('/audit-logs', ...scoped, listInstituteAuditLogs);
router.get('/graph', ...scoped, getInstituteGraph);

export default router;
