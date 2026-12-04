import express from 'express';
import { getHistory, createHistoryChapter, getMigrationHistory, getMigrationRouteDetails } from '../controllers/historyController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { requireFamilyRole } from '../../middleware/rbacMiddleware.js';

import {
    listChapters, createChapter, readChapter, suggestChapterEdit, applyChapterChange, readChapterRevision
} from '../controllers/familyHistoryController.js';

const router = express.Router();

const chapters = '/families/:familyId/chapters';
router.get(chapters, authMiddleware, listChapters);
router.post(chapters, authMiddleware, createChapter);
router.get(chapters + '/:chapterId', authMiddleware, readChapter);
router.post(chapters + '/:chapterId/suggestions', authMiddleware, suggestChapterEdit);
router.post(chapters + '/:chapterId/actions', authMiddleware, applyChapterChange);
router.get(chapters + '/:chapterId/revisions/:version', authMiddleware, readChapterRevision);

const anyRole = ['owner', 'admin', 'branch admin', 'member', 'guest'];

router.get('/', authMiddleware, requireFamilyRole('family_space_id', anyRole), getHistory);
router.post('/', authMiddleware, requireFamilyRole('family_space_id', ['owner', 'admin', 'branch admin']), createHistoryChapter);
router.get('/migrations', authMiddleware, requireFamilyRole('family_space_id', anyRole), getMigrationHistory);
router.get('/migrations/:id', authMiddleware, getMigrationRouteDetails); // Note: :id route doesn't have family_space_id in params/query naturally, leaving as authMiddleware only for now.

export default router;
