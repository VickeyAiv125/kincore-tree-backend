import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../config/supabaseClient.js';
import { sendEmail } from './emailService.js';

// Password sign-in changes the auth state of its client. Keep it separate from
// the service-role client used for role and family queries.
const createPasswordAuthClient = () => createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
);

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OTP_DIGITS = 6;

const normalizeRole = (roleStr) => {
    if (!roleStr) return null;
    const r = roleStr.toLowerCase().trim();
    if (r === 'branch admin' || r === 'branch-admin' || r === 'manager') return 'branch-admin';
    if (r === 'family admin' || r === 'family-admin' || r === 'admin') return 'family-admin';
    if (r === 'co-admin' || r === 'coadmin' || r === 'co admin') return 'co-admin';
    if (r === 'council admin' || r === 'council-admin' || r === 'council' || r === 'editor') return 'council';
    if (r === 'owner') return 'owner';
    if (r === 'business' || r === 'business-admin') return 'business';
    if (r === 'devops') return 'devops';
    if (r === 'auditor') return 'auditor';
    return r;
};

// Pre-defined Admin Roles
const DEFAULT_ADMINS = {
    'family@admin.com': 'superadmin',
    'owner@admin.com': 'owner',
    'council@admin.com': 'council',
    'branch@admin.com': 'branch-admin',
    'business@admin.com': 'business',
    'devops@admin.com': 'devops',
    'auditor@admin.com': 'auditor'
};

const PERSON_CREATING_ROLES = new Set(['owner', 'admin', 'family-admin', 'co-admin']);

const generateSignupOtp = () => {
    const max = 10 ** OTP_DIGITS;
    const min = 10 ** (OTP_DIGITS - 1);
    return String(crypto.randomInt(min, max));
};

const otpExpiryIso = () => new Date(Date.now() + OTP_TTL_MS).toISOString();

/** Cached probe: true once users.is_verified / otp columns exist on this DB. */
let usersOtpColumns = null;

async function usersHaveOtpColumns() {
    if (usersOtpColumns === true) return true;
    const { error } = await supabase.from('users').select('is_verified').limit(1);
    usersOtpColumns = !error;
    if (!usersOtpColumns) {
        console.warn('[AUTH_OTP] users OTP columns missing — using auth user_metadata fallback until migration is applied');
    }
    return usersOtpColumns;
}

async function findAuthUserByEmail(cleanEmail) {
    try {
        if (typeof supabase.auth.admin.getUserByEmail === 'function') {
            const { data: byEmail } = await supabase.auth.admin.getUserByEmail(cleanEmail);
            if (byEmail?.user) return byEmail.user;
        }
    } catch {
        // fall through
    }
    for (let page = 1; page <= 10; page += 1) {
        const { data: listed } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
        const match = (listed?.users || []).find(
            (u) => String(u.email || '').toLowerCase() === cleanEmail
        );
        if (match) return match;
        if (!(listed?.users || []).length || listed.users.length < 200) break;
    }
    return null;
}

async function writeSignupOtpState({
    userId,
    cleanEmail,
    firstName,
    lastName,
    language,
    date_of_birth,
    auto_verify,
    otp,
    otpExpiresAt
}) {
    const useCols = await usersHaveOtpColumns();
    const userRow = {
        id: userId,
        email: cleanEmail,
        first_name: firstName,
        last_name: lastName,
        language,
        date_of_birth: date_of_birth || null,
        status: 'active',
        updated_at: new Date().toISOString()
    };
    if (useCols) {
        userRow.is_verified = !!auto_verify;
        userRow.otp = auto_verify ? null : otp;
        userRow.otp_expires_at = auto_verify ? null : otpExpiresAt;
    }

    const { error: upsertError } = await supabase.from('users').upsert(userRow, { onConflict: 'id' });
    if (upsertError) throw upsertError;

    const { data: existingAuth } = await supabase.auth.admin.getUserById(userId);
    const prevMeta = existingAuth?.user?.user_metadata || {};

    const { error: metaErr } = await supabase.auth.admin.updateUserById(userId, {
        email_confirm: !!auto_verify,
        user_metadata: {
            ...prevMeta,
            first_name: firstName || prevMeta.first_name || '',
            last_name: lastName || prevMeta.last_name || '',
            date_of_birth: date_of_birth ?? prevMeta.date_of_birth ?? null,
            kincore_verified: !!auto_verify,
            kincore_otp: auto_verify ? null : otp,
            kincore_otp_expires_at: auto_verify ? null : otpExpiresAt
        }
    });
    if (metaErr) throw metaErr;
}

async function readSignupOtpState(cleanEmail) {
    const useCols = await usersHaveOtpColumns();
    const select = useCols
        ? 'id, email, first_name, last_name, otp, otp_expires_at, is_verified, status'
        : 'id, email, first_name, last_name, status';

    const { data: userRow, error: userErr } = await supabase
        .from('users')
        .select(select)
        .ilike('email', cleanEmail)
        .maybeSingle();
    if (userErr) throw userErr;
    if (!userRow) return null;

    const authUser = await findAuthUserByEmail(cleanEmail);
    const meta = authUser?.user_metadata || {};

    const isVerified = useCols
        ? userRow.is_verified === true
        : meta.kincore_verified === true;

    const otp = useCols ? userRow.otp : meta.kincore_otp;
    const otpExpiresAt = useCols ? userRow.otp_expires_at : meta.kincore_otp_expires_at;

    return {
        userRow,
        authUser,
        isVerified,
        otp: otp != null ? String(otp) : null,
        otpExpiresAt,
        useCols
    };
}

