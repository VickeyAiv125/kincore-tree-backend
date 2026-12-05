import express from 'express';
import { createCampaign, getCampaigns, reviewCampaign, getActiveCampaignSlot } from '../controllers/campaignController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { optionalAuthMiddleware } from '../../middleware/optionalAuthMiddleware.js';

const router = express.Router();

// Public, read-only campaign serving for configured placements.
router.get('/slots/:placement', optionalAuthMiddleware, getActiveCampaignSlot);

router.use(authMiddleware);

router.post('/', createCampaign);
router.get('/', getCampaigns);
router.patch('/:campaignId/review', reviewCampaign);

export default router;
