import { supabase } from '../config/supabaseClient.js';

/**
 * Attach a verified Supabase user when a valid bearer token is present.
 * Public read endpoints continue for guests and expired/foreign tokens.
 */
export const optionalAuthMiddleware = async (req, _res, next) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length)
        : req.query.token;

    req.user = null;
    if (!token || token === 'null' || token === 'undefined') return next();

    try {
        const { data: { user } = {} } = await supabase.auth.getUser(token);
        if (user) req.user = user;
    } catch {
        // Public reads should not fail just because a stale optional token exists.
    }

    return next();
};