async function clearSignupOtpState({ userId, userRow, useCols }) {
    if (useCols) {
        const { error } = await supabase
            .from('users')
            .update({
                is_verified: true,
                otp: null,
                otp_expires_at: null,
                updated_at: new Date().toISOString()
            })
            .eq('id', userId);
        if (error) throw error;
    }

    await supabase.auth.admin.updateUserById(userId, {
        email_confirm: true,
        user_metadata: {
            ...(userRow ? {
                first_name: userRow.first_name,
                last_name: userRow.last_name
            } : {}),
            kincore_verified: true,
            kincore_otp: null,
            kincore_otp_expires_at: null
        }
    });
}

async function accountExistsForReset(cleanEmail) {
    const { data: user } = await supabase.from('users').select('id').ilike('email', cleanEmail).maybeSingle();
    if (user) return true;
    const { data: adminUser } = await supabase.from('admin_users').select('id').ilike('email', cleanEmail).maybeSingle();
    if (adminUser) return true;
    const { data: personUser } = await supabase.from('persons').select('id').ilike('email', cleanEmail).maybeSingle();
    return Boolean(personUser);
}

async function ensureLoginAccount(cleanEmail) {
    let authUser = await findAuthUserByEmail(cleanEmail);
    const { data: person } = await supabase
        .from('persons')
        .select('first_name, last_name, full_name')
        .ilike('email', cleanEmail)
        .limit(1)
        .maybeSingle();
    const { data: userRow } = await supabase
        .from('users')
        .select('first_name, last_name')
        .ilike('email', cleanEmail)
        .maybeSingle();

    const firstName = userRow?.first_name || person?.first_name || String(person?.full_name || '').split(' ')[0] || '';
    const lastName = userRow?.last_name || person?.last_name || String(person?.full_name || '').split(' ').slice(1).join(' ') || '';

    if (!authUser) {
        const password = crypto.randomBytes(24).toString('base64url');
        const { data: created, error: createError } = await supabase.auth.admin.createUser({
            email: cleanEmail,
            password,
            email_confirm: true,
            user_metadata: { first_name: firstName, last_name: lastName, kincore_verified: true }
        });
        if (createError) {
            authUser = await findAuthUserByEmail(cleanEmail);
            if (!authUser) throw createError;
        } else {
            authUser = created.user;
        }
    }

    await supabase.from('users').upsert({
        id: authUser.id,
        email: cleanEmail,
        first_name: firstName || null,
        last_name: lastName || null,
        status: 'active',
        updated_at: new Date().toISOString()
    }, { onConflict: 'id' });

    return { authUser, firstName };
}

async function sendPasswordResetLink(email) {
    if (!email) throw new Error('Email is required');
    const cleanEmail = String(email).trim().toLowerCase();
    if (!(await accountExistsForReset(cleanEmail))) {
        const error = new Error('No account found with this email address. Please check your spelling or sign up.');
        error.status = 404;
        throw error;
    }

    const { authUser, firstName } = await ensureLoginAccount(cleanEmail);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { error: metaErr } = await supabase.auth.admin.updateUserById(authUser.id, {
        user_metadata: {
            ...(authUser.user_metadata || {}),
            kincore_reset_token: token,
            kincore_reset_expires_at: expiresAt
        }
    });
    if (metaErr) throw metaErr;

    const webBase = (process.env.FRONTEND_URL || 'https://uat-admin.kincore.com').replace(/\/$/, '');
    const resetUrl = `${webBase}/reset-password?email=${encodeURIComponent(cleanEmail)}&token=${encodeURIComponent(token)}`;
    const { renderPasswordResetEmail } = await import('./emailTemplateService.js');
    const rendered = await renderPasswordResetEmail({ firstName, resetUrl });
    const result = await sendEmail({
        to: cleanEmail,
        subject: 'Reset your Kincore password',
        html: rendered.html,
        text: rendered.text
    });
    if (!result.ok) {
        throw new Error(result.error || 'Failed to send the password reset email');
    }
    return true;
}

const sendSignupOtpEmail = async ({ to, otp, firstName }) => {
    const { renderOtpEmail } = await import('./emailTemplateService.js');
    const subject = 'Your Kincore verification code';
    const { html, text } = await renderOtpEmail({ otp, firstName });
    const result = await sendEmail({ to, subject, html, text });
    if (!result.ok) {
        throw new Error(result.error || 'Failed to send OTP email');
    }
    if (result.mocked) {
        console.log(`[AUTH_OTP] Mock OTP for ${to}: ${otp}`);
    }
    return result;
};

/**
 * Resolve the authenticated user's Person node in the selected family.
 * For legacy owner/admin spaces that are completely empty, create the initial
 * root node so relationship APIs have a valid target_person_id.
 */
