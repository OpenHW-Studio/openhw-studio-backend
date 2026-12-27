import { Router } from 'express';
import {
  getCampusInfo,
  postCampusHeartbeat,
  resolveCampusCode,
} from '../controllers/campusController.js';

const router = Router();

router.get('/info', getCampusInfo);
router.get('/resolve/:code', resolveCampusCode);
router.post('/heartbeat', postCampusHeartbeat);

export default router;
