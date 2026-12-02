import { supabase } from '../../config/supabaseClient.js';
import { clientApi } from '../../services/clientApiService.js';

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

const requireMatchingKccSession = async (req) => {
    const token = String(req.headers['x-kcc-wallet-token'] || '').trim();
    if (!token) {
        const error = new Error('KCC wallet login is required.');
        error.status = 401;
        throw error;
    }
    const profile = await clientApi.getKccUserInfo(token);
    const kccEmail = String(profile?.email || profile?.user?.email || '').trim().toLowerCase();
    const appEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!kccEmail || !appEmail || kccEmail !== appEmail) {
        const error = new Error('The KCC wallet session does not match the signed-in account.');
        error.status = 403;
        throw error;
    }
    return token;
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
        const token = await requireMatchingKccSession(req);
        const response = await clientApi.getWalletTasks(token);
        res.json(normalizeProviderList(response, { dedupeByTaskType: true }));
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
        const kccEmail = String(kccProfile?.email || kccProfile?.user?.email || '').trim().toLowerCase();
        const appEmail = String(user.email || '').trim().toLowerCase();
        if (!kccEmail || !appEmail || kccEmail !== appEmail) {
            return res.status(403).json({ error: 'The KCC wallet session does not match the signed-in account.' });
        }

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
