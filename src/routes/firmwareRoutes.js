import { Router } from 'express';
import { listFirmware, getFirmwareBinary } from '../controllers/firmwareController.js';

const router = Router();

router.get('/', listFirmware);
router.get('/:id', getFirmwareBinary);

export default router;

