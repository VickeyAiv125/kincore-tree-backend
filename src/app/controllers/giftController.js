import { GiftExchangeService, GIFT_STATUSES } from '../../services/giftExchangeService.js';
import { supabase } from '../../config/supabaseClient.js';
import { logActivity } from '../../utils/logger.js';
import { uploadPrivateFile, BUCKETS } from '../../config/storageClient.js';

/**
 * Setup / update gift-exchange settings on the event (legacy + new fields).
 * Prefer passing settings at create-event time.
 */
export const setupGiftExchange = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const { user } = req;
        const {
            budget,
            budget_min,
            budget_max,
            draw_date,
            gift_deadline,
            exclude_same_household,
            notes,
            anonymous_mode,
            gift_budget_min,
            gift_budget_max,
            delivery_mode,
            allow_redraw,
            kcc_budget
        } = req.body;

        const { data: event, error: eError } = await supabase
            .from('events')
            .select('*')
            .eq('id', eventId)
            .single();

        if (eError || !event) return res.status(404).json({ error: 'Event not found' });
        if (event.creator_id !== user.id) {
            return res.status(403).json({ error: 'Only event creator can setup gift exchange' });
        }

        let budgetLabel = budget || null;
        const rawMin = gift_budget_min ?? budget_min;
        const rawMax = gift_budget_max ?? budget_max;
        const numericMin = rawMin == null || rawMin === '' ? null : Number(rawMin);
        const numericMax = rawMax == null || rawMax === '' ? null : Number(rawMax);
        const numericKcc = kcc_budget == null || kcc_budget === '' ? null : Number(kcc_budget);
        if ([numericMin, numericMax, numericKcc].some((value) => value != null && (!Number.isFinite(value) || value < 0))
            || (numericMin != null && numericMax != null && numericMin > numericMax)) {
            return res.status(400).json({ error: 'Enter a valid gift budget range and KCC budget.' });
        }
        if (delivery_mode && !['online', 'mail', 'digital'].includes(delivery_mode)) {
            return res.status(400).json({ error: 'Delivery mode must be online, mail or digital.' });
        }
        if (!budgetLabel && (rawMin != null || rawMax != null)) {
            budgetLabel = `$${rawMin || 0} - $${rawMax || 0}`;
        }

        const patch = {
            include_gift_exchange: true,
            budget: budgetLabel,
            draw_date: draw_date || null,
            gift_deadline: gift_deadline || null,
            exclude_same_household: exclude_same_household === true || exclude_same_household === 'true'
        };
        if (gift_budget_min !== undefined || budget_min !== undefined) patch.gift_budget_min = numericMin;
        if (gift_budget_max !== undefined || budget_max !== undefined) patch.gift_budget_max = numericMax;
        if (Object.prototype.hasOwnProperty.call(req.body, 'delivery_mode')) patch.delivery_mode = delivery_mode || null;
        if (Object.prototype.hasOwnProperty.call(req.body, 'allow_redraw')) patch.gift_allow_redraw = allow_redraw === true || allow_redraw === 'true';
        if (Object.prototype.hasOwnProperty.call(req.body, 'kcc_budget')) patch.gift_kcc_budget = numericKcc;

        const { data: updated, error } = await supabase
            .from('events')
            .update(patch)
            .eq('id', eventId)
            .select()
            .single();

        if (error) throw error;

        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId,
            actor_user_id: user.id,
            action: 'gift_exchange_settings_updated',
            details: {
                delivery_mode: delivery_mode || null,
                allow_redraw: allow_redraw === true || allow_redraw === 'true'
            }
        });

        // Keep legacy secret_santa_exchanges in sync when that table exists
        try {
            await supabase.from('secret_santa_exchanges').upsert({
                event_id: eventId,
                budget_min: numericMin ?? rawMin ?? 0,
                budget_max: numericMax ?? rawMax ?? 0,
                gift_deadline: gift_deadline || null,
                notes: notes || null,
                anonymous_mode: anonymous_mode !== false
            }, { onConflict: 'event_id' });
        } catch (_) { /* optional legacy table */ }

        res.status(200).json(updated);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST /events/:id/gift-exchange/join
 * Body: { preferences }
 */
export const joinGiftExchange = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const { preferences } = req.body || {};
        const data = await GiftExchangeService.join({
            eventId,
            userId: req.user.id,
            preferences
        });

        // logActivity is fire-and-forget (returns undefined) — do not .catch() it
        logActivity(
            req.user.id,
            'JOIN_GIFT_EXCHANGE',
            'events',
            eventId,
            req.ip,
            {}
        );

        res.status(201).json({
            message: 'Joined gift exchange successfully',
            participant: data
        });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET /events/:id/gift-exchange/participants
 * Names and avatars for fortune-wheel slices, in stable index order.
 */
