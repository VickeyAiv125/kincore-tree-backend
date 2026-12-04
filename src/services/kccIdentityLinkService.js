import { supabase } from '../config/supabaseClient.js';

const kccIdFromProfile = (profile) => String(profile?.sub || '').trim();
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export const getKccIdentityLink = async (userId) => {
    const { data, error } = await supabase.from('kcc_identity_links')
        .select('kincore_user_id, kcc_user_id, wallet_id')
        .eq('kincore_user_id', userId).maybeSingle();
    if (error) throw error;
    return data;
};

export const linkKccIdentity = async (userId, profile) => {
    const kccUserId = kccIdFromProfile(profile);
    if (!isUuid(kccUserId)) throw new Error('KCC ID did not provide a valid immutable user ID.');
    const existing = await getKccIdentityLink(userId);
    if (existing) {
        if (existing.kcc_user_id !== kccUserId) {
            const error = new Error('This Kincore profile is linked to another KCC ID.');
            error.status = 409;
            throw error;
        }
        return existing;
    }
    const { data, error } = await supabase.from('kcc_identity_links').insert({
        kincore_user_id: userId,
        kcc_user_id: kccUserId,
        wallet_id: profile?.wallet_id == null ? null : String(profile.wallet_id)
    }).select('kincore_user_id, kcc_user_id, wallet_id').single();
    if (error?.code === '23505') {
        const conflict = new Error('This KCC ID is already linked to a Kincore profile.');
        conflict.status = 409;
        throw conflict;
    }
    if (error) throw error;
    return data;
};

export const requireLinkedKccProfile = async (userId, profile) => {
    const link = await getKccIdentityLink(userId);
    if (!link || !isUuid(kccIdFromProfile(profile)) || link.kcc_user_id !== kccIdFromProfile(profile)) {
        const error = new Error('KCC account is not linked to this Kincore profile.');
        error.status = 403;
        throw error;
    }
    return link;
};

/** KCC userinfo validates the bearer at the issuer; bind its subject to JWT claims. */
export const validateKccSession = (token, profile, expectedAudience) => {
    let claims;
    try {
        const payload = String(token || '').split('.')[1];
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
        claims = null;
    }
    const issuer = String(process.env.KCC_ID_ISSUER || process.env.KCC_ID_BASE_URL || '').replace(/\/$/, '');
    const audience = String(expectedAudience || process.env.KCC_WALLET_AUDIENCE || 'bigk_wallet');
    const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    const failures = [];
    if (!issuer || claims?.iss !== issuer) failures.push('issuer');
    if (!audiences.includes(audience)) failures.push('audience');
    if (!Number.isFinite(Number(claims?.exp)) || Number(claims.exp) <= Math.floor(Date.now() / 1000)) {
        failures.push('expiry');
    }
    if (!isUuid(String(claims?.sub || '')) || claims.sub !== kccIdFromProfile(profile)) {
        failures.push('subject');
    }
    if (failures.length > 0) {
        const error = new Error('KCC wallet session has an invalid issuer, audience, subject or expiry.');
        error.status = 401;
        // Record only failed claim categories. Never log or return token claims.
        error.validationFailures = failures;
        throw error;
    }
    return claims;
};

export const validateKccWalletSession = (token, profile) => {
    try {
        return validateKccSession(token, profile, process.env.KCC_WALLET_AUDIENCE || 'bigk_wallet');
    } catch (error) {
        // A rejected KCC wallet token must not be confused with an expired
        // Kincore session by clients that clear their main session on HTTP 401.
        if (error.status === 401) error.status = 403;
        throw error;
    }
};
