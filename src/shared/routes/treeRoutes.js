import express from 'express';
import {
    searchTreeMembers,
    getTreeData,
    getFamilyTreeDirectory,
    addParent,
    addChild,
    updateParentRelationship,
    deleteParentRelationship,
    addFamilyMember,
    updatePerson,
    previewDeletePerson,
    deletePerson,
    getTreeWebviewUrl,
    exchangeTreeWebviewAuthCode,
} from '../controllers/treeController.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { requireFamilyRole, requirePlatformRole, optionalPlatformAdmin } from '../../middleware/rbacMiddleware.js';

const router = express.Router();

// Tree endpoints only accept Bearer tokens in the Authorization header.
const requireBearerAuth = (req, res, next) => {
    const header = String(req.headers.authorization || '');
    const bearer = header.match(/^Bearer\s+(\S+)$/i);
    if (!bearer) {
        return res.status(401).json({ error: 'Authorization Bearer token required.' });
    }
    // The shared middleware also supports legacy query tokens on unrelated
    // endpoints. Normalize here so these tree routes always authenticate the
    // header value and can never fall through to req.query.token.
    req.headers.authorization = `Bearer ${bearer[1]}`;
    return authMiddleware(req, res, next);
};

// Get full tree data (Requires Auth, handles internal RBAC for Admin vs Member)
router.get('/data', requireBearerAuth, optionalPlatformAdmin, getTreeData);
router.get('/directory', requireBearerAuth, optionalPlatformAdmin, getFamilyTreeDirectory);

// After Google login the web app calls this with no family id and no bearer
// token. A 401 makes the app erase the new session and show Sign Up again.
const ignoreEmptyWebviewLookup = (req, res, next) => {
    const familyId = String(req.query.family_space_id || '').trim();
    const header = String(req.headers.authorization || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const missingFamily = !familyId || familyId === 'null' || familyId === 'undefined';
    const missingToken = !token || token === 'null' || token === 'undefined';
    if (missingFamily || missingToken) {
        return res.json({ url: null });
    }
    return next();
};

// Exchange a random, short-lived, single-use code for the tree WebView session.
router.post('/webview-auth/exchange', exchangeTreeWebviewAuthCode);

// Mobile app WebView entry URL contains a one-time code, never an access token.
router.get('/webview-url', ignoreEmptyWebviewLookup, requireBearerAuth, getTreeWebviewUrl);

// All tree operations require at least Member role (Guests blocked).
// Non-admin edits are intercepted and turned into requests by the controller based on governance mode.
router.post('/add-parent', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'co-admin', 'branch-admin', 'editor', 'member']), addParent);
router.post('/add-child', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'co-admin', 'branch-admin', 'editor', 'member']), addChild);
router.patch('/relationship/:relationship_id', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'co-admin', 'branch-admin', 'editor', 'member']), updateParentRelationship);
router.delete('/relationship/:relationship_id', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'co-admin', 'branch-admin', 'editor', 'member']), deleteParentRelationship);
router.post('/add-member', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'branch-admin', 'editor', 'member']), addFamilyMember);
router.patch('/person/:person_id', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'branch-admin', 'editor', 'member']), updatePerson);
router.get('/person/:person_id/removal-preview', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'branch-admin', 'editor', 'member']), previewDeletePerson);
router.delete('/person/:person_id', requireBearerAuth, requireFamilyRole('family_space_id', ['owner', 'admin', 'branch-admin', 'editor', 'member']), deletePerson);

// Search is available to all members
router.get('/search', requireBearerAuth, searchTreeMembers);

export default router;