const resolvePrimaryPerson = async ({ userId, email, matchingIds, primarySpace, profile }) => {
    if (!primarySpace?.id) return null;

    const { data: claimedPerson, error: claimedError } = await supabase
        .from('persons')
        .select('id')
        .eq('family_space_id', primarySpace.id)
        .in('claimed_by', matchingIds)
        .limit(1)
        .maybeSingle();

    if (claimedError) throw claimedError;
    if (claimedPerson) return claimedPerson.id;

    const { data: emailPerson, error: emailError } = await supabase
        .from('persons')
        .select('id')
        .eq('family_space_id', primarySpace.id)
        .ilike('email', email)
        .limit(1)
        .maybeSingle();

    if (emailError) throw emailError;
    if (emailPerson) {
        await supabase
            .from('persons')
            .update({ claimed_by: userId })
            .eq('id', emailPerson.id)
            .is('claimed_by', null);
        return emailPerson.id;
    }

    if (!PERSON_CREATING_ROLES.has(normalizeRole(primarySpace.role))) return null;

    const { count, error: countError } = await supabase
        .from('persons')
        .select('id', { count: 'exact', head: true })
        .eq('family_space_id', primarySpace.id);

    if (countError) throw countError;
    // Do not create a disconnected admin node in an existing populated tree.
    if (count !== 0) return null;

    const metadata = profile?.user_metadata || {};
    const firstName = profile?.first_name || metadata.first_name || metadata.given_name || 'Family';
    const lastName = profile?.last_name || metadata.last_name || metadata.family_name || 'Admin';
    const { data: rootPerson, error: rootError } = await supabase
        .from('persons')
        .insert({
            family_space_id: primarySpace.id,
            first_name: firstName,
            last_name: lastName,
            full_name: `${firstName} ${lastName}`.trim(),
            email,
            claimed_by: userId,
            role: 'Root Ancestor',
            gender: 'other',
            status: 'active',
            privacy_mode: 'public'
        })
        .select('id')
        .single();

    if (rootError) throw rootError;
    return rootPerson.id;
};

/**
 * Shared auth payload (token + enriched user) used by login and OTP verify.
 */
const buildLoginResult = async ({ userId, cleanEmail, authUser, accessToken }) => {
    await AuthService.completeInvite({ id: userId, email: cleanEmail }).catch(e =>
        console.warn('Auto completeInvite note:', e.message)
    );

    let { data: adminRecord } = await supabase
        .from('admin_users')
        .select('role')
        .eq('user_id', userId)
        .maybeSingle();

    if (DEFAULT_ADMINS[cleanEmail]) {
        console.log(`>>> [AUTH_LOGIN] System Admin Override: ${cleanEmail} -> ${DEFAULT_ADMINS[cleanEmail]}`);
        adminRecord = { role: DEFAULT_ADMINS[cleanEmail] };
    }

    const { data: emailUsers } = await supabase.from('users').select('id').ilike('email', cleanEmail);
    const matchingIds = [...new Set([userId, ...(emailUsers || []).map(u => u.id)])];

    const [staffRes, memRes, personBranchRes, branchAdminRes] = await Promise.all([
        supabase
            .from('family_space_staff')
            .select('family_space_id, role, family:family_spaces(name, visibility)')
            .in('user_id', matchingIds)
            .eq('is_active', true),
        supabase
            .from('family_memberships')
            .select('family_space_id, role, branch_id, family:family_spaces(name, visibility)')
            .in('user_id', matchingIds),
        supabase
            .from('persons')
            .select('family_space_id, branch_id')
            .or(`claimed_by.in.(${matchingIds.join(',')}),email.ilike.${cleanEmail}`),
        supabase
            .from('family_branches')
            .select('id, family_space_id')
            .in('branch_admin_id', matchingIds)
    ]);

    const spacesMap = new Map();

    (memRes.data || []).forEach(m => {
        spacesMap.set(m.family_space_id, {
            id: m.family_space_id,
            name: m.family?.name || 'Unknown Family',
            role: normalizeRole(m.role) || 'member',
            branch_id: m.branch_id || null
        });
    });

    (staffRes.data || []).forEach(s => {
        const existing = spacesMap.get(s.family_space_id) || {};
        spacesMap.set(s.family_space_id, {
            id: s.family_space_id,
            name: s.family?.name || 'Unknown Family',
            role: normalizeRole(s.role) || 'staff',
            branch_id: existing.branch_id || null
        });
    });

    const allSpaces = Array.from(spacesMap.values());

    let primarySpace = null;
    if (allSpaces.length > 0) {
        const roleWeights = {
            'owner': 5,
            'admin': 4,
            'family-admin': 4,
            'co-admin': 3.8,
            'branch-admin': 3.5,
            'council': 3.5,
            'manager': 3,
            'editor': 2,
            'staff': 1.5,
            'member': 1
        };

        primarySpace = allSpaces.sort((a, b) => {
            const weightA = roleWeights[a.role] || 0;
            const weightB = roleWeights[b.role] || 0;
            return weightB - weightA;
        })[0];
    }

    await supabase
        .from('users')
        .update({ last_login_at: new Date().toISOString() })
        .eq('id', userId);

    if (!primarySpace && adminRecord && ['platform-admin', 'super_admin', 'business-admin'].includes(adminRecord.role)) {
        const { data: firstSpace } = await supabase.from('family_spaces').select('id, name').limit(1).maybeSingle();
        if (firstSpace) {
            primarySpace = { id: firstSpace.id, name: firstSpace.name, role: normalizeRole(adminRecord.role) };
        }
    }

    const resolvedRole = DEFAULT_ADMINS[cleanEmail]
        || (adminRecord && ['platform-admin', 'superadmin', 'super_admin'].includes(adminRecord.role) ? adminRecord.role : null)
        || normalizeRole(primarySpace?.role)
        || normalizeRole(adminRecord?.role)
        || 'member';

    const resolvedBranchId = primarySpace?.branch_id
        || branchAdminRes?.data?.[0]?.id
        || personBranchRes?.data?.find(p => p.branch_id)?.branch_id
        || null;

    const personId = await resolvePrimaryPerson({
        userId,
        email: cleanEmail,
        matchingIds,
        primarySpace,
        profile: authUser
    });

    return {
        token: accessToken,
        user: {
            ...authUser,
            role: resolvedRole,
            family_id: primarySpace?.id || null,
            family_name: primarySpace?.name || null,
            person_id: personId,
            target_person_id: personId,
            spaces: allSpaces,
            branch_id: cleanEmail === 'branch@admin.com'
                ? '6b8eb992-571f-4637-b031-a56007560cad'
                : resolvedBranchId,
            is_verified: true
        }
    };
};

