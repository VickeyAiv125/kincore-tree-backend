import { AuthService } from '../../services/authService.js';
import {
    buildGoogleAuthorizeUrl,
    consumeGoogleOAuthState,
    createGoogleOAuthState,
    createSessionForEmail,
    ensureUserFromGoogleProfile,
    exchangeGoogleCode,
    getGoogleClientConfig
} from '../../services/googleAuthService.js';
import {
    buildFacebookAuthorizeUrl,
    consumeFacebookOAuthState,
    createFacebookOAuthState,
    exchangeFacebookCode,
    getFacebookClientConfig,
    beginFacebookSignIn,
    continueFacebookSignIn
} from '../../services/facebookAuthService.js';
import { getKccClientConfig, loginWithKccId } from '../../services/kccAuthService.js';
import { clientApi } from '../../services/clientApiService.js';
import { linkKccIdentity, validateKccSession } from '../../services/kccIdentityLinkService.js';
import {
    buildOAuthCallbackRedirect,
    parseOAuthStartQuery,
    resolveOAuthRedirectBase
} from '../../utils/oauthRedirectUtils.js';
import {
    cacheOAuthRedirectForCode,
    consumeOAuthHandoffTicket,
    createOAuthHandoffTicket,
    getCachedOAuthRedirectForCode
} from '../../utils/oauthHandoffStore.js';

const oauthRedirectErrorMessage = (err, fallback) => {
    const raw = err?.message || String(err || fallback || 'Sign-in failed');
    if (raw.toLowerCase().includes('invalid_grant')) {
        return 'Sign-in expired or was already used. Return to the Kincore app and tap the social login button once (do not refresh the browser).';
    }
    return raw;
};

const finishOAuthCallbackRedirect = ({
    clientType,
    redirectTo,
    token,
    provider,
    code
}) => {
    // Short ticket in the return URL. The app posts it to /auth/oauth-login,
    // which swaps it for the session. A full JWT in the URL was being rejected.
    const ticket = token ? createOAuthHandoffTicket({ token, provider }) : '';
    const redirectUrl = buildOAuthCallbackRedirect({
        clientType,
        redirectTo,
        params: { token: ticket || token, provider }
    });
    if (code) cacheOAuthRedirectForCode(code, redirectUrl);
    return redirectUrl;
};

