import { supabase } from '../../config/supabaseClient.js';
import { clientApi } from '../../services/clientApiService.js';
import { requireLinkedKccProfile, validateKccWalletSession } from '../../services/kccIdentityLinkService.js';

/**
 * Get user's current KCC balance (Proxy to BigK).
 */
export const getMyBalance = async (req, res) => {
    try {
        const { user } = req;
        const authHeader = req.headers.authorization;

        // Fresh balance from BigK (Source of Truth)
        const externalData = await clientApi.getWalletDetails(authHeader.split(' ')[1]);
        res.json(externalData.wallet || { balance: 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get user's transaction history (Local synced ledger).
 */
export const getHistory = async (req, res) => {
    try {
        const { user } = req;

        const { data, error } = await supabase
            .from('kcc_ledger')
            .select('*')
            .eq('user_id', user.id)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/** Contribution requests awaiting validation; these are not wallet transactions. */
export const getRewardSubmissions = async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('kcc_reward_submissions')
            .select('id, action_type, source_type, source_id, status, kcc_amount, bigk_submission_reference, bigk_transaction_reference, created_at')
            .eq('user_id', req.user.id)
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) throw error;
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

const requireMatchingKccSession = async (req) => {
    const token = String(req.headers['x-kcc-wallet-token'] || '').trim();
    if (!token) {
        const error = new Error('KCC wallet login is required.');
        error.status = 403;
        throw error;
    }
    const profile = await clientApi.getKccUserInfo(token);
    validateKccWalletSession(token, profile);
    await requireLinkedKccProfile(req.user.id, profile);
    return token;
};

// UAT testers may inspect the shared wallet's task catalog while signed in to
// Kincore. This exception is read-only; claim, submit and transfer still require
// an immutable KCC ID link to the signed-in user.
let uatPreviewSession = null;
const getConfiguredUatTestToken = async (identifier) => {
    if (uatPreviewSession?.expiresAt > Date.now() + 60_000) return uatPreviewSession.token;
    const password = String(process.env.UAT_TEST_WALLET_PASSWORD || '');
    if (!password) throw new Error('UAT test wallet credentials are not configured.');
    const baseUrl = String(process.env.KCC_ID_BASE_URL || '').replace(/\/$/, '');
    const response = await fetch(`${baseUrl}/kccid/v1/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ identifier, password, client_id: 'bigk_wallet', scope: 'commerce wallet' })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.access_token) {
        throw new Error(`UAT test wallet login failed (${response.status}).`);
    }
    const token = result.access_token;
    const profile = await clientApi.getKccUserInfo(token);
    validateKccWalletSession(token, profile);
    if (String(profile?.email || '').trim().toLowerCase() !== identifier) {
        throw new Error('Configured UAT wallet identity does not match.');
    }
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    uatPreviewSession = { token, expiresAt: Number(payload.exp) * 1000 };
    return token;
};

const getUatTaskPreviewToken = async (req) => {
    let token = String(req.headers['x-kcc-wallet-token'] || '').trim();
    const identifier = String(process.env.UAT_TEST_WALLET_IDENTIFIER || '').trim().toLowerCase();
    let authHost = '';
    let bigkHost = '';
    try {
        authHost = new URL(process.env.KCC_ID_BASE_URL || '').hostname;
        bigkHost = new URL(process.env.BIGK_ADMIN_API_BASE || 'https://uat-api.bigkpay.com').hostname;
    } catch { /* invalid config disables the preview */ }
    if (process.env.UAT_SHARED_WALLET_TASK_PREVIEW !== 'true' ||
        !identifier || !authHost.startsWith('uat-') || !bigkHost.startsWith('uat-')) {
        throw new Error('UAT task preview is not configured.');
    }
    if (token) {
        try {
            const profile = await clientApi.getKccUserInfo(token);
            validateKccWalletSession(token, profile);
            if (String(profile?.email || '').trim().toLowerCase() === identifier) return token;
        } catch { /* use the configured UAT account for this read-only endpoint */ }
    }
    return getConfiguredUatTestToken(identifier);
};

const walletProviderErrorStatus = (err) =>
    err.status || (err.response?.status === 401 ? 502 : err.response?.status || 502);

const normalizeProviderList = (response, { dedupeByTaskType = false } = {}) => {
    const rows = Array.isArray(response)
        ? response
        : Array.isArray(response?.data)
            ? response.data
            : response?.data?.data || response?.data?.items || response?.data?.tasks;
    if (!Array.isArray(rows)) return [];
    const selected = new Map();
    const isClaimable = (row) => {
        for (const flag of ['can_claim', 'is_claimable', 'claimable']) {
            if (Object.prototype.hasOwnProperty.call(row || {}, flag)) return row[flag] === true;
        }
        return !['pending', 'pending_review', 'claimed', 'redeemed']
            .includes(String(row?.status || '').toLowerCase());
    };
    for (const row of rows) {
        const id = row?.id == null ? null : String(row.id);
        if (!id) continue;
        const action = `${row?.task_type || ''} ${row?.title || row?.name || ''}`
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_');
        const knownAction = ['profile', 'photo', 'media', 'invite', 'member', 'event']
            .find((part) => action.includes(part));
        const key = dedupeByTaskType && knownAction
            ? `action:${knownAction}`
            : dedupeByTaskType && action
                ? `task:${action}`
                : `id:${id}`;
        const existing = selected.get(key);
        if (!existing || (dedupeByTaskType && !isClaimable(existing) && isClaimable(row))) {
            selected.set(key, row);
        }
    }
    return [...selected.values()];
};

export const getWalletTasks = async (req, res) => {
    try {
        let token;
        let previewOnly = false;
        try {
            token = await requireMatchingKccSession(req);
        } catch (strictError) {
            try {
                token = await getUatTaskPreviewToken(req);
                previewOnly = true;
            } catch (previewError) {
                console.warn('[KCC Tasks] UAT preview fallback failed:', {
                    status: previewError.status || previewError.response?.status || null,
                    reason: previewError.message || 'Unknown preview error',
                    tokenValidationFailures: previewError.validationFailures || null
                });
                const safeReasons = [];
                if (previewError.validationFailures?.length) {
                    safeReasons.push(`token claim checks: ${previewError.validationFailures.join(', ')}`);
                    if (previewError.status) safeReasons.push(`local token validator HTTP ${previewError.status}`);
                }
                const upstreamStatus = previewError.response?.status ||
                    Number(previewError.message?.match(/\((\d{3})\)/)?.[1]) || null;
                if (upstreamStatus) safeReasons.push(`UAT auth/provider HTTP ${upstreamStatus}`);
                if (safeReasons.length === 0) safeReasons.push('UAT preview authentication/provider request failed');
                const diagnostic = new Error(
                    `KCC wallet session is invalid; UAT task preview failed (${safeReasons.join('; ')}).`
                );
                diagnostic.status = 403;
                throw diagnostic;
            }
        }
        const response = await clientApi.getWalletTasks(token);
        const tasks = normalizeProviderList(response, { dedupeByTaskType: true });
        res.json(previewOnly ? tasks.map((task) => ({ ...task, preview_only: true })) : tasks);
    } catch (err) {
        res.status(walletProviderErrorStatus(err)).json({
            error: err.message || 'Could not load KCC reward tasks.'
        });
    }
};

export const claimWalletTask = async (req, res) => {
    try {
        const taskId = String(req.params.taskId || '').trim();
        const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
        if (!taskId || taskId.length > 128) {
            return res.status(400).json({ error: 'A valid reward task is required.' });
        }
        if (!idempotencyKey || idempotencyKey.length > 128 || /\s/.test(idempotencyKey)) {
            return res.status(400).json({ error: 'A valid Idempotency-Key header is required.' });
        }
        const token = await requireMatchingKccSession(req);
        const response = await clientApi.claimWalletTask(token, taskId, idempotencyKey);
        res.json(response);
    } catch (err) {
        res.status(walletProviderErrorStatus(err)).json({
            error: err.response?.data?.message || err.response?.data?.error || err.message || 'Could not claim reward task.'
        });
    }
};

export const submitWalletTask = async (req, res) => {
    try {
        const taskId = String(req.params.taskId || '').trim();
        const proof = typeof req.body?.proof === 'string' ? req.body.proof.trim() : '';
        if (!taskId || taskId.length > 128 || !proof) {
            return res.status(400).json({ error: 'A task and proof are required.' });
        }
        const token = await requireMatchingKccSession(req);
        const response = await clientApi.submitWalletTask(token, taskId, proof);
        res.json(response);
    } catch (err) {
        res.status(walletProviderErrorStatus(err)).json({
            error: err.response?.data?.message || err.response?.data?.error || err.message || 'Could not submit reward proof.'
        });
    }
};

export const getProviderActivity = async (req, res) => {
    try {
        const token = await requireMatchingKccSession(req);
        const response = await clientApi.getWalletTransactions(token, {
            page: req.query.page || 1,
            per_page: req.query.per_page || 50
        });
        res.json(normalizeProviderList(response));
    } catch (err) {
        res.status(walletProviderErrorStatus(err)).json({
            error: err.response?.data?.message || err.response?.data?.error || err.message || 'Could not load KCC activity.'
        });
    }
};

/**
 * Transfer coins and sync locally.
 */
export const transferCoins = async (req, res) => {
    try {
        const { to_handle, amount } = req.body;
        const { user } = req;
        const kccToken = String(req.headers['x-kcc-wallet-token'] || '').trim();
        const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();

        const normalizedRecipient = typeof to_handle === 'string' ? to_handle.trim() : '';
        const normalizedAmount = Number(amount);
        if (!normalizedRecipient || !Number.isFinite(normalizedAmount) || normalizedAmount <= 0 ||
            Math.abs(normalizedAmount * 100 - Math.round(normalizedAmount * 100)) > 1e-8) {
            return res.status(400).json({ error: 'A recipient handle and a positive amount with at most two decimal places are required.' });
        }
        if (!idempotencyKey || idempotencyKey.length > 128 || /\s/.test(idempotencyKey)) {
            return res.status(400).json({ error: 'A valid Idempotency-Key header is required.' });
        }

        const externalReference = `client-transfer:${idempotencyKey}`;
        const transferReason = `Transfer to ${normalizedRecipient}`;
        const { data: priorTransfer, error: lookupError } = await supabase
            .from('kcc_ledger')
            .select('*')
            .eq('user_id', user.id)
            .eq('external_reference', externalReference)
            .maybeSingle();
        if (lookupError) throw lookupError;
        if (priorTransfer) {
            if (Number(priorTransfer.amount) !== -normalizedAmount || priorTransfer.reason !== transferReason) {
                return res.status(409).json({ error: 'This Idempotency-Key was already used for a different transfer.' });
            }
            return res.json({ message: 'Transfer already recorded', local_record: priorTransfer, duplicate: true });
        }

        if (!kccToken) {
            return res.status(401).json({ error: 'KCC wallet login is required to transfer KCC.' });
        }

        const kccProfile = await clientApi.getKccUserInfo(kccToken);
        validateKccWalletSession(kccToken, kccProfile);
        await requireLinkedKccProfile(user.id, kccProfile);

        const externalTx = await clientApi.transferCoins(
            kccToken,
            normalizedRecipient,
            normalizedAmount,
            idempotencyKey
        );
        const transaction = externalTx?.data || externalTx || {};
        const providerStatus = String(transaction.status || '').toLowerCase();
        if (['failed', 'rejected', 'cancelled', 'canceled'].includes(providerStatus)) {
            return res.status(502).json({ error: 'BigK did not complete the transfer.', external_tx: externalTx });
        }
        const externalTransactionId = transaction.id || transaction.transaction_id || externalTx?.transaction_id || null;
        const localStatus = ['completed', 'confirmed', 'success', 'successful'].includes(providerStatus)
            ? 'confirmed'
            : 'pending';

        const { data, error } = await supabase
            .from('kcc_ledger')
            .insert({
                user_id: user.id,
                wallet_id: user.wallet_id || 0,
                type: 'transfer',
                amount: -Math.abs(normalizedAmount),
                reason: transferReason,
                external_transaction_id: externalTransactionId,
                external_reference: externalReference,
                status: localStatus
            })
            .select()
            .single();

        if (error?.code === '23505') {
            const { data: duplicate } = await supabase
                .from('kcc_ledger')
                .select('*')
                .eq('user_id', user.id)
                .eq('external_reference', externalReference)
                .maybeSingle();
            if (duplicate) {
                return res.json({ message: 'Transfer already recorded', local_record: duplicate, duplicate: true });
            }
        }
        if (error) throw error;
        res.json({ message: 'Transfer successful', local_record: data, external_tx: externalTx });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
