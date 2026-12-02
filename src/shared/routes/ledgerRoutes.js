import express from 'express';
import {
    getMyBalance,
    getHistory,
    transferCoins,
    getWalletTasks,
    claimWalletTask,
    submitWalletTask,
    getProviderActivity
} from '../controllers/ledgerController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';

const router = express.Router();

router.get('/balance', authMiddleware, getMyBalance);
router.get('/history', authMiddleware, getHistory);
router.get('/activity', authMiddleware, getProviderActivity);
router.get('/tasks', authMiddleware, getWalletTasks);
router.post('/tasks/:taskId/claim', authMiddleware, claimWalletTask);
router.post('/tasks/:taskId/submit', authMiddleware, submitWalletTask);
router.post('/transfer', authMiddleware, transferCoins);

export default router;