export const AuthService = {
    async signup({ email, password, first_name, last_name, date_of_birth, language, identifier, handler, wallet_handle, auto_verify = false }) {
        const rawId = String(identifier || email || '').trim().replace(/[“”"']/g, '');
        const kccHandler = String(handler || wallet_handle || '').trim();
        if (!rawId || !password) {
            throw new Error('Email or KCC ID handle, and password, are required');
        }

        // A KCC handler is not an email. Link that account instead of rejecting it.
        if (!rawId.includes('@')) {
            const { loginWithKccId } = await import('./kccAuthService.js');
            return loginWithKccId({ identifier: rawId, password });
        }

        const cleanEmail = rawId.toLowerCase();
        const firstName = first_name || '';
        const lastName = last_name || '';
        const requestedLanguage = String(language || 'en').trim().toLowerCase().split(/[_-]/)[0];
        const signupLanguage = ['en', 'zh', 'es', 'ms', 'ja'].includes(requestedLanguage)
            ? requestedLanguage
            : 'en';
        const useCols = await usersHaveOtpColumns();

        const { data: existingLocal } = await supabase
            .from('users')
            .select(useCols ? 'id, is_verified, email' : 'id, email')
            .ilike('email', cleanEmail)
            .maybeSingle();

        if (existingLocal) {
            let alreadyVerified = false;
            if (useCols) {
                alreadyVerified = existingLocal.is_verified === true;
            } else {
                const authExisting = await findAuthUserByEmail(cleanEmail);
                const meta = authExisting?.user_metadata || {};
                if (meta.kincore_verified === true) {
                    alreadyVerified = true;
                } else if (meta.kincore_otp || meta.kincore_verified === false) {
                    alreadyVerified = false; // pending OTP — allow refresh
                } else {
                    alreadyVerified = true; // legacy account
                }
            }
            if (alreadyVerified) {
                throw new Error('An account with this email already exists. Please sign in.');
            }
        }

        let userId = existingLocal?.id || null;

        if (!userId) {
            const { data: created, error: createError } = await supabase.auth.admin.createUser({
                email: cleanEmail,
                password,
                email_confirm: !!auto_verify,
                user_metadata: {
                    first_name: firstName,
                    last_name: lastName,
                    date_of_birth: date_of_birth || null
                }
            });

            if (createError) {
                const msg = String(createError.message || '').toLowerCase();
                if (msg.includes('already') || msg.includes('registered') || msg.includes('exists')) {
                    const match = await findAuthUserByEmail(cleanEmail);
                    if (!match) throw createError;
                    userId = match.id;
                    const { error: updErr } = await supabase.auth.admin.updateUserById(userId, {
                        password,
                        email_confirm: !!auto_verify
                    });
                    if (updErr) throw updErr;
                } else {
                    throw createError;
                }
            } else {
                userId = created.user.id;
            }
        } else {
            const { error: updErr } = await supabase.auth.admin.updateUserById(userId, {
                password,
                email_confirm: !!auto_verify
            });
            if (updErr) throw updErr;
        }

        const otp = auto_verify ? null : generateSignupOtp();
        const otpExpiresAt = auto_verify ? null : otpExpiryIso();

        await writeSignupOtpState({
            userId,
            cleanEmail,
            firstName,
            lastName,
            language: signupLanguage,
            date_of_birth,
            auto_verify,
            otp,
            otpExpiresAt
        });

        const assignedRole = DEFAULT_ADMINS[cleanEmail];
        if (assignedRole) {
            await supabase.from('admin_users').upsert({
                user_id: userId,
                role: assignedRole
            }, { onConflict: 'user_id' });
        }

        if (auto_verify) {
            return {
                message: 'User registered successfully',
                user: { id: userId, email: cleanEmail, first_name: firstName, last_name: lastName },
                assignedRole,
                requires_email_confirmation: false,
                otp_required: false
            };
        }

        if (kccHandler && !kccHandler.includes('@')) {
            await supabase
                .from('users')
                .update({ wallet_handle: kccHandler.toLowerCase() })
                .eq('id', userId);
        }

        await sendSignupOtpEmail({ to: cleanEmail, otp, firstName });

        return {
            message: 'OTP sent successfully to email',
            otp_required: true
        };
    },

    async login({ email, password, identifier }) {
        const passwordAuthClient = createPasswordAuthClient();
        const raw = String(identifier || email || '').trim().toLowerCase().replace(/[“”"']/g, '');
        if (!raw || !password) {
            throw new Error('Email or username and password are required');
        }

        let cleanEmail = raw;
        if (!cleanEmail.includes('@')) {
            const { data: byHandle, error: handleError } = await supabase
                .from('users')
                .select('email')
                .ilike('wallet_handle', raw)
                .maybeSingle();
            if (handleError) throw handleError;
            if (byHandle?.email) {
                cleanEmail = byHandle.email.trim().toLowerCase();
            } else {
                // Handle may be a KCCID (e.g. skker) not yet synced to users.wallet_handle.
                const { loginWithKccId } = await import('./kccAuthService.js');
                try {
                    return await loginWithKccId({
                        identifier: raw,
                        password,
                        skipLocalFallback: true,
                    });
                } catch (kccErr) {
                    throw new Error(
                        kccErr?.message
                        || 'Use your email address, wallet handle, or sign in with Google, Facebook, or KCC.'
                    );
                }
            }
        }

        const { data, error } = await passwordAuthClient.auth.signInWithPassword({ email: cleanEmail, password });

        if (error) {
            // KCC accounts are created without a local password. The same email and
            // password should still sign in here, then get saved for the next attempt.
            const typed = String(identifier || email || '').trim();
            const kccId = cleanEmail.includes('@') ? cleanEmail : typed;
            if (kccId) {
                const { loginWithKccId } = await import('./kccAuthService.js');
                try {
                    return await loginWithKccId({
                        identifier: kccId,
                        password,
                        skipLocalFallback: true,
                    });
                } catch (kccErr) {
                    if (kccErr?.status === 429 || kccErr?.requires_2fa) throw kccErr;
                }
            }
            throw error;
        }

        const userId = data.user.id;
        const useCols = await usersHaveOtpColumns();

        const { data: userRecord } = await supabase
            .from('users')
            .select(useCols ? 'status, is_verified' : 'status')
            .eq('id', userId)
            .single();

        if (userRecord?.status === 'suspended') {
            await passwordAuthClient.auth.signOut();
            throw new Error('Your account has been suspended. Please contact support.');
        }

        const meta = data.user?.user_metadata || {};
        const emailConfirmed = Boolean(data.user?.email_confirmed_at) || meta.kincore_verified === true;
        let blockedUnverified = false;
        if (useCols) {
            blockedUnverified = userRecord && userRecord.is_verified === false && !emailConfirmed;
            if (userRecord?.is_verified === false && emailConfirmed) {
                await supabase.from('users').update({ is_verified: true }).eq('id', userId);
            }
        } else {
            blockedUnverified = meta.kincore_verified === false
                || (meta.kincore_otp && meta.kincore_verified !== true);
        }

        if (blockedUnverified) {
            await passwordAuthClient.auth.signOut();
            throw new Error('Please verify your email with the OTP sent during signup before signing in.');
        }

        return buildLoginResult({
            userId,
            cleanEmail,
            authUser: data.user,
            accessToken: data.session.access_token
        });
    },

    async oauthLogin({ email, access_token, id_token, provider, client_type, allow_signup }) {
        let userId = null;
        let cleanEmail = null;
        let userObj = null;
        let sessionAccessToken = access_token || null;

        // Facebook/Google return a handoff ticket (hex or signed `payload.sig`), not the session JWT.
        if (sessionAccessToken) {
            const { readOAuthHandoffTicket } = await import('../utils/oauthHandoffStore.js');
            const handed = readOAuthHandoffTicket(sessionAccessToken);
            if (handed?.token) {
                sessionAccessToken = handed.token;
            } else {
                const parts = String(sessionAccessToken).split('.');
                const looksLikeSupabaseJwt = parts.length === 3;
                if (!looksLikeSupabaseJwt) {
                    throw new Error('Invalid or expired OAuth access token.');
                }
            }
        }

        // Native mobile Google: exchange Google ID token → Supabase session
        if (!sessionAccessToken && id_token && String(provider || '').toLowerCase() === 'google') {
            const tokenInfoRes = await fetch(
                `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(id_token)}`
            );
            const tokenInfo = await tokenInfoRes.json();
            if (!tokenInfoRes.ok) {
                throw new Error(tokenInfo.error_description || tokenInfo.error || 'Invalid Google ID token');
            }

            const expectedClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
            if (expectedClientId && tokenInfo.aud && tokenInfo.aud !== expectedClientId) {
                // Accept Android/iOS client IDs when listed in GOOGLE_OAUTH_CLIENT_IDS
                const allowed = new Set([
                    expectedClientId,
                    ...String(process.env.GOOGLE_OAUTH_CLIENT_IDS || '')
                        .split(',')
                        .map((v) => v.trim())
                        .filter(Boolean),
                ]);
                if (!allowed.has(tokenInfo.aud)) {
                    throw new Error('Google ID token audience is not allowed for this app');
                }
            }

            if (!tokenInfo.email) {
                throw new Error('Google account did not return an email address');
            }
            if (tokenInfo.email_verified === 'false' || tokenInfo.email_verified === false) {
                throw new Error('Google email is not verified. Use a verified Google account.');
            }

            const { ensureUserFromGoogleProfile, createSessionForEmail } = await import('./googleAuthService.js');
            const profile = {
                sub: tokenInfo.sub,
                email: String(tokenInfo.email).trim().toLowerCase(),
                emailVerified: true,
                firstName: tokenInfo.given_name || '',
                lastName: tokenInfo.family_name || '',
                fullName: tokenInfo.name || '',
                avatarUrl: tokenInfo.picture || null,
                provider: 'google',
            };
            await ensureUserFromGoogleProfile(profile);
            const session = await createSessionForEmail(profile.email);
            sessionAccessToken = session.access_token;
        }

        if (sessionAccessToken) {
            const { data: { user: authUser }, error } = await supabase.auth.getUser(sessionAccessToken);
            if (error || !authUser) throw new Error('Invalid or expired OAuth access token.');
            userId = authUser.id;
            cleanEmail = authUser.email.trim().toLowerCase();
            userObj = authUser;
        } else if (email) {
            cleanEmail = email.trim().toLowerCase();
            // Look up by email in users table
            const { data: uRecord } = await supabase.from('users').select('*').ilike('email', cleanEmail).maybeSingle();
            if (!uRecord) {
                // Check if in admin_users or persons
                const { data: aRecord } = await supabase.from('admin_users').select('user_id').ilike('email', cleanEmail).maybeSingle();
                if (aRecord) userId = aRecord.user_id;
            } else {
                userId = uRecord.id;
                userObj = uRecord;
            }
            if (!userId) throw new Error('No OAuth account found with this email. Please complete signup first.');
        } else {
            throw new Error('Email, OAuth access_token, or Google id_token is required.');
        }

        // Check if user already exists in local users table
        let { data: userRecord } = await supabase.from('users').select('*').eq('id', userId).maybeSingle();

        // If user is not found locally, enforce Web Admin vs Mobile/Google signup rules:
        if (!userRecord) {
            const isSocialSignup =
                allow_signup === true
                || provider === 'google'
                || provider === 'facebook'
                || provider === 'kcc'
                || client_type === 'app';

            if (client_type === 'web' && !isSocialSignup) {
                // Web Admin Panel (password/OAuth without Google): Login ONLY unless invited
                const { data: adminCheck } = await supabase.from('admin_users').select('user_id').eq('user_id', userId).maybeSingle();
                const { data: personCheck } = await supabase.from('persons').select('id').ilike('email', cleanEmail).maybeSingle();
                if (!adminCheck && !personCheck && !DEFAULT_ADMINS[cleanEmail]) {
                    throw new Error('Account not found. Use Google Sign-In to create an account, or sign up via the Kincore mobile app.');
                }
            }

            // Mobile App / Google SSO / invited web admin: Auto-create user profile
            if (userObj || userId) {
                const { data: newUser } = await supabase.from('users').insert({
                    id: userId,
                    email: cleanEmail,
                    first_name: userObj?.user_metadata?.first_name || userObj?.user_metadata?.given_name || null,
                    last_name: userObj?.user_metadata?.last_name || userObj?.user_metadata?.family_name || null,
                    avatar_url: userObj?.user_metadata?.avatar_url || userObj?.user_metadata?.picture || null,
                    status: 'active',
                    is_verified: true,
                    created_at: new Date().toISOString()
                }).select().single();
                userRecord = newUser || { id: userId, email: cleanEmail };
            }
        }

        if (userRecord?.status === 'suspended') {
            throw new Error('Your account has been suspended. Please contact support.');
        }

        // Auto-link any pending invitations or role assignments when logging in
        await this.completeInvite({ id: userId, email: cleanEmail }).catch(e => console.warn('Auto completeInvite note:', e.message));

        // 1. Check Global Admin Role
        let { data: adminRecord } = await supabase.from('admin_users').select('role').eq('user_id', userId).maybeSingle();
        if (DEFAULT_ADMINS[cleanEmail]) {
            console.log(`>>> [AUTH_OAUTH] System Admin Override: ${cleanEmail} -> ${DEFAULT_ADMINS[cleanEmail]}`);
            adminRecord = { role: DEFAULT_ADMINS[cleanEmail] };
        }

        // 2. Discover all spaces where the user has a role across any matching email account
        const { data: emailUsers } = await supabase.from('users').select('id').ilike('email', cleanEmail);
        const matchingIds = [...new Set([userId, ...(emailUsers || []).map(u => u.id)])];

        const [staffRes, memRes, personBranchRes, branchAdminRes] = await Promise.all([
            supabase.from('family_space_staff').select('family_space_id, role, family:family_spaces(name, visibility)').in('user_id', matchingIds).eq('is_active', true),
            supabase.from('family_memberships').select('family_space_id, role, branch_id, family:family_spaces(name, visibility)').in('user_id', matchingIds),
            supabase.from('persons').select('family_space_id, branch_id').or(`claimed_by.in.(${matchingIds.join(',')}),email.ilike.${cleanEmail}`),
            supabase.from('family_branches').select('id, family_space_id').in('branch_admin_id', matchingIds)
        ]);

        const spacesMap = new Map();
        (memRes.data || []).forEach(m => {
            spacesMap.set(m.family_space_id, { id: m.family_space_id, name: m.family?.name || 'Unknown Family', role: normalizeRole(m.role) || 'member', branch_id: m.branch_id || null });
        });
        (staffRes.data || []).forEach(s => {
            const existing = spacesMap.get(s.family_space_id) || {};
            spacesMap.set(s.family_space_id, { id: s.family_space_id, name: s.family?.name || 'Unknown Family', role: normalizeRole(s.role) || 'staff', branch_id: existing.branch_id || null });
        });

        const allSpaces = Array.from(spacesMap.values());
        let primarySpace = null;
        if (allSpaces.length > 0) {
            const roleWeights = { 'owner': 5, 'admin': 4, 'family-admin': 4, 'branch-admin': 3.5, 'council': 3.5, 'manager': 3, 'editor': 2, 'staff': 1.5, 'member': 1 };
            primarySpace = allSpaces.sort((a, b) => (roleWeights[b.role] || 0) - (roleWeights[a.role] || 0))[0];
        }

        await supabase.from('users').update({ last_login_at: new Date().toISOString() }).eq('id', userId);

        if (!primarySpace && adminRecord && ['platform-admin', 'super_admin', 'business-admin'].includes(adminRecord.role)) {
            const { data: firstSpace } = await supabase.from('family_spaces').select('id, name').limit(1).maybeSingle();
            if (firstSpace) primarySpace = { id: firstSpace.id, name: firstSpace.name, role: normalizeRole(adminRecord.role) };
        }

        const resolvedRole = DEFAULT_ADMINS[cleanEmail] 
            || (adminRecord && ['platform-admin', 'superadmin', 'super_admin'].includes(adminRecord.role) ? adminRecord.role : null)
            || normalizeRole(primarySpace?.role) 
            || normalizeRole(adminRecord?.role) 
            || 'member';

        const resolvedBranchId = primarySpace?.branch_id
            || branchAdminRes?.data?.[0]?.id
            || personBranchRes?.data?.find(p => p.branch_id)?.branch_id
            || null;

        const personId = await resolvePrimaryPerson({
            userId,
            email: cleanEmail,
            matchingIds,
            primarySpace,
            profile: userRecord || userObj
        });

        return {
            token: sessionAccessToken || access_token || 'oauth-session',
            user: {
                ...(userRecord || userObj || { id: userId, email: cleanEmail }),
                role: resolvedRole,
                family_id: primarySpace?.id || null,
                family_name: primarySpace?.name || null,
                person_id: personId,
                target_person_id: personId,
                spaces: allSpaces,
                branch_id: cleanEmail === 'branch@admin.com' ? '6b8eb992-571f-4637-b031-a56007560cad' : resolvedBranchId
            }
        };
    },

    async requestOtp({ email }) {
        const cleanEmail = email.trim().toLowerCase();
        const { error } = await supabase.auth.signInWithOtp({ email: cleanEmail });
        if (error) throw error;
        return true;
    },

    /**
     * Verify signup email OTP and return the same payload shape as login.
     * Accepts { email, otp } (preferred) or legacy { email, token }.
     */
    async verifyOtp({ email, otp, token }) {
        if (!email) throw new Error('Email is required');
        const cleanEmail = String(email).trim().toLowerCase().replace(/[“”"']/g, '');
        const code = String(otp ?? token ?? '').trim();
        if (!code) throw new Error('OTP is required');

        const state = await readSignupOtpState(cleanEmail);
        if (!state) throw new Error('No account found with this email. Please sign up first.');
        if (state.userRow.status === 'suspended') {
            throw new Error('Your account has been suspended. Please contact support.');
        }

        if (state.isVerified) {
            const { createSessionForEmail } = await import('./googleAuthService.js');
            const session = await createSessionForEmail(cleanEmail);
            const { data: authData } = await supabase.auth.getUser(session.access_token);
            return buildLoginResult({
                userId: state.userRow.id,
                cleanEmail,
                authUser: authData?.user || { id: state.userRow.id, email: cleanEmail },
                accessToken: session.access_token
            });
        }

        if (!state.otp || String(state.otp) !== code) {
            throw new Error('Invalid OTP. Please check the code and try again.');
        }
        if (!state.otpExpiresAt || new Date(state.otpExpiresAt).getTime() < Date.now()) {
            throw new Error('OTP has expired. Please request a new code.');
        }

        await clearSignupOtpState({
            userId: state.userRow.id,
            userRow: state.userRow,
            useCols: state.useCols
        });

        const { createSessionForEmail } = await import('./googleAuthService.js');
        const session = await createSessionForEmail(cleanEmail);
        if (!session?.access_token) {
            throw new Error('Verification succeeded but session could not be created');
        }

        const { data: authData } = await supabase.auth.getUser(session.access_token);

        return buildLoginResult({
            userId: state.userRow.id,
            cleanEmail,
            authUser: authData?.user || {
                id: state.userRow.id,
                email: cleanEmail,
                user_metadata: {
                    first_name: state.userRow.first_name,
                    last_name: state.userRow.last_name
                }
            },
            accessToken: session.access_token
        });
    },

    async resendOtp({ email }) {
        if (!email) throw new Error('Email is required');
        const cleanEmail = String(email).trim().toLowerCase().replace(/[“”"']/g, '');

        const state = await readSignupOtpState(cleanEmail);
        if (!state) throw new Error('No account found with this email. Please sign up first.');
        if (state.userRow.status === 'suspended') {
            throw new Error('Your account has been suspended. Please contact support.');
        }
        if (state.isVerified) {
            throw new Error('This account is already verified. Please sign in.');
        }

        const otp = generateSignupOtp();
        const otpExpiresAt = otpExpiryIso();

        await writeSignupOtpState({
            userId: state.userRow.id,
            cleanEmail,
            firstName: state.userRow.first_name || '',
            lastName: state.userRow.last_name || '',
            date_of_birth: null,
            auto_verify: false,
            otp,
            otpExpiresAt
        });

        await sendSignupOtpEmail({
            to: cleanEmail,
            otp,
            firstName: state.userRow.first_name || ''
        });

        return { message: 'New OTP sent to email' };
    },

    async changePassword({ new_password }) {
        const { error } = await supabase.auth.updateUser({ password: new_password });
        if (error) throw error;
        return true;
    },

    async webForgotPassword({ email }) {
        return sendPasswordResetLink(email);
    },

    async appForgotPassword({ email }) {
        return sendPasswordResetLink(email);
    },

    async appResetPassword({ email, otp_code, new_password }) {
        if (!email || !otp_code || !new_password) {
            throw new Error('Email, OTP code, and new password are required');
        }
        const cleanEmail = email.trim().toLowerCase();

        const resetUser = await findAuthUserByEmail(cleanEmail);
        const resetMeta = resetUser?.user_metadata || {};
        const resetToken = resetMeta.kincore_reset_token ? String(resetMeta.kincore_reset_token) : '';
        const resetExpires = resetMeta.kincore_reset_expires_at
            ? new Date(resetMeta.kincore_reset_expires_at).getTime()
            : 0;
        if (resetToken && resetToken === String(otp_code).trim() && resetExpires > Date.now()) {
            const { error: updateErr } = await supabase.auth.admin.updateUserById(resetUser.id, {
                password: new_password,
                email_confirm: true,
                user_metadata: {
                    ...resetMeta,
                    kincore_verified: true,
                    kincore_reset_token: null,
                    kincore_reset_expires_at: null
                }
            });
            if (updateErr) throw updateErr;
            if (await usersHaveOtpColumns()) {
                await supabase.from('users').update({
                    is_verified: true,
                    otp: null,
                    otp_expires_at: null,
                    updated_at: new Date().toISOString()
                }).eq('id', resetUser.id);
            }
            return true;
        }

        // Verify the OTP code
        let verifiedSession = null;
        const { data, error: verifyErr } = await supabase.auth.verifyOtp({
            email: cleanEmail,
            token: otp_code.trim(),
            type: 'magiclink'
        });

        if (verifyErr) {
            const { data: dataRec, error: recErr } = await supabase.auth.verifyOtp({
                email: cleanEmail,
                token: otp_code.trim(),
                type: 'recovery'
            });
            if (recErr) {
                const { data: dataEmail, error: emailErr } = await supabase.auth.verifyOtp({
                    email: cleanEmail,
                    token: otp_code.trim(),
                    type: 'email'
                });
                if (emailErr) {
                    const error = new Error('Invalid or expired OTP code.');
                    error.status = 400;
                    throw error;
                }
                verifiedSession = dataEmail.session;
            } else {
                verifiedSession = dataRec.session;
            }
        } else {
            verifiedSession = data.session;
        }

        // Once OTP is verified and session is set, update password
        const { error: updateErr } = await supabase.auth.updateUser({
            password: new_password
        });
        if (updateErr) throw updateErr;

        return true;
    },

    async refreshToken({ refresh_token }) {
        const { data, error } = await supabase.auth.refreshSession({ refresh_token });
        if (error) throw error;
        return data.session;
    },

    async logout() {
        const { error } = await supabase.auth.signOut();
        if (error) throw error;
        return true;
    },

    async completeInvite(user) {
        if (!user || !user.email) throw new Error("Unauthorized");

        const cleanEmail = user.email.trim().toLowerCase();

        // 0. Ensure user exists in public users table first to prevent foreign key errors
        await supabase.from('users').upsert({
            id: user.id,
            email: cleanEmail,
            status: 'active'
        }, { onConflict: 'id' });

        // 1. Find the pending person record(s)
        const { data: persons, error: pErr } = await supabase
            .from('persons')
            .select('*')
            .ilike('email', cleanEmail);

        if (pErr) throw pErr;
        const pendingPersons = (persons || []).filter((person) => !person.claimed_by);
        if (pendingPersons.length === 0) {
            return true; // Already linked, or no tree record for this email
        }

        for (const person of pendingPersons) {
            const rawRole = person.pending_role || person.role || 'member';
            const finalRole = normalizeRole(rawRole) || 'member';

            // 2. Link person record to the authenticated user and activate
            await supabase.from('persons').update({
                claimed_by: user.id,
                member_status: 'active_user',
                role: finalRole,
                pending_role: null
            }).eq('id', person.id);

            // Also sync the name back to the user account
            await supabase.from('users').update({
                first_name: person.first_name || person.full_name?.split(' ')[0] || null,
                last_name: person.last_name || person.full_name?.split(' ').slice(1).join(' ') || null
            }).eq('id', user.id);

            // 3. Grant access to the Family Space
            if (person.family_space_id) {
                const { error: mErr } = await supabase.from('family_memberships').upsert({
                    user_id: user.id,
                    family_space_id: person.family_space_id,
                    role: finalRole,
                    branch_id: person.branch_id || null,
                    status: 'active'
                }, { onConflict: 'user_id, family_space_id' });
                
                if (mErr) console.error("Error adding membership:", mErr);

                const staffRoles = ['owner', 'family-admin', 'branch-admin', 'council', 'council-admin', 'editor'];
                if (staffRoles.includes(finalRole)) {
                    const staffRoleDB = finalRole === 'branch-admin' ? 'manager' :
                                        finalRole === 'family-admin' ? 'admin' :
                                        ['council', 'council-admin', 'editor'].includes(finalRole) ? 'editor' : 'owner';
                    await supabase.from('family_space_staff').upsert({
                        family_space_id: person.family_space_id,
                        user_id: user.id,
                        role: staffRoleDB,
                        is_active: true
                    }, { onConflict: 'family_space_id,user_id' });

                    await supabase.from('admin_users').upsert({
                        user_id: user.id,
                        role: finalRole
                    }, { onConflict: 'user_id' });
                }

                if (finalRole === 'branch-admin' && person.branch_id) {
                    await supabase.from('family_branches').update({
                        branch_admin_id: user.id
                    }).eq('id', person.branch_id);
                }
            }
        }
        return true;
    }
};
