import { supabase } from '../config/supabaseClient.js';
import { createNotification } from '../shared/controllers/notificationController.js';
import { randomBytes } from 'node:crypto';

export const GIFT_STATUSES = ['Not Started', 'Purchased', 'Shipped', 'Delivered'];

const toBool = (value) => value === true || value === 'true' || value === '1' || value === 1;

const getInviteMethods = (event) => {
    const methods = event.invite_methods;
    if (typeof methods !== 'string') return methods || {};
    try { return JSON.parse(methods) || {}; } catch { return {}; }
};

const hasWheelResult = (event) => Boolean(getInviteMethods(event).gift_wheel?.winner_user_id);

// Older wheel spins set the same flag as the pairing draw. Preserve a completed
// draw when pairing records exist and let the admin run a draw for wheel-only events.
const completedLegacyDrawIds = async (events) => {
    const ids = events.filter((event) => event.gift_draw_completed && hasWheelResult(event))
        .map((event) => event.id);
    if (!ids.length) return new Set();

    const { data, error } = await supabase
        .from('gift_exchange_participants')
        .select('event_id, user_id, recipient_id')
        .in('event_id', ids)
        .not('recipient_id', 'is', null);
    if (error) throw error;
    return new Set((data || []).filter((row) => row.user_id !== row.recipient_id)
        .map((row) => row.event_id));
};

const isPairingDrawCompleted = async (event) => {
    if (!event.gift_draw_completed) return false;
    if (!hasWheelResult(event)) return true;
    return (await completedLegacyDrawIds([event])).has(event.id);
};

const getGiftSignupCutoff = (event) => {
    const timestamp = (value) => {
        const parsed = value ? new Date(value).getTime() : Number.NaN;
        return Number.isFinite(parsed) ? parsed : null;
    };
    const configuredCutoffs = [
        timestamp(event.join_deadline),
        timestamp(event.rsvp_deadline),
        timestamp(event.draw_date)
    ].filter((value) => value != null);
    const eventStart = timestamp(event.start_date);
    const eventEnd = timestamp(event.end_date) ?? eventStart;

    // Explicit signup/draw deadlines take precedence, but the event end is
    // always a hard upper bound. If none were configured, close at event start.
    const cutoffs = configuredCutoffs.length
        ? [...configuredCutoffs, ...(eventEnd == null ? [] : [eventEnd])]
        : [eventStart ?? eventEnd].filter((value) => value != null);
    return cutoffs.length ? Math.min(...cutoffs) : null;
};

const fisherYates = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
};

/**
 * Build userId -> householdKey map using spouse links in the family space.
 * Users with no person/spouse stay in their own singleton household.
 */
export const buildHouseholdMap = async (familySpaceId, userIds) => {
    const map = new Map();
    userIds.forEach((id) => map.set(id, id));
    if (!familySpaceId || !userIds.length) return map;

    const { data: persons } = await supabase
        .from('persons')
        .select('id, claimed_by')
        .eq('family_space_id', familySpaceId)
        .in('claimed_by', userIds);

    const personToUser = new Map();
    (persons || []).forEach((p) => {
        if (p.claimed_by) personToUser.set(p.id, p.claimed_by);
    });
    const personIds = [...personToUser.keys()];
    if (!personIds.length) return map;

    const { data: spouses } = await supabase
        .from('person_relations')
        .select('person_id_1, person_id_2')
        .eq('relation_type', 'spouse')
        .or(
            `person_id_1.in.(${personIds.join(',')}),person_id_2.in.(${personIds.join(',')})`
        );

    const parent = new Map();
    const find = (x) => {
        if (!parent.has(x)) parent.set(x, x);
        if (parent.get(x) !== x) parent.set(x, find(parent.get(x)));
        return parent.get(x);
    };
    const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(ra, rb);
    };

    userIds.forEach((id) => find(id));

    (spouses || []).forEach((rel) => {
        const u1 = personToUser.get(rel.person_id_1);
        const u2 = personToUser.get(rel.person_id_2);
        if (u1 && u2 && userIds.includes(u1) && userIds.includes(u2)) {
            union(u1, u2);
        }
    });

    userIds.forEach((id) => map.set(id, find(id)));
    return map;
};

