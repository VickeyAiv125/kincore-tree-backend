import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

import authRoutes from './src/shared/routes/authRoutes.js';
import { virtualLoadBalancer, dynamicRateLimiter } from './src/middleware/loadBalancerMiddleware.js';
import userRoutes from './src/shared/routes/userRoutes.js';
import treeRoutes from './src/shared/routes/treeRoutes.js';
import familyRoutes from './src/admin/routes/familyRoutes.js';
import claimRoutes from './src/shared/routes/claimRoutes.js';
import eventRoutes from './src/app/routes/eventRoutes.js';
import historyRoutes from './src/app/routes/historyRoutes.js';
import albumRoutes from './src/app/routes/albumRoutes.js';
import ledgerRoutes from './src/shared/routes/ledgerRoutes.js';
import walletRoutes from './src/shared/routes/walletRoutes.js';
import orderRoutes from './src/app/routes/orderRoutes.js';
import postRoutes from './src/app/routes/postRoutes.js';
import storyRoutes from './src/app/routes/storyRoutes.js';
import requestRoutes from './src/app/routes/requestRoutes.js';
import memoryRoutes from './src/app/routes/memoryRoutes.js';
import mediaRoutes from './src/shared/routes/mediaRoutes.js';
import notificationRoutes from './src/shared/routes/notificationRoutes.js';
import publicRoutes from './src/shared/routes/publicRoutes.js';
import adminRoutes from './src/admin/routes/adminRoutes.js';
import { startTelemetryCron } from './src/admin/controllers/devopsController.js';
import { initWorkerHeartbeat } from './src/services/workerHeartbeatService.js';
import bioRoutes from './src/app/routes/bioRoutes.js';
import marketplaceRoutes from './src/app/routes/marketplaceRoutes.js';
import settingsRoutes from './src/shared/routes/settingsRoutes.js';
import chatRoutes from './src/app/routes/chatRoutes.js';
import giftRoutes from './src/app/routes/giftRoutes.js';
import giftInviteRoutes from './src/app/routes/giftInviteRoutes.js';
import branchRoutes from './src/shared/routes/branchRoutes.js';
import branchAdminRoutes from './src/admin/routes/branchAdminRoutes.js';
import familyAdminRoutes from './src/admin/routes/familyAdminRoutes.js';
import governanceRoutes from './src/shared/routes/governanceRoutes.js';
import reportRoutes from './src/shared/routes/reportRoutes.js';
import campaignRoutes from './src/shared/routes/campaignRoutes.js';
import mergeRoutes from './src/shared/routes/mergeRoutes.js';
import spaceRoutes from './src/app/routes/spaceRoutes.js';
import appPrivacyRoutes from './src/app/routes/appPrivacyRoutes.js';
import profileRoutes from './src/app/routes/profileRoutes.js';
import memberRoutes from './src/app/routes/memberRoutes.js';
import calculatorRoutes from './src/app/routes/calculatorRoutes.js';
import plenorAppRoutes from './src/app/routes/plenorAppRoutes.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = process.env.PORT || 5000;
// Keep local development bound to loopback when HOST is set in the local .env.
// Cloud deployments retain Express/Node's existing all-interface default.
const HOST = process.env.HOST || '0.0.0.0';
const runBackgroundJobs = process.env.RUN_BACKGROUND_JOBS !== 'false';
let giftDrawCronRunning = false;

// Required behind nginx so express-rate-limit can read X-Forwarded-For safely.
app.set('trust proxy', 1);

// Public API is called cross-origin from uat-app / admin. Helmet's default
// Cross-Origin-Resource-Policy: same-origin makes browsers fail XHR/fetch as a
// network error even when Access-Control-Allow-Origin is present.
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

const corsAllowedOrigins = new Set([
    'https://uat-app.kincore.com',
    'https://uat-admin.kincore.com',
    'https://uat.kincore.com',
    'http://localhost:5173',
    'http://localhost:5000',
    'http://localhost:3000',
]);
String(process.env.CORS_ORIGINS || process.env.OAUTH_REDIRECT_ORIGINS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((origin) => corsAllowedOrigins.add(origin.replace(/\/$/, '')));
[process.env.FRONTEND_URL, process.env.APP_URL, process.env.MOBILE_WEB_URL]
    .filter(Boolean)
    .forEach((value) => {
        try {
            corsAllowedOrigins.add(new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).origin);
        } catch {
            /* ignore invalid env URL */
        }
    });

