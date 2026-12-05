import express from 'express';
import {
    getListings,
    getListing,
    createListing,
    updateListing,
    deleteListing,
    getMyListings,
    markSold,
    getSellerDashboard,
    getSellerProfile,
} from '../controllers/marketplaceController.js';
import {
    sendMessage,
    getChatHistory,
    getConversations
} from '../controllers/marketplaceChatController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { optionalAuthMiddleware } from '../../middleware/optionalAuthMiddleware.js';
import multer from 'multer';

const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { files: 10 } }); // Max 10 images

const router = express.Router();

// Catalog reads are public; a verified user token is used only for owner context.
router.get('/', optionalAuthMiddleware, getListings);
router.get('/my-listings', authMiddleware, getMyListings);
router.get('/seller/dashboard', authMiddleware, getSellerDashboard);
router.get('/seller/:sellerId', optionalAuthMiddleware, getSellerProfile);

router.post('/chat/send', authMiddleware, sendMessage);
router.get('/chat/history', authMiddleware, getChatHistory);
router.get('/chat/conversations', authMiddleware, getConversations);

router.get('/:id', optionalAuthMiddleware, getListing);

// Seller actions
router.post('/', authMiddleware, upload.array('images', 10), createListing);
router.patch('/:id', authMiddleware, upload.array('images', 10), updateListing);
router.patch('/:id/mark-sold', authMiddleware, markSold);
router.delete('/:id', authMiddleware, deleteListing);

export default router;