/**
 * Closed-loop derangement: A→B→C→A. No self-assignments.
 * Optionally forbid same-household pairs. Retries with reshuffles.
 */
export const createGiftDerangement = (userIds, householdMap = null, maxAttempts = 200) => {
    if (userIds.length < 2) {
        throw new Error('At least 2 participants are required for the gift draw');
    }

    const sameHousehold = (a, b) => {
        if (!householdMap) return false;
        return householdMap.get(a) === householdMap.get(b);
    };

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const shuffled = fisherYates(userIds);
        const pairs = [];
        let valid = true;

        for (let i = 0; i < shuffled.length; i += 1) {
            const giverId = shuffled[i];
            const recipientId = shuffled[(i + 1) % shuffled.length];
            if (giverId === recipientId) {
                valid = false;
                break;
            }
            if (sameHousehold(giverId, recipientId)) {
                valid = false;
                break;
            }
            pairs.push({ user_id: giverId, recipient_id: recipientId });
        }

        if (valid) return pairs;
    }

    throw new Error(
        householdMap
            ? 'Could not produce a valid draw with household exclusions. Add more participants or disable exclude_same_household.'
            : 'Could not produce a valid gift draw. Please try again.'
    );
};

const DECLINED_RSVP = new Set(['declined', 'not_going', 'no', 'cancelled', 'canceled']);

const addIds = (set, rows, key = 'user_id') => {
    (rows || []).forEach((row) => {
        if (row?.[key]) set.add(row[key]);
    });
};

/**
 * People who can be drawn: gift-exchange rows, event RSVPs / invites,
 * then family members when nobody was enrolled through the join API.
 */
const resolveDrawUserIds = async (event) => {
    const ids = new Set();
    const declined = new Set();

    const { data: giftRows, error: giftErr } = await supabase
        .from('gift_exchange_participants')
        .select('user_id')
        .eq('event_id', event.id);
    if (giftErr) throw giftErr;
    addIds(ids, giftRows);

    const { data: rsvps, error: rsvpErr } = await supabase
        .from('event_rsvps')
        .select('user_id, status')
        .eq('event_id', event.id);
    if (rsvpErr) throw rsvpErr;
    (rsvps || []).forEach((row) => {
        if (!row.user_id) return;
        const status = String(row.status || '').toLowerCase();
        if (DECLINED_RSVP.has(status)) declined.add(row.user_id);
        else ids.add(row.user_id);
    });

    const invited = String(event.description || '').match(/<!--INVITED_PERSONS:([^>]*)-->/);
    const personIds = invited?.[1]
        ? invited[1].split(',').map((id) => id.trim()).filter(Boolean)
        : [];
    if (personIds.length) {
        const { data: persons } = await supabase
            .from('persons')
            .select('claimed_by')
            .in('id', personIds);
        addIds(ids, persons, 'claimed_by');
    }

    declined.forEach((id) => ids.delete(id));
    if (ids.size >= 2) return [...ids];

    if (ids.size === 0 && event.family_space_id) {
        const { data: members } = await supabase
            .from('family_memberships')
            .select('user_id, status')
            .eq('family_space_id', event.family_space_id);
        (members || []).forEach((row) => {
            const status = String(row.status || 'active').toLowerCase();
            if (row.user_id && !['removed', 'inactive', 'banned', 'left'].includes(status)) {
                ids.add(row.user_id);
            }
        });

        if (ids.size < 2) {
            const { data: claimed } = await supabase
                .from('persons')
                .select('claimed_by')
                .eq('family_space_id', event.family_space_id)
                .not('claimed_by', 'is', null);
            addIds(ids, claimed, 'claimed_by');
        }
    }

    declined.forEach((id) => ids.delete(id));
    return [...ids];
};

