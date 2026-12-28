import mongoose from 'mongoose';
import Class from '../models/Class.js';
import Institute from '../models/Institute.js';
import { isCampusMode } from '../utils/campusAuth.js';
import {
  normalizeCampusJoinCode,
  normalizeLanServerUrl,
  verifyCampusSyncToken,
} from '../utils/campusHelpers.js';
import { protectRoute } from '../middleware/authMiddleware.js';
import logger from '../utils/logger.js';

/**
 * GET /api/campus/info
 * Local metadata endpoint exposed when running in CAMPUS_MODE=true.
 */
export const getCampusInfo = (req, res) => {
  if (!isCampusMode()) {
    return res.status(200).json({ campusMode: false });
  }
  return res.status(200).json({
    campusMode: true,
    lanServerUrl: process.env.CAMPUS_LAN_URL || null,
    campusJoinCode: process.env.CAMPUS_JOIN_CODE || null,
    campusBoxId: process.env.CAMPUS_SERVER_ID || process.env.CAMPUS_BOX_ID || null,
  });
};

/**
 * GET /api/campus/resolve/:code
 * Resolves a 6-digit school/class join code to its LAN server URL.
 */
export const resolveCampusCode = async (req, res) => {
  try {
    const code = normalizeCampusJoinCode(req.params.code);
    if (!code) {
      return res.status(400).json({ message: 'Join code must be exactly 6 digits.' });
    }

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ message: 'Database connecting, please retry.' });
    }

    const classroom = await Class.findOne({ campusJoinCode: code })
      .populate('instituteId', 'name lanServerUrl campusBoxId campusLastSeenAt')
      .select('name lanServerUrl campusBoxId campusJoinCode campusLastSeenAt instituteId')
      .lean();

    if (classroom) {
      const effectiveUrl = classroom.lanServerUrl || classroom.instituteId?.lanServerUrl || '';
      if (effectiveUrl) {
        return res.status(200).json({
          lanServerUrl: effectiveUrl,
          classroomName: classroom.name,
          instituteName: classroom.instituteId?.name || null,
          campusBoxId: classroom.campusBoxId || classroom.instituteId?.campusBoxId || null,
          campusJoinCode: classroom.campusJoinCode,
          campusLastSeenAt: classroom.campusLastSeenAt || classroom.instituteId?.campusLastSeenAt || null,
        });
      }
    }

    // Fallback: resolve institute-level 6-digit join code
    const institute = await Institute.findOne({ campusJoinCode: code })
      .select('name lanServerUrl campusBoxId campusJoinCode campusLastSeenAt')
      .lean();

    if (institute && institute.lanServerUrl) {
      return res.status(200).json({
        lanServerUrl: institute.lanServerUrl,
        classroomName: null,
        instituteName: institute.name,
        campusBoxId: institute.campusBoxId || null,
        campusJoinCode: institute.campusJoinCode,
        campusLastSeenAt: institute.campusLastSeenAt || null,
      });
    }

    return res.status(404).json({ message: 'No active school server found for that code.' });
  } catch (error) {
    logger.error('Failed to resolve campus join code', { error: error.message });
    return res.status(500).json({
      message: 'Failed to resolve campus join code.',
      error: error.message,
    });
  }
};

/**
 * POST /api/campus/heartbeat
 * Auth: either `CAMPUS_SYNC_TOKEN` (x-campus-sync-token / Bearer) OR teacher/admin JWT.
 * Body: { lanServerUrl, campusBoxId?, campusJoinCode?, classroomId? }
 */
export const postCampusHeartbeat = async (req, res) => {
  const usedSyncToken = verifyCampusSyncToken(req);

  const runUpdate = async () => {
    try {
      const body = req.body || {};
      const lanServerUrl = normalizeLanServerUrl(body.lanServerUrl);
      if (!lanServerUrl) {
        return res.status(400).json({
          message: 'A valid http:// or https:// lanServerUrl is required.',
        });
      }

      const campusBoxId = typeof body.campusBoxId === 'string' ? body.campusBoxId.trim() : '';
      const rawCode = body.campusJoinCode;
      const campusJoinCode = rawCode !== undefined ? normalizeCampusJoinCode(rawCode) : '';
      if (rawCode !== undefined && campusJoinCode === null) {
        return res.status(400).json({
          message: 'campusJoinCode must be exactly 6 digits.',
        });
      }

      const classroomId = typeof body.classroomId === 'string' ? body.classroomId.trim() : '';

      if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({ message: 'Database connecting, please retry.' });
      }

      let query = null;
      if (classroomId && mongoose.Types.ObjectId.isValid(classroomId)) {
        query = { _id: classroomId };
      } else if (campusJoinCode) {
        query = { campusJoinCode };
      } else if (campusBoxId) {
        query = { campusBoxId };
      }

      if (!query) {
        return res.status(400).json({
          message: 'Provide classroomId, campusBoxId, or campusJoinCode.',
        });
      }

      const classroom = await Class.findOne(query);
      if (!classroom) {
        // Fallback: allow Institute-level Campus Box heartbeat
        const instQuery = campusJoinCode
          ? { campusJoinCode }
          : campusBoxId
            ? { campusBoxId }
            : null;
        if (instQuery && usedSyncToken) {
          const institute = await Institute.findOne(instQuery);
          if (institute) {
            institute.lanServerUrl = lanServerUrl;
            institute.campusLastSeenAt = new Date();
            if (campusBoxId) institute.campusBoxId = campusBoxId;
            if (campusJoinCode) institute.campusJoinCode = campusJoinCode;
            await institute.save();
            return res.status(200).json({
              ok: true,
              instituteId: institute._id,
              lanServerUrl: institute.lanServerUrl,
              campusBoxId: institute.campusBoxId || null,
              campusJoinCode: institute.campusJoinCode || null,
              campusLastSeenAt: institute.campusLastSeenAt,
            });
          }
        }
        return res.status(404).json({ message: 'Matching classroom not found.' });
      }

      if (!usedSyncToken) {
        const isTeacherOwner =
          req.user && classroom.teacher?.toString() === req.user._id?.toString();
        const isAdmin = req.user?.role === 'admin';
        if (!isTeacherOwner && !isAdmin) {
          return res.status(403).json({
            message: 'Only the class teacher, an admin, or CAMPUS_SYNC_TOKEN can send heartbeats.',
          });
        }
      }

      classroom.lanServerUrl = lanServerUrl;
      classroom.campusLastSeenAt = new Date();
      if (campusBoxId) classroom.campusBoxId = campusBoxId;
      if (campusJoinCode) classroom.campusJoinCode = campusJoinCode;
      await classroom.save();

      return res.status(200).json({
        ok: true,
        classroomId: classroom._id,
        lanServerUrl: classroom.lanServerUrl,
        campusBoxId: classroom.campusBoxId || null,
        campusJoinCode: classroom.campusJoinCode || null,
        campusLastSeenAt: classroom.campusLastSeenAt,
      });
    } catch (error) {
      logger.error('Failed to process campus heartbeat', { error: error.message });
      return res.status(500).json({
        message: 'Failed to process campus heartbeat.',
        error: error.message,
      });
    }
  };

  if (usedSyncToken) {
    return runUpdate();
  }

  return protectRoute(req, res, runUpdate);
};
