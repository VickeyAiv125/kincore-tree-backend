import express from 'express';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { joinGiftExchangeByCode } from '../controllers/giftController.js';

const router = express.Router();
router.post('/invites/:code/join', authMiddleware, joinGiftExchangeByCode);

export default router;