export const GiftExchangeService = {
    async getEventOrThrow(eventId) {
        const { data: event, error } = await supabase
            .from('events')
            .select('*')
            .eq('id', eventId)
            .single();
        if (error || !event) {
            const err = new Error('Event not found');
            err.status = 404;
            throw err;
        }
        return event;
    },

    async assertGiftExchangeEnabled(event) {
        if (!event.include_gift_exchange) {
            const err = new Error('Gift exchange is not enabled for this event');
            err.status = 400;
            throw err;
        }
    },

    async getOrCreateInviteCode(eventId, actorId) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);
        if (actorId !== event.creator_id) {
            const { data: membership } = await supabase.from('family_memberships')
                .select('role').eq('family_space_id', event.family_space_id)
                .eq('user_id', actorId).maybeSingle();
            if (!['owner', 'admin', 'family-admin', 'co-admin'].includes(String(membership?.role || '').toLowerCase())) {
                const err = new Error('Only event or family admins can create an invite link');
                err.status = 403;
                throw err;
            }
        }
        if (event.gift_invite_code) return event.gift_invite_code;

        // Retry on the very unlikely unique collision; never rotate an existing code.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const code = randomBytes(9).toString('base64url');
            const { data, error } = await supabase.from('events')
                .update({ gift_invite_code: code }).eq('id', eventId)
                .is('gift_invite_code', null).select('gift_invite_code').maybeSingle();
            if (!error && data?.gift_invite_code) return data.gift_invite_code;
            if (error && !/duplicate key|unique/i.test(error.message || '')) throw error;
            const latest = await this.getEventOrThrow(eventId);
            if (latest.gift_invite_code) return latest.gift_invite_code;
        }
        const err = new Error('Could not create an invite code. Please try again.');
        err.status = 500;
        throw err;
    },

    async joinByInviteCode({ code, userId, preferences }) {
        const { data: event, error } = await supabase.from('events')
            .select('id').eq('gift_invite_code', String(code || '').trim()).maybeSingle();
        if (error) throw error;
        if (!event) {
            const err = new Error('Gift exchange invite link is invalid or expired');
            err.status = 404;
            throw err;
        }
        return this.join({ eventId: event.id, userId, preferences });
    },

    async join({ eventId, userId, preferences }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);

        const signupCutoff = getGiftSignupCutoff(event);
        if (signupCutoff != null && Date.now() >= signupCutoff) {
            const err = new Error('Sign-up for this gift exchange has closed');
            err.status = 409;
            throw err;
        }

        if (await isPairingDrawCompleted(event)) {
            const err = new Error('Gift draw already completed. Joining is closed.');
            err.status = 400;
            throw err;
        }

        const { data, error } = await supabase
            .from('gift_exchange_participants')
            .upsert(
                {
                    event_id: eventId,
                    user_id: userId,
                    preferences: preferences != null ? String(preferences) : null,
                    gift_status: 'Not Started',
                    updated_at: new Date().toISOString()
                },
                { onConflict: 'event_id,user_id' }
            )
            .select()
            .single();

        if (error) throw error;
        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId, actor_user_id: userId, action: 'participant_joined', details: {}
        });
        return data;
    },

    async draw({ eventId, actorId, redraw = false }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);

        const isAdmin = actorId && (
            event.creator_id === actorId
        );
        // Also allow family admins via memberships
        let isFamilyAdmin = false;
        if (actorId && event.family_space_id) {
            const { data: mem } = await supabase
                .from('family_memberships')
                .select('role')
                .eq('family_space_id', event.family_space_id)
                .eq('user_id', actorId)
                .maybeSingle();
            const role = String(mem?.role || '').toLowerCase();
            isFamilyAdmin = ['owner', 'admin', 'family-admin', 'co-admin'].includes(role);
        }

        if (actorId && !isAdmin && !isFamilyAdmin) {
            const err = new Error('Only the event admin can run the gift draw');
            err.status = 403;
            throw err;
        }

        const alreadyDrawn = await isPairingDrawCompleted(event);
        if (alreadyDrawn && !redraw) {
            const err = new Error('Drawing already completed for this event');
            err.status = 400;
            throw err;
        }
        if (alreadyDrawn && !toBool(event.gift_allow_redraw)) {
            const err = new Error('Redrawing is disabled for this gift exchange');
            err.status = 403;
            throw err;
        }

        const userIds = await resolveDrawUserIds(event);
        if (userIds.length < 2) {
            const err = new Error('At least 2 participants must join before the draw');
            err.status = 400;
            throw err;
        }

        const enrolled = userIds.map((user_id) => ({
            event_id: eventId,
            user_id,
            gift_status: 'Not Started',
            updated_at: new Date().toISOString()
        }));
        const { error: enrollErr } = await supabase
            .from('gift_exchange_participants')
            .upsert(enrolled, { onConflict: 'event_id,user_id', ignoreDuplicates: true });
        if (enrollErr) throw enrollErr;
        let householdMap = null;
        if (event.exclude_same_household) {
            householdMap = await buildHouseholdMap(event.family_space_id, userIds);
        }

        const pairs = createGiftDerangement(userIds, householdMap);

        for (const pair of pairs) {
            const { error: uErr } = await supabase
                .from('gift_exchange_participants')
                .update({
                    recipient_id: pair.recipient_id,
                    updated_at: new Date().toISOString()
                })
                .eq('event_id', eventId)
                .eq('user_id', pair.user_id);
            if (uErr) throw uErr;
        }

        if (alreadyDrawn) {
            // A redraw intentionally resets progress/proof because the recipient changed.
            const { error: resetError } = await supabase.from('gift_exchange_participants')
                .update({ gift_status: 'Not Started', gift_proof_url: null, gift_proof_uploaded_at: null })
                .eq('event_id', eventId);
            if (resetError) throw resetError;
        }

        const { error: eErr } = await supabase
            .from('events')
            .update({ gift_draw_completed: true })
            .eq('id', eventId);
        if (eErr) throw eErr;

        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId,
            actor_user_id: actorId || null,
            action: alreadyDrawn ? 'pairing_redrawn' : 'pairing_drawn',
            details: { total_pairs: pairs.length }
        });

        for (const userId of userIds) {
            try {
                await createNotification({
                    user_id: userId,
                    type: 'GIFT_DRAWN',
                    title: 'Gift exchange draw complete!',
                    message: `The gift draw for "${event.title}" is ready. Check who you are gifting.`,
                    metadata: { event_id: eventId }
                });
            } catch (_) { /* non-blocking */ }
        }

        return {
            message: 'Drawing completed successfully',
            total_pairs: pairs.length,
            isDrawCompleted: true
        };
    },

    async getMyRecipient({ eventId, userId }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);

        if (!(await isPairingDrawCompleted(event))) {
            const err = new Error('Gift draw has not been completed yet');
            err.status = 404;
            throw err;
        }

        const { data: row, error } = await supabase
            .from('gift_exchange_participants')
            .select(`
                gift_status,
                preferences,
                gift_proof_url,
                recipient:users!gift_exchange_participants_recipient_id_fkey(
                    id, first_name, last_name, avatar_url
                )
            `)
            .eq('event_id', eventId)
            .eq('user_id', userId)
            .maybeSingle();

        if (error) throw error;
        if (!row?.recipient || row.recipient.id === userId) {
            const err = new Error('No recipient assignment found for you in this exchange');
            err.status = 404;
            throw err;
        }

        // Recipient's wishlist/preferences (what they wrote when joining)
        const { data: recipientPrefs } = await supabase
            .from('gift_exchange_participants')
            .select('preferences')
            .eq('event_id', eventId)
            .eq('user_id', row.recipient.id)
            .maybeSingle();

        const eventEndValue = event.end_date || event.start_date;
        const eventEndTime = eventEndValue
            ? new Date(eventEndValue).getTime()
            : Number.NaN;
        const eventEnded = Number.isFinite(eventEndTime) && eventEndTime <= Date.now();
        const inviteMethods = getInviteMethods(event);
        const keepGiversSecretValue = event.keep_givers_secret
            ?? inviteMethods.keep_givers_secret
            ?? inviteMethods.anonymous_mode;
        // The PRD defaults to anonymous until the event ends. A family may
        // explicitly disable anonymity and reveal the giver after the draw.
        const keepGiversSecret = keepGiversSecretValue == null
            ? true
            : toBool(keepGiversSecretValue);
        let giftGiver = null;

        if (!keepGiversSecret || eventEnded) {
            const { data: giverAssignment, error: giverAssignmentError } = await supabase
                .from('gift_exchange_participants')
                .select('user_id')
                .eq('event_id', eventId)
                .eq('recipient_id', userId)
                .neq('user_id', userId)
                .limit(1)
                .maybeSingle();

            if (giverAssignmentError) throw giverAssignmentError;
            if (giverAssignment?.user_id) {
                const { data: giver, error: giverError } = await supabase
                    .from('users')
                    .select('id, first_name, last_name, avatar_url')
                    .eq('id', giverAssignment.user_id)
                    .maybeSingle();

                if (giverError) throw giverError;
                if (giver) giftGiver = giver;
            }
        }

        const r = row.recipient;
        return {
            recipient_id: r.id,
            recipient_name: `${r.first_name || ''} ${r.last_name || ''}`.trim() || 'Member',
            recipient_avatar: r.avatar_url || null,
            preferences: recipientPrefs?.preferences || null,
            gift_status: row.gift_status || 'Not Started',
            gift_proof_uploaded: Boolean(row.gift_proof_url),
            gift_giver_name: giftGiver
                ? `${giftGiver.first_name || ''} ${giftGiver.last_name || ''}`.trim() || 'Family member'
                : null,
            gift_giver_avatar: giftGiver?.avatar_url || null
        };
    },

    async updateGiftStatus({ eventId, userId, status, triggerFeedSummary = false }) {
        const normalized = String(status || '').trim();
        if (!GIFT_STATUSES.includes(normalized)) {
            const err = new Error(`Invalid status. Valid: ${GIFT_STATUSES.join(', ')}`);
            err.status = 400;
            throw err;
        }

        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);

        if (!(await isPairingDrawCompleted(event))) {
            const err = new Error('Gift draw has not been completed yet');
            err.status = 400;
            throw err;
        }

        const { data, error } = await supabase
            .from('gift_exchange_participants')
            .update({
                gift_status: normalized,
                updated_at: new Date().toISOString()
            })
            .eq('event_id', eventId)
            .eq('user_id', userId)
            .neq('recipient_id', userId)
            .select('id, event_id, user_id, recipient_id, gift_status, preferences')
            .maybeSingle();

        if (error) throw error;
        if (!data) {
            const err = new Error('No active gift assignment found for you');
            err.status = 404;
            throw err;
        }

        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId,
            actor_user_id: userId,
            action: 'gift_status_updated',
            details: { status: normalized }
        });

        let feed_post = null;
        const shouldPostSummary = toBool(triggerFeedSummary) && normalized === 'Delivered';
        if (shouldPostSummary) {
            feed_post = await this.createDeliveryFeedSummary({
                event,
                giverId: userId,
                recipientId: data.recipient_id
            });
        }

        return { ...data, feed_post };
    },

    async updateGiftProof({ eventId, userId, proofPath }) {
        const path = String(proofPath || '').trim();
        if (!path.startsWith(`${eventId}/${userId}/`) || path.length > 512) {
            const err = new Error('Invalid gift proof storage path');
            err.status = 400;
            throw err;
        }
        const { data, error } = await supabase.from('gift_exchange_participants')
            .update({ gift_proof_url: path, gift_proof_uploaded_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('event_id', eventId).eq('user_id', userId)
            .not('recipient_id', 'is', null)
            .select('gift_status, gift_proof_url, gift_proof_uploaded_at').maybeSingle();
        if (error) throw error;
        if (!data) {
            const err = new Error('You need an active gift assignment before uploading proof');
            err.status = 404;
            throw err;
        }
        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId, actor_user_id: userId, action: 'gift_proof_uploaded', details: {}
        });
        return data;
    },

    async assertGiftProofEligible({ eventId, userId }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);
        if (!(await isPairingDrawCompleted(event))) {
            const err = new Error('Gift proof is available after the draw');
            err.status = 409;
            throw err;
        }
        const { data, error } = await supabase.from('gift_exchange_participants')
            .select('recipient_id').eq('event_id', eventId).eq('user_id', userId).maybeSingle();
        if (error) throw error;
        if (!data?.recipient_id || data.recipient_id === userId) {
            const err = new Error('You need an active gift assignment before uploading proof');
            err.status = 404;
            throw err;
        }
    },

    async getRelayPartners(eventId, userId) {
        const { data: own, error } = await supabase.from('gift_exchange_participants')
            .select('user_id, recipient_id').eq('event_id', eventId).eq('user_id', userId).maybeSingle();
        if (error) throw error;
        if (!own?.recipient_id) {
            const err = new Error('Relayed messaging is available after the gift draw');
            err.status = 409;
            throw err;
        }
        const { data: giver, error: giverError } = await supabase.from('gift_exchange_participants')
            .select('user_id').eq('event_id', eventId).eq('recipient_id', userId).maybeSingle();
        if (giverError) throw giverError;
        return new Set([own.recipient_id, ...(giver?.user_id ? [giver.user_id] : [])]);
    },

    async listRelayMessages({ eventId, userId }) {
        const partners = await this.getRelayPartners(eventId, userId);
        const { data: ownAssignment, error: ownError } = await supabase.from('gift_exchange_participants')
            .select('recipient_id').eq('event_id', eventId).eq('user_id', userId).maybeSingle();
        if (ownError) throw ownError;
        const { data: giverAssignment, error: giverError } = await supabase.from('gift_exchange_participants')
            .select('user_id').eq('event_id', eventId).eq('recipient_id', userId).maybeSingle();
        if (giverError) throw giverError;
        const { data, error } = await supabase.from('gift_exchange_messages')
            .select('id, sender_user_id, recipient_user_id, message, created_at')
            .eq('event_id', eventId)
            .order('created_at', { ascending: true })
            .limit(500);
        if (error) throw error;
        return (data || []).filter((row) =>
            (row.sender_user_id === userId && partners.has(row.recipient_user_id))
            || (row.recipient_user_id === userId && partners.has(row.sender_user_id))
        ).map((row) => {
            const otherUserId = row.sender_user_id === userId ? row.recipient_user_id : row.sender_user_id;
            return {
                id: row.id,
                message: row.message,
                created_at: row.created_at,
                direction: row.sender_user_id === userId ? 'sent' : 'received',
                partner_type: otherUserId === ownAssignment?.recipient_id
                    ? 'recipient'
                    : (otherUserId === giverAssignment?.user_id ? 'giver' : 'recipient')
            };
        });
    },

    async sendRelayMessage({ eventId, userId, message, recipientUserId, partnerType = 'recipient' }) {
        const text = String(message || '').trim();
        if (!text || text.length > 2000) {
            const err = new Error('Message must be between 1 and 2000 characters');
            err.status = 400;
            throw err;
        }
        const partners = await this.getRelayPartners(eventId, userId);
        let targetId = recipientUserId || [...partners][0];
        if (!recipientUserId && partnerType === 'giver') {
            const { data: giver, error: giverError } = await supabase.from('gift_exchange_participants')
                .select('user_id').eq('event_id', eventId).eq('recipient_id', userId).maybeSingle();
            if (giverError) throw giverError;
            targetId = giver?.user_id;
        }
        if (!partners.has(targetId)) {
            const err = new Error('Messages can only be relayed to your assigned gift partner');
            err.status = 403;
            throw err;
        }
        const { data, error } = await supabase.from('gift_exchange_messages').insert({
            event_id: eventId, sender_user_id: userId, recipient_user_id: targetId, message: text
        }).select('id, message, created_at').single();
        if (error) throw error;
        await supabase.from('gift_exchange_audit_log').insert({
            event_id: eventId, actor_user_id: userId, action: 'relay_message_sent', details: {}
        });
        return { ...data, direction: 'sent' };
    },

    /**
     * Create a family feed post summarizing a completed gift delivery.
     */
    async createDeliveryFeedSummary({ event, giverId, recipientId }) {
        if (!event?.family_space_id) return null;

        const ids = [giverId, recipientId].filter(Boolean);
        const { data: users } = await supabase
            .from('users')
            .select('id, first_name, last_name')
            .in('id', ids);

        const nameOf = (id) => {
            const u = (users || []).find((row) => row.id === id);
            if (!u) return 'A family member';
            return `${u.first_name || ''} ${u.last_name || ''}`.trim() || 'A family member';
        };

        const giverName = nameOf(giverId);
        const recipientName = recipientId ? nameOf(recipientId) : 'their recipient';
        const title = event.title || 'Gift Exchange';
        const content = [
            `🎁 Gift delivered for "${title}"!`,
            `${giverName} has delivered their gift exchange present to ${recipientName}.`,
            event.participation_scope
                ? `Participation scope: ${event.participation_scope}.`
                : null
        ].filter(Boolean).join('\n');

        const { data: post, error } = await supabase
            .from('posts')
            .insert({
                user_id: giverId,
                family_space_id: event.family_space_id,
                content,
                post_type: 'text',
                media_urls: null,
                tagged_users: recipientId ? [recipientId] : null,
                visibility: 'family',
                comment_permission: 'friends'
            })
            .select('id, family_space_id, content, post_type, visibility, created_at')
            .single();

        if (error) {
            console.error('[GiftExchange] feed summary post failed:', error.message);
            return null;
        }

        try {
            const { dispatchNotification } = await import('./notificationService.js');
            dispatchNotification(
                event.family_space_id,
                'Gift delivered',
                `Gift delivered for ${title}`,
                content.slice(0, 140)
            ).catch(() => {});
        } catch (_) { /* non-blocking */ }

        return post;
    },

    /**
     * Enrich gift-exchange events with hasJoinedGiftExchange + isDrawCompleted.
     */
    async enrichGiftFlags(events, userId) {
        if (!events?.length) return events || [];

        const giftEvents = events.filter((e) => e.include_gift_exchange);
        if (!giftEvents.length) return events;

        const ids = giftEvents.map((e) => e.id);
        const [legacyDrawIds, joinedResult, rsvpResult] = await Promise.all([
            completedLegacyDrawIds(giftEvents),
            userId
                ? supabase.from('gift_exchange_participants')
                    .select('event_id')
                    .eq('user_id', userId)
                    .in('event_id', ids)
                : Promise.resolve({ data: [], error: null }),
            userId
                ? supabase.from('event_rsvps')
                    .select('event_id, status')
                    .eq('user_id', userId)
                    .in('event_id', ids)
                : Promise.resolve({ data: [], error: null })
        ]);

        // Do not silently tell the app that the user has not joined when the
        // membership read failed. Surface the data/API problem instead.
        if (joinedResult.error) throw joinedResult.error;
        if (rsvpResult.error) throw rsvpResult.error;

        const joinedSet = new Set((joinedResult.data || []).map((row) => row.event_id));
        for (const rsvp of rsvpResult.data || []) {
            const status = String(rsvp.status || '').trim().toLowerCase();
            if (['going', 'accepted', 'joined', 'yes', 'attending'].includes(status)) {
                joinedSet.add(rsvp.event_id);
            }
        }

        return events.map((e) => {
            if (!e.include_gift_exchange) return e;
            const completed = Boolean(e.gift_draw_completed)
                && (!hasWheelResult(e) || legacyDrawIds.has(e.id));
            return {
                ...e,
                ...(userId ? { hasJoinedGiftExchange: joinedSet.has(e.id) } : {}),
                gift_draw_completed: completed,
                isDrawCompleted: completed
            };
        });
    },

    async assertWheelAccess(event, userId) {
        if (!userId) {
            const err = new Error('Sign in to view this gift exchange');
            err.status = 401;
            throw err;
        }
        if (event.creator_id === userId) return;
        if (event.family_space_id) {
            const { data: mem } = await supabase
                .from('family_memberships')
                .select('role')
                .eq('family_space_id', event.family_space_id)
                .eq('user_id', userId)
                .maybeSingle();
            if (mem) return;
        }
        const { data: joined } = await supabase
            .from('gift_exchange_participants')
            .select('user_id')
            .eq('event_id', event.id)
            .eq('user_id', userId)
            .maybeSingle();
        if (joined) return;
        const err = new Error('You do not have access to this gift exchange');
        err.status = 403;
        throw err;
    },

    async assertWheelAdmin(event, userId) {
        if (event.creator_id === userId) return;
        if (event.family_space_id && userId) {
            const { data: mem } = await supabase
                .from('family_memberships')
                .select('role')
                .eq('family_space_id', event.family_space_id)
                .eq('user_id', userId)
                .maybeSingle();
            const role = String(mem?.role || '').toLowerCase();
            if (['owner', 'admin', 'family-admin', 'co-admin'].includes(role)) return;
        }
        const err = new Error('Only the event admin can redraw the wheel');
        err.status = 403;
        throw err;
    },

    /**
     * Stable wheel slices: people who joined, in join order.
     * If fewer than 2 joined, use the same people the gift draw would include.
     */
    async listWheelParticipants(event) {
        const { data: rows, error } = await supabase
            .from('gift_exchange_participants')
            .select('user_id, created_at')
            .eq('event_id', event.id)
            .order('created_at', { ascending: true })
            .order('user_id', { ascending: true });
        if (error) throw error;

        let userIds = [...new Set((rows || []).map((row) => row.user_id).filter(Boolean))];
        if (userIds.length < 2) {
            userIds = await resolveDrawUserIds(event);
            userIds.sort();
        }
        if (!userIds.length) {
            return [];
        }

        const { data: users, error: userErr } = await supabase
            .from('users')
            .select('id, first_name, last_name, avatar_url')
            .in('id', userIds);
        if (userErr) throw userErr;

        const byId = new Map((users || []).map((user) => [user.id, user]));
        return userIds.map((userId, index) => {
            const user = byId.get(userId) || { id: userId };
            const name = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Member';
            return {
                index,
                user_id: userId,
                name,
                first_name: user.first_name || '',
                last_name: user.last_name || '',
                avatar_url: user.avatar_url || null
            };
        });
    },

    async getWheelParticipants({ eventId, userId }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);
        await this.assertWheelAccess(event, userId);
        const participants = await this.listWheelParticipants(event);
        return {
            event_id: event.id,
            count: participants.length,
            participants
        };
    },

    async drawWheelWinner({ eventId, userId, redraw = false }) {
        const event = await this.getEventOrThrow(eventId);
        await this.assertGiftExchangeEnabled(event);
        await this.assertWheelAccess(event, userId);

        const participants = await this.listWheelParticipants(event);
        if (participants.length < 2) {
            const err = new Error('At least 2 participants must join before the wheel can be spun');
            err.status = 400;
            throw err;
        }

        let methods = getInviteMethods(event);
        if (!methods || typeof methods !== 'object' || Array.isArray(methods)) methods = {};
        const existing = methods.gift_wheel && typeof methods.gift_wheel === 'object'
            ? methods.gift_wheel
            : null;

        if (existing?.winner_user_id && !redraw) {
            const index = participants.findIndex((person) => person.user_id === existing.winner_user_id);
            if (index >= 0) {
                return {
                    event_id: event.id,
                    already_drawn: true,
                    drawn_at: existing.drawn_at || null,
                    winner_index: index,
                    winner: participants[index],
                    participants
                };
            }
        }

        if (redraw) await this.assertWheelAdmin(event, userId);

        const winnerIndex = Math.floor(Math.random() * participants.length);
        const winner = participants[winnerIndex];
        const drawnAt = new Date().toISOString();
        const { error: saveErr } = await supabase
            .from('events')
            .update({
                invite_methods: {
                    ...methods,
                    gift_wheel: {
                        winner_user_id: winner.user_id,
                        winner_index: winnerIndex,
                        drawn_by: userId,
                        drawn_at: drawnAt
                    }
                }
            })
            .eq('id', event.id);
        if (saveErr) throw saveErr;

        return {
            event_id: event.id,
            already_drawn: false,
            drawn_at: drawnAt,
            winner_index: winnerIndex,
            winner,
            participants
        };
    },

    /** Cron helper: run draws for events whose draw_date has passed. */
    async runDueDraws() {
        const now = new Date().toISOString();
        const { data: due, error } = await supabase
            .from('events')
            .select('id, title')
            .eq('include_gift_exchange', true)
            .or('gift_draw_completed.is.null,gift_draw_completed.eq.false')
            .not('draw_date', 'is', null)
            .lte('draw_date', now);

        if (error) {
            console.error('[GiftExchange] due-draw query failed:', error.message);
            return { ran: 0, errors: [error.message] };
        }

        let ran = 0;
        const errors = [];
        for (const ev of due || []) {
            try {
                await this.draw({ eventId: ev.id, actorId: null });
                ran += 1;
                console.log(`[GiftExchange] Auto-draw completed for event ${ev.id} (${ev.title})`);
            } catch (err) {
                errors.push({ event_id: ev.id, error: err.message });
                console.warn(`[GiftExchange] Auto-draw skipped for ${ev.id}:`, err.message);
            }
        }
        return { ran, errors };
    }
};
