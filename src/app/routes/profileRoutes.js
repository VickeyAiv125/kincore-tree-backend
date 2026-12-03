import express from 'express';
import { getProfile, updateProfile, getGeneration, getMyRole } from '../controllers/profileController.js';
import {
    createProfileTimelineEntry,
    updateProfileTimelineEntry,
    deleteProfileTimelineEntry,
} from '../controllers/profileTimelineController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { upload } from '../../shared/controllers/mediaController.js';

const router = express.Router();

router.get('/', authMiddleware, getProfile);
router.put('/', authMiddleware, upload.single('avatar'), updateProfile);
router.get('/generation', authMiddleware, getGeneration);
router.get('/my-role', authMiddleware, getMyRole);
router.post('/timeline', authMiddleware, upload.array('attachments', 10), createProfileTimelineEntry);
router.patch('/timeline/:entryId', authMiddleware, upload.array('attachments', 10), updateProfileTimelineEntry);
router.delete('/timeline/:entryId', authMiddleware, deleteProfileTimelineEntry);

export default router;