export const signup = async (req, res) => {
    try {
        const result = await AuthService.signup(req.body);
        if (result.otp_required) {
            return res.status(201).json({
                message: result.message || 'OTP sent successfully to email'
            });
        }
        res.status(201).json({
            message: result.message || 'User registered successfully',
            user: result.user,
            assigned_role: result.assignedRole || 'standard_user',
            requires_email_confirmation: !!result.requires_email_confirmation
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const login = async (req, res) => {
    try {
        const { email, password, identifier } = req.body;
        const result = await AuthService.login({ email, password, identifier });
        res.json({ message: 'Login successful', ...result });
    } catch (err) {
        res.status(401).json({ error: err.message });
    }
};

export const oauthLogin = async (req, res) => {
    try {
        const result = await AuthService.oauthLogin(req.body);
        res.json({ message: 'OAuth login successful', ...result });
    } catch (err) {
        res.status(401).json({ error: err.message });
    }
};

/** Native app: exchange short-lived ticket from deep link (avoids duplicate code / long URLs). */
export const oauthHandoff = async (req, res) => {
    try {
        const ticket = req.query.ticket || req.query.oauth_ticket;
        const meta = consumeOAuthHandoffTicket(ticket);
        if (!meta?.token) {
            return res.status(400).json({
                error: 'OAuth handoff expired or invalid. Please sign in again from the app.'
            });
        }
        res.json({
            token: meta.token,
            provider: meta.provider || 'google'
        });
    } catch (err) {
        res.status(500).json({ error: err.message || 'OAuth handoff failed' });
    }
};

/**
 * GET /auth/google — start Google SSO (signup or login).
 */
export const googleAuthStart = async (req, res) => {
    const { mode, clientType, redirectTo } = parseOAuthStartQuery(req.query);
    try {
        const state = createGoogleOAuthState({ mode, clientType, redirectTo });
        const url = buildGoogleAuthorizeUrl({ state });
        return res.redirect(url);
    } catch (err) {
        console.error('[GOOGLE_AUTH_START]', err);
        return res.redirect(buildOAuthCallbackRedirect({
            clientType,
            redirectTo,
            error: err.message
        }));
    }
};

/**
 * GET /auth/google/callback — Google redirects here with ?code=
 */
export const googleAuthCallback = async (req, res) => {
    let clientType = 'web';
    let redirectTo = null;
    try {
        const { code, state, error, error_description: errorDescription } = req.query;
        const stateMeta = consumeGoogleOAuthState(String(state || ''));

        if (error) {
            throw new Error(errorDescription || error || 'Google authorization was denied');
        }
        if (!code) throw new Error('Missing authorization code from Google');
        const codeStr = String(code);
        if (!stateMeta) {
            throw new Error('Invalid or expired Google sign-in state. Close the browser and tap Google again in the app.');
        }

        clientType = stateMeta.clientType || 'web';
        redirectTo = stateMeta.redirectTo || null;
        const expectedBase = resolveOAuthRedirectBase({ clientType, redirectTo });
        const cachedRedirect = getCachedOAuthRedirectForCode(codeStr);
        if (cachedRedirect && cachedRedirect.startsWith(expectedBase)) {
            return res.redirect(cachedRedirect);
        }

        const { profile } = await exchangeGoogleCode(codeStr);
        if (!profile.emailVerified) {
            throw new Error('Google email is not verified. Use a verified Google account.');
        }

        await ensureUserFromGoogleProfile(profile);
        const session = await createSessionForEmail(profile.email);

        const result = await AuthService.oauthLogin({
            access_token: session.access_token,
            provider: 'google',
            client_type: clientType === 'app' ? 'app' : 'web',
            allow_signup: true
        });

        return res.redirect(finishOAuthCallbackRedirect({
            clientType,
            redirectTo,
            token: result.token,
            provider: 'google',
            code: codeStr
        }));
    } catch (err) {
        console.error('[GOOGLE_AUTH_CALLBACK]', err);
        return res.redirect(buildOAuthCallbackRedirect({
            clientType,
            redirectTo,
            error: oauthRedirectErrorMessage(err, 'Google sign-in failed')
        }));
    }
};

/** Health/config probe for UI (never returns secret). */
export const googleAuthStatus = async (_req, res) => {
    try {
        const { clientId, redirectUri } = getGoogleClientConfig();
        res.json({
            enabled: true,
            client_id: clientId,
            redirect_uri: redirectUri
        });
    } catch (err) {
        res.json({ enabled: false, error: err.message });
    }
};

/**
 * GET /auth/facebook — start Facebook / Meta SSO.
 */
export const facebookAuthStart = async (req, res) => {
    const { mode, clientType, redirectTo } = parseOAuthStartQuery(req.query);
    try {
        const state = createFacebookOAuthState({ mode, clientType, redirectTo });
        const url = buildFacebookAuthorizeUrl({ state });
        return res.redirect(url);
    } catch (err) {
        console.error('[FACEBOOK_AUTH_START]', err);
        return res.redirect(buildOAuthCallbackRedirect({
            clientType,
            redirectTo,
            error: err.message
        }));
    }
};

/**
 * GET /auth/facebook/callback — Facebook redirects here with ?code=
 */
export const facebookAuthCallback = async (req, res) => {
    let clientType = 'web';
    let redirectTo = null;
    try {
        const { code, state, error, error_description: errorDescription, error_reason: errorReason } = req.query;
        const codeStr = String(code || '');
        const cachedRedirect = codeStr ? getCachedOAuthRedirectForCode(codeStr) : null;
        if (cachedRedirect) {
            return res.redirect(cachedRedirect);
        }

        const stateMeta = consumeFacebookOAuthState(String(state || ''));
        clientType = stateMeta?.clientType || 'web';
        redirectTo = stateMeta?.redirectTo || null;

        if (error) {
            throw new Error(errorDescription || errorReason || error || 'Facebook authorization was denied');
        }
        if (!codeStr) throw new Error('Missing authorization code from Facebook');
        if (!stateMeta) {
            throw new Error('Invalid or expired Facebook sign-in state. Please try again.');
        }

        const { profile } = await exchangeFacebookCode(codeStr);
        const outcome = await beginFacebookSignIn({
            profile,
            clientType,
            redirectTo,
            code: codeStr
        });
        if (outcome.kind === 'html') {
            res.set('Cache-Control', 'no-store');
            return res.type('html').send(outcome.html);
        }

        return res.redirect(finishOAuthCallbackRedirect({
            clientType,
            redirectTo,
            token: outcome.token,
            provider: 'facebook',
            code: codeStr
        }));
    } catch (err) {
        console.error('[FACEBOOK_AUTH_CALLBACK]', err);
        return res.redirect(buildOAuthCallbackRedirect({
            clientType,
            redirectTo,
            error: oauthRedirectErrorMessage(err, 'Facebook sign-in failed')
        }));
    }
};

/** POST /auth/facebook/continue — link, register, or verify email after Facebook. */
export const facebookContinue = async (req, res) => {
    try {
        const outcome = await continueFacebookSignIn(req.body || {});
        if (outcome.kind === 'html') {
            res.set('Cache-Control', 'no-store');
            return res.type('html').send(outcome.html);
        }
        return res.redirect(finishOAuthCallbackRedirect({
            clientType: outcome.clientType,
            redirectTo: outcome.redirectTo,
            token: outcome.token,
            provider: 'facebook',
            code: outcome.code
        }));
    } catch (err) {
        console.error('[FACEBOOK_CONTINUE]', err);
        res.status(400).type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><p>${String(err.message || 'Facebook sign-in failed').replace(/[&<>]/g, '')}</p>`);
    }
};

/** Health/config probe for UI (never returns secret). */
export const facebookAuthStatus = async (_req, res) => {
    try {
        const { appId, redirectUri } = getFacebookClientConfig();
        res.json({
            enabled: true,
            app_id: appId,
            redirect_uri: redirectUri
        });
    } catch (err) {
        res.json({ enabled: false, error: err.message });
    }
};

/**
 * POST /auth/kcc/login — Login with KCC ID (ecosystem passport).
 * Body: { identifier, password }
 */
export const kccLogin = async (req, res) => {
    try {
        const { identifier, password, email } = req.body || {};
        const result = await loginWithKccId({
            identifier: identifier || email,
            password
        });
        res.json({
            message: 'KCC ID login successful',
            token: result.token,
            user: result.user,
            kcc: result.kcc
        });
    } catch (err) {
        console.error('[KCC_LOGIN]', err.message);
        const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 401;
        res.status(status).json({
            error: err.message || 'KCC ID login failed',
            requires_2fa: Boolean(err.requires_2fa),
            challenge_token: err.challenge_token || undefined
        });
    }
};

/** Explicitly link two authenticated accounts without trusting matching emails. */
export const linkKccAccount = async (req, res) => {
    try {
        let token = String(req.body?.kcc_access_token || '').trim();
        if (!token) {
            const identifier = String(req.body?.identifier || '').trim();
            const password = String(req.body?.password || '');
            if (!identifier || !password) {
                return res.status(400).json({ error: 'KCC ID credentials or access token are required.' });
            }
            const { baseUrl, clientId } = getKccClientConfig();
            const response = await fetch(`${baseUrl}/kccid/v1/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ identifier, password, client_id: clientId, scope: 'openid profile email' })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !result.access_token) {
                return res.status(response.status >= 400 && response.status < 600 ? response.status : 401)
                    .json({ error: 'KCC ID authentication failed.' });
            }
            token = result.access_token;
        }
        const profile = await clientApi.getKccUserInfo(token);
        validateKccSession(token, profile, process.env.KCC_CLIENT_ID || 'kincore');
        const link = await linkKccIdentity(req.user.id, profile);
        res.json({ kcc_user_id: link.kcc_user_id, wallet_linked: Boolean(link.wallet_id) });
    } catch (err) {
        res.status(err.status || 502).json({ error: err.message });
    }
};

