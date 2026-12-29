import { Router } from 'express';
import {
  getCampusInfo,
  postCampusHeartbeat,
  resolveCampusCode,
} from '../controllers/campusController.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { requireDbReady } from '../middleware/requireDbReady.js';
import { normalizeCampusJoinCode } from '../utils/campusHelpers.js';

const router = Router();
const campusResolveLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: Math.max(1, Number(process.env.CAMPUS_RESOLVE_RATE_LIMIT_PER_MIN || 30)),
  keyPrefix: 'campus-resolve',
});

const validateCampusCodeParam = (req, res, next) => {
  if (!normalizeCampusJoinCode(req.params.code)) {
    return res.status(400).json({ message: 'Join code must be exactly 6 digits.' });
  }
  return next();
};

router.get('/info', getCampusInfo);
router.get('/resolve/:code', campusResolveLimiter, validateCampusCodeParam, requireDbReady, resolveCampusCode);
router.post('/heartbeat', postCampusHeartbeat);

export default router;