export const getGiftParticipants = async (req, res) => {
    try {
        const data = await GiftExchangeService.getWheelParticipants({
            eventId: req.params.id,
            userId: req.user.id
        });
        res.json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST /events/:id/gift-exchange/winner
 * Body: { "redraw": false }
 * Picks one winner and returns winner_index so the wheel lands on that slice.
 */
export const spinGiftWheel = async (req, res) => {
    try {
        const redraw = req.body?.redraw === true || req.body?.redraw === 'true';
        const data = await GiftExchangeService.drawWheelWinner({
            eventId: req.params.id,
            userId: req.user.id,
            redraw
        });
        res.json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST /events/:id/gift-exchange/draw
 */
export const runDrawing = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const result = await GiftExchangeService.draw({
            eventId,
            actorId: req.user.id,
            redraw: req.body?.redraw === true || req.body?.redraw === 'true'
        });
        res.json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const getGiftInvite = async (req, res) => {
    try {
        const code = await GiftExchangeService.getOrCreateInviteCode(req.params.id, req.user.id);
        res.json({ code, invite_link: `kincore://gift-exchange/join?code=${encodeURIComponent(code)}` });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const joinGiftExchangeByCode = async (req, res) => {
    try {
        const participant = await GiftExchangeService.joinByInviteCode({
            code: req.params.code,
            userId: req.user.id,
            preferences: req.body?.preferences
        });
        res.status(201).json({ message: 'Joined gift exchange successfully', participant });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const updateGiftProof = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Choose an image proof to upload.' });
        if (!req.file.mimetype?.startsWith('image/')) return res.status(400).json({ error: 'Gift proof must be an image.' });
        if (req.file.size > 10 * 1024 * 1024) return res.status(413).json({ error: 'Gift proof image must be 10 MB or smaller.' });
        await GiftExchangeService.assertGiftProofEligible({ eventId: req.params.id, userId: req.user.id });
        const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        const proofPath = `${req.params.id}/${req.user.id}/${Date.now()}-${safeName}`;
        await uploadPrivateFile(BUCKETS.GIFT_PROOFS, proofPath, req.file.buffer, req.file.mimetype);
        const proof = await GiftExchangeService.updateGiftProof({
            eventId: req.params.id, userId: req.user.id, proofPath
        });
        res.json({
            gift_status: proof.gift_status,
            gift_proof_uploaded: Boolean(proof.gift_proof_url),
            gift_proof_uploaded_at: proof.gift_proof_uploaded_at
        });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const listGiftRelayMessages = async (req, res) => {
    try {
        res.json({ messages: await GiftExchangeService.listRelayMessages({ eventId: req.params.id, userId: req.user.id }) });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const sendGiftRelayMessage = async (req, res) => {
    try {
        const data = await GiftExchangeService.sendRelayMessage({
            eventId: req.params.id, userId: req.user.id, message: req.body?.message,
            recipientUserId: req.body?.recipient_user_id,
            partnerType: req.body?.partner_type || 'recipient'
        });
        res.status(201).json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET /events/:id/gift-exchange/my-recipient
 * (also served as /my-pairing for backward compatibility)
 */
export const getMyRecipient = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const data = await GiftExchangeService.getMyRecipient({
            eventId,
            userId: req.user.id
        });
        res.json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/** @deprecated alias — prefer getMyRecipient */
export const getMyPairing = getMyRecipient;

/**
 * PATCH /events/:id/gift-exchange/status
 * Body: { status: 'Delivered', trigger_feed_summary: true }
 */
export const updateGiftStatus = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const { status, trigger_feed_summary } = req.body || {};
        const data = await GiftExchangeService.updateGiftStatus({
            eventId,
            userId: req.user.id,
            status,
            triggerFeedSummary: trigger_feed_summary
        });
        const { feed_post, ...participant } = data;
        res.json({
            message: 'Gift status updated',
            gift_status: participant.gift_status,
            participant,
            feed_post: feed_post || null,
            feed_summary_triggered: Boolean(feed_post),
            valid_statuses: GIFT_STATUSES
        });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * Legacy wishlist endpoint — maps to preferences on join row.
 */
export const updateWishlist = async (req, res) => {
    try {
        const { id: eventId } = req.params;
        const { wishlist_text, preferences } = req.body || {};
        const text = preferences ?? wishlist_text ?? '';
        const data = await GiftExchangeService.join({
            eventId,
            userId: req.user.id,
            preferences: text
        });
        res.json({ message: 'Wishlist updated', content: data.preferences });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};