export const kccAuthStatus = async (_req, res) => {
    try {
        const { baseUrl, clientId } = getKccClientConfig();
        res.json({
            enabled: true,
            base_url: baseUrl,
            client_id: clientId,
            login_mode: 'credential' // not browser-redirect like Google/Facebook
        });
    } catch (err) {
        res.json({ enabled: false, error: err.message });
    }
};

export const requestOtp = async (req, res) => {
    try {
        await AuthService.requestOtp(req.body);
        res.json({ message: 'OTP sent to email' });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const verifyOtp = async (req, res) => {
    try {
        const result = await AuthService.verifyOtp(req.body);
        res.json({ message: 'Login successful', ...result });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const resendOtp = async (req, res) => {
    try {
        const result = await AuthService.resendOtp(req.body);
        res.json({ message: result.message || 'New OTP sent to email' });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const changePassword = async (req, res) => {
    try {
        await AuthService.changePassword(req.body);
        res.json({ message: 'Password updated successfully' });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const refreshToken = async (req, res) => {
    try {
        const session = await AuthService.refreshToken(req.body);
        res.json({ session });
    } catch (err) {
        res.status(401).json({ error: err.message });
    }
};

export const logout = async (req, res) => {
    try {
        await AuthService.logout();
        res.json({ message: 'Logged out successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

export const completeInvite = async (req, res) => {
    try {
        // user object is attached by authMiddleware
        await AuthService.completeInvite(req.user);

        // Fetch fresh roles and session info after invite promotion
        const authHeader = req.headers.authorization || '';
        const token = authHeader.replace('Bearer ', '');
        const loginData = await AuthService.oauthLogin({
            access_token: token,
            email: req.user.email,
            client_type: 'web'
        });

        res.json({
            message: 'Invite completed successfully',
            token: loginData.token,
            user: loginData.user
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
};

export const webForgotPassword = async (req, res) => {
    try {
        await AuthService.webForgotPassword(req.body);
        res.json({ message: 'Password reset link sent to your email.' });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
};

export const appForgotPassword = async (req, res) => {
    try {
        await AuthService.appForgotPassword(req.body);
        res.json({ message: 'Password reset link sent to your email.' });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
};

export const appResetPassword = async (req, res) => {
    try {
        await AuthService.appResetPassword(req.body);
        res.json({ message: 'Password reset successfully. You can now log in.' });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
};