app.use(cors({
    origin(origin, callback) {
        // Non-browser clients (curl, mobile) send no Origin.
        if (!origin || corsAllowedOrigins.has(origin)) {
            return callback(null, true);
        }
        // Reflect unknown origins in UAT so SPA experiments still work; tighten in prod if needed.
        return callback(null, true);
    },
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Accept',
        'x-family-space-id',
        'x-kcc-wallet-token',
        'Idempotency-Key',
        'X-Requested-With',
        'x-request-id',
    ],
    optionsSuccessStatus: 204,
    maxAge: 86400,
}));
app.use(morgan('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use(virtualLoadBalancer);
app.use(dynamicRateLimiter);

// Auth Foundation
app.use('/api/auth', authRoutes);

// Main Modular Routes
app.use('/api/users', userRoutes);
app.use('/api/families', familyRoutes);
app.use('/api/clantree', treeRoutes);
app.use('/api/claims', claimRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/app/history', historyRoutes);
app.use('/api/albums', albumRoutes);
app.use('/api/ledger', ledgerRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/posts', postRoutes);
app.use('/api/stories', storyRoutes);
app.use('/api/app/requests', requestRoutes);
app.use('/api/memories', memoryRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/merge', mergeRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/families', bioRoutes); // Merge bio routes into family context
app.use('/api/marketplace', marketplaceRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/tree', treeRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/events/:id/gift-exchange', giftRoutes);
app.use('/api/gift-exchange', giftInviteRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/admin/branch', branchAdminRoutes);
app.use('/api/family-admin', familyAdminRoutes);
app.use('/api/governance', governanceRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/app/spaces', spaceRoutes);
app.use('/api/app/privacy', appPrivacyRoutes);
app.use('/api/app/profile', profileRoutes);
app.use('/api/app/members', memberRoutes);
app.use('/api/app/calculator', calculatorRoutes);
app.use('/api/v1', plenorAppRoutes);

app.get('/health', (req, res) => {
    res.json({ status: 'v3.1.foundation.active', timestamp: new Date().toISOString() });
});

// Global API Error Logger
import { logSystemEvent } from './src/utils/logger.js';
app.use((err, req, res, next) => {
    const status = err.status || 500;
    logSystemEvent('ERROR', 'API_GLOBAL', `API Error: ${req.method} ${req.originalUrl}`, {
        user_id: req.user?.id || null,
        request_id: req.headers['x-request-id'] || null,
        status_code: status,
        error_message: err.message || 'Internal Server Error',
        metadata: {
            stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
            body: req.body,
            query: req.query
        }
    });

    res.status(status).json({
        error: 'Internal Server Error',
        message: err.message
    });
});

app.listen(PORT, HOST, async () => {
    console.log(`Kincore Tree v3.0 API running at ${HOST}:${PORT}`);
    if (!runBackgroundJobs) {
        console.log('[Startup] Background jobs disabled by RUN_BACKGROUND_JOBS=false');
        return;
    }

    startTelemetryCron(); // Start tracking telemetry in the background
    await initWorkerHeartbeat(); // Start background worker heartbeat
    try {
        const { default: jobsEngine } = await import('./src/admin/services/jobsEngine.js');
        await jobsEngine.start();
    } catch (error) {
        console.error('[Startup] Scheduler initialization failed:', error.message);
    }


    // Gift exchange: check due draws once a minute so configured draw times
    // are honored closely without needing an external scheduler.
    const GIFT_DRAW_CHECK_INTERVAL_MS = 60 * 1000;
    const runGiftDrawCron = async () => {
        if (giftDrawCronRunning) return;
        giftDrawCronRunning = true;
        try {
            const { GiftExchangeService } = await import('./src/services/giftExchangeService.js');
            const result = await GiftExchangeService.runDueDraws();
            if (result.ran > 0) {
                console.log(`[GiftExchange] Cron drew ${result.ran} event(s)`);
            }
        } catch (err) {
            console.warn('[GiftExchange] Cron error:', err.message);
        } finally {
            giftDrawCronRunning = false;
        }
    };
    setTimeout(runGiftDrawCron, 15_000);
    setInterval(runGiftDrawCron, GIFT_DRAW_CHECK_INTERVAL_MS);
});

export default app;
