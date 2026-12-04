import { supabase } from '../config/supabaseClient.js';
import { uploadFile, BUCKETS } from '../config/storageClient.js';
import { requiredFieldMessage } from '../shared/utils/userFacingField.js';
import {
    normalizeEventCreateInput,
    eventTimeText,
    hasStartDateHint
} from '../shared/utils/eventDateNormalize.js';

const EVENT_COLUMNS = new Set([
    'family_space_id',
    'creator_id',
    'title',
    'description',
    'start_date',
    'end_date',
    'location',
    'max_participants',
    'status',
    'visibility',
    'cover_image',
    'cover_photo_url',
    'event_type',
    'event_time',
    'rsvp_deadline',
    'branch_name',
    'audience',
    'participation_scope',
    'invite_methods',
    'reminders',
    'guests_allowed',
    'request_rsvp',
    'include_gift_exchange',
    'send_reminders',
    'budget',
    'draw_date',
    'gift_deadline',
    'exclude_same_household',
    'gift_draw_completed',
    'timezone',
    'currency',
    'join_deadline',
    'gift_theme',
    'keep_givers_secret',
    'custom_exclusions',
    'email_notification_details'
]);

const toBool = (value) => value === true || value === 'true' || value === '1';

const parseIdList = (raw) => {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.filter(Boolean);
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.filter(Boolean);
        } catch {
            return raw.split(',').map((s) => s.trim()).filter(Boolean);
        }
    }
    return [];
};

const pickEventRow = (raw = {}) => {
    const row = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!EVENT_COLUMNS.has(key) || value === undefined) continue;
        if (
            key === 'request_rsvp'
            || key === 'include_gift_exchange'
            || key === 'send_reminders'
            || key === 'exclude_same_household'
            || key === 'gift_draw_completed'
            || key === 'keep_givers_secret'
        ) {
            row[key] = toBool(value);
            continue;
        }
        row[key] = value === '' ? null : value;
    }
    return row;
};

const CORE_EVENT_COLUMNS = new Set([
    'family_space_id',
    'creator_id',
    'title',
    'description',
    'start_date',
    'end_date',
    'location',
    'cover_image',
    'event_time',
    'status',
    'visibility',
    'event_type',
    'created_at',
    'max_participants',
    'branch_name',
    'rsvp_deadline'
]);

const parseMaybeJson = (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return value;
    if (
        (trimmed.startsWith('{') && trimmed.endsWith('}'))
        || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
        try { return JSON.parse(trimmed); } catch { return value; }
    }
    return value;
};

const budgetAmount = (value) => {
    if (value == null || value === '') return null;
    const n = Number(String(value).replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) ? n : null;
};

const canonicalRsvpStatus = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    if (['going', 'accepted', 'joined', 'yes', 'attending'].includes(normalized)) return 'Going';
    if (normalized === 'maybe') return 'Maybe';
    if (['no', 'declined', 'not_going', 'cancelled', 'canceled'].includes(normalized)) return 'No';
    return null;
};

/** Fields the app sends that are not part of the original events row. */
const eventExtras = (raw = {}) => {
    const extras = {};
    const numericSetting = (key) => {
        if (raw[key] === undefined) return undefined;
        if (raw[key] === null || raw[key] === '') return null;
        const value = Number(raw[key]);
        if (!Number.isFinite(value) || value < 0) {
            const err = new Error(`${key} must be a non-negative number`);
            err.status = 400;
            throw err;
        }
        return value;
    };
    if (raw.holiday_tag !== undefined) {
        extras.holiday_tag = String(raw.holiday_tag || '').trim() || null;
    }
    if (raw.timezone !== undefined) extras.timezone = raw.timezone || null;
    if (raw.currency !== undefined) extras.currency = raw.currency || null;
    if (raw.join_deadline !== undefined) extras.join_deadline = raw.join_deadline || null;
    if (raw.gift_theme !== undefined) extras.gift_theme = raw.gift_theme || null;
    const minBudget = numericSetting('gift_budget_min');
    const maxBudget = numericSetting('gift_budget_max');
    const kccBudget = numericSetting('gift_kcc_budget');
    if (minBudget !== undefined) extras.gift_budget_min = minBudget;
    if (maxBudget !== undefined) extras.gift_budget_max = maxBudget;
    if (minBudget != null && maxBudget != null && minBudget > maxBudget) {
        const err = new Error('gift_budget_min cannot be greater than gift_budget_max');
        err.status = 400;
        throw err;
    }
    if (kccBudget !== undefined) extras.gift_kcc_budget = kccBudget;
    if (raw.delivery_mode !== undefined) {
        if (raw.delivery_mode && !['online', 'mail', 'digital'].includes(raw.delivery_mode)) {
            const err = new Error('delivery_mode must be online, mail or digital');
            err.status = 400;
            throw err;
        }
        extras.delivery_mode = raw.delivery_mode || null;
    }
    if (raw.allow_redraw !== undefined) extras.gift_allow_redraw = toBool(raw.allow_redraw);
    if (raw.keep_givers_secret !== undefined) extras.keep_givers_secret = toBool(raw.keep_givers_secret);
    if (raw.custom_exclusions !== undefined) {
        const custom = parseMaybeJson(raw.custom_exclusions);
        extras.custom_exclusions = Array.isArray(custom) ? custom : [];
    }
    if (raw.email_notification_details !== undefined) {
        const details = parseMaybeJson(raw.email_notification_details);
        extras.email_notification_details = details && typeof details === 'object' && !Array.isArray(details)
            ? details
            : null;
    }
    return extras;
};

const missingEventsColumn = (error) => {
    const blob = [
        error?.message,
        error?.details,
        error?.hint,
        error?.error,
        typeof error === 'string' ? error : ''
    ].filter(Boolean).join(' ');
    const match = blob.match(/Could not find the ['"`]?([^'"`\s]+)['"`]? column of ['"`]?events['"`]?/i);
    return match ? match[1] : null;
};

const insertEventRow = async (row) => {
    const core = {};
    const optional = {};
    for (const [key, value] of Object.entries(row)) {
        if (value === undefined) continue;
        if (CORE_EVENT_COLUMNS.has(key)) core[key] = value;
        else optional[key] = value;
    }

    let payload = { ...core };
    let event = null;
    for (let attempt = 0; attempt < 10; attempt++) {
        const { data, error } = await supabase.from('events').insert([payload]).select().single();
        if (!error) {
            event = data;
            break;
        }
        const missing = missingEventsColumn(error);
        if (!missing) throw error;
        delete payload[missing];
        console.warn(`events is missing column ${missing}; retrying insert without it`);
    }
    if (!event) {
        throw new Error("Could not create event: events table is missing columns. Run backend/schema/patch_missing_columns.sql then NOTIFY pgrst, 'reload schema';");
    }

    const extra = { ...optional };
    for (let attempt = 0; attempt < 10 && Object.keys(extra).length > 0; attempt++) {
        const { data, error } = await supabase.from('events').update(extra).eq('id', event.id).select().single();
        if (!error) return data;
        const missing = missingEventsColumn(error);
        if (!missing) {
            console.warn('events optional column update failed:', error.message || error);
            break;
        }
        delete extra[missing];
    }
    return event;
};

const updateEventRow = async (id, row) => {
    const payload = { ...row };
    for (let attempt = 0; attempt < 12; attempt++) {
        const { data, error } = await supabase.from('events').update(payload).eq('id', id).select().single();
        if (!error) return data;
        const missing = missingEventsColumn(error);
        if (!missing || !(missing in payload)) throw error;
        delete payload[missing];
        console.warn(`events is missing column ${missing}; retrying update without it`);
    }
    throw new Error('Could not update event');
};

export const EventService = {
    /**
     * Comprehensive event fetcher.
     * Supports filtering by family, type, and current status.
     */
    async getEvents({ familyId, filter, search, type, isAdmin = false, userId = null } = {}) {
        const now = new Date().toISOString();

        let query = supabase
            .from('events')
            .select(`
                *,
                creator:users!events_creator_id_fkey(first_name, last_name, avatar_url),
                rsvps:event_rsvps(status, user_id, users(avatar_url)),
                family:family_spaces(name)
            `);

        if (familyId && !isAdmin) {
            query = query.eq('family_space_id', familyId);
        }

        const giftType = String(type || '').toLowerCase();
        if (giftType === 'gift_exchange' || giftType === 'gift_swap' || giftType === 'gift') {
            query = query.eq('include_gift_exchange', true);
        }

        if (filter === 'past') {
            query = query.lt('start_date', now).order('start_date', { ascending: false });
        } else if (filter === 'upcoming') {
            query = query.gte('start_date', now).order('start_date', { ascending: true });
        } else if (!isAdmin) {
            // Default for mobile/non-admin: only upcoming
            query = query.gte('start_date', now).order('start_date', { ascending: true });
        } else {
            // Default for admin: All events
            query = query.order('created_at', { ascending: false });
        }

        if (search) {
            query = query.ilike('title', `%${search}%`);
        }

        const { data, error } = await query;
        if (error) throw error;

        let normalized = data.map(event => this.normalizeEvent(event, userId));

        // Read the signed-in user's RSVP directly. This is the authoritative state
        // used by the event detail screen after it is reopened.
        if (userId && normalized.length) {
            const eventIds = normalized.map((event) => event.id).filter(Boolean);
            const { data: userRsvps, error: rsvpReadError } = await supabase
                .from('event_rsvps')
                .select('event_id, status')
                .eq('user_id', userId)
                .in('event_id', eventIds);
            if (rsvpReadError) throw rsvpReadError;

            const rsvpByEventId = new Map((userRsvps || []).map((rsvp) => [
                rsvp.event_id,
                canonicalRsvpStatus(rsvp.status)
            ]));
            normalized = normalized.map((event) => {
                const response = rsvpByEventId.get(event.id) || null;
                return {
                    ...event,
                    rsvp_status: response,
                    status: response || (event.is_past ? 'Past' : 'Join Now')
                };
            });
        }

        if (giftType === 'gift_exchange' || giftType === 'gift_swap' || giftType === 'gift' || normalized.some(e => e.include_gift_exchange)) {
            const { GiftExchangeService } = await import('./giftExchangeService.js');
            return GiftExchangeService.enrichGiftFlags(normalized, userId);
        }

        return normalized;
    },

    normalizeEvent(event, userId = null) {
        if (!event) return null;
        let rsvps = [...(event.rsvps || [])];
        let description = event.description || '';

        // Extract and parse hidden ritual metadata
        const ritualMatch = description.match(/<!--RITUAL_DATA:(.*)-->/);
        let ritualData = {};
        if (ritualMatch && ritualMatch[1]) {
            try {
                ritualData = JSON.parse(ritualMatch[1]);
                description = description.replace(/<!--RITUAL_DATA:.*-->/g, '').trim();
            } catch (e) {
                console.error('Failed to parse ritual data:', e);
            }
        }

        // Extract and parse hidden persons metadata
        const metadataMatch = description.match(/<!--INVITED_PERSONS:(.*)-->/);
        if (metadataMatch && metadataMatch[1]) {
            const personIds = metadataMatch[1].split(',');
            personIds.forEach(pid => {
                if (!rsvps.find(r => r.user_id === pid)) {
                    rsvps.push({ user_id: pid, status: 'pending', type: 'person_metadata' });
                }
            });
            // Clean description for UI display
            description = description.replace(/<!--INVITED_PERSONS:.*-->/g, '').trim();
        }

        const d = new Date(event.start_date);
        const eventEnd = event.end_date || event.start_date;
        const parsedEventEnd = eventEnd ? new Date(eventEnd) : null;
        const isPast = parsedEventEnd && !Number.isNaN(parsedEventEnd.getTime())
            ? parsedEventEnd.getTime() <= Date.now()
            : false;
        const inviteMethods = parseMaybeJson(event.invite_methods);
        const userRsvp = userId
            ? canonicalRsvpStatus(rsvps.find(r => r.user_id === userId)?.status)
            : null;
        const goingRsvps = rsvps.filter(r => canonicalRsvpStatus(r.status) === 'Going');
        const maybeRsvps = rsvps.filter(r => canonicalRsvpStatus(r.status) === 'Maybe');
        const declinedRsvps = rsvps.filter(r => canonicalRsvpStatus(r.status) === 'No');
        const safeEvent = { ...event };
        delete safeEvent.gift_invite_code;

        return {
            ...safeEvent,
            ...ritualData,
            description,
            holiday_tag: event.holiday_tag || inviteMethods?.holiday_tag || null,
            rsvps,
            is_past: isPast,
            date: d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
            time: event.event_time || d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
            status: userId ? (userRsvp || (isPast ? 'Past' : 'Join Now')) : 'Upcoming',
            rsvp_status: userRsvp,
            members: goingRsvps
                .map(r => ({
                    avatar_url: r.users?.avatar_url,
                    name: r.users ? `${r.users.first_name} ${r.users.last_name}` : 'Member'
                })),
            going_count: goingRsvps.length,
            maybe_count: maybeRsvps.length,
            declined_count: declinedRsvps.length,
            participant_count: goingRsvps.length,
            hosted_by: event.creator ? `${event.creator.first_name} ${event.creator.last_name}` : (event.family?.name || 'Family'),
            host_avatar: event.creator?.avatar_url || '',
            image_url: event.cover_image || event.cover_photo_url || '',
            send_reminders: toBool(event.send_reminders) || toBool(event.invite_methods?.send_reminders) || toBool(event.invite_methods?.notification),
            request_rsvp: toBool(event.request_rsvp) || toBool(event.invite_methods?.request_rsvp),
            include_gift_exchange: toBool(event.include_gift_exchange) || toBool(event.invite_methods?.include_gift_exchange),
            audience: event.audience || null,
            participation_scope:
                event.participation_scope
                || event.invite_methods?.participation_scope
                || event.audience
                || null,
            currency: event.currency || inviteMethods?.currency || null,
            budget: event.budget || null,
            draw_date: event.draw_date || null,
            gift_deadline: event.gift_deadline || null,
            gift_budget_min: event.gift_budget_min ?? inviteMethods?.gift_budget_min ?? null,
            gift_budget_max: event.gift_budget_max ?? inviteMethods?.gift_budget_max ?? null,
            delivery_mode: event.delivery_mode || inviteMethods?.delivery_mode || null,
            gift_allow_redraw: toBool(event.gift_allow_redraw ?? inviteMethods?.gift_allow_redraw),
            gift_kcc_budget: event.gift_kcc_budget ?? inviteMethods?.gift_kcc_budget ?? null,
            timezone: event.timezone || event.invite_methods?.timezone || null,
            join_deadline: event.join_deadline || event.rsvp_deadline || event.invite_methods?.join_deadline || null,
            gift_theme: event.gift_theme || event.invite_methods?.gift_theme || null,
            keep_givers_secret: event.keep_givers_secret != null
                ? toBool(event.keep_givers_secret)
                : (event.invite_methods?.keep_givers_secret != null ? toBool(event.invite_methods.keep_givers_secret) : null),
            custom_exclusions: event.custom_exclusions || event.invite_methods?.custom_exclusions || [],
            email_notification_details: event.email_notification_details || event.invite_methods?.email_notification_details || null,
            exclude_same_household: toBool(event.exclude_same_household),
            gift_draw_completed: toBool(event.gift_draw_completed),
            isDrawCompleted: toBool(event.gift_draw_completed)
        };
    },

    async getEventById(id, userId = null) {
        const { data, error } = await supabase
            .from('events')
            .select(`
                *,
                creator:users!events_creator_id_fkey(first_name, last_name, avatar_url),
                rsvps:event_rsvps(status, user_id, users(avatar_url)),
                family:family_spaces(name)
            `)
            .eq('id', id)
            .single();

        if (error) throw error;
        const event = this.normalizeEvent(data, userId);
        if (!event.include_gift_exchange) return event;
        const { GiftExchangeService } = await import('./giftExchangeService.js');
        const [giftEvent] = await GiftExchangeService.enrichGiftFlags([event], userId);
        return giftEvent;
    },

    async createEvent(eventData, coverFile = null) {
        eventData = normalizeEventCreateInput(eventData);

        let { 
            invited_user_ids, 
            is_secret_santa, 
            secret_santa_data, 
            workflow_steps, 
            offerings, 
            dress_code, 
            etiquette_notes,
            audience,
            participation_scope,
            invite_methods,
            reminders,
            guests_allowed,
            budget,
            draw_date,
            gift_deadline,
            exclude_same_household,
            ...insertData 
        } = eventData;

        if (!insertData.start_date) {
            insertData.start_date =
                draw_date
                || insertData.join_deadline
                || gift_deadline
                || insertData.rsvp_deadline
                || null;
        }

        if (!insertData.family_space_id) throw new Error(requiredFieldMessage('family_space_id'));
        if (!insertData.title) throw new Error(requiredFieldMessage('title'));
        if (!insertData.start_date) {
            const timeRaw = eventTimeText(eventData);
            if (!timeRaw) {
                throw new Error(requiredFieldMessage('event_time'));
            }
            if (!hasStartDateHint(eventData)) {
                throw new Error(requiredFieldMessage('start_date'));
            }
            throw new Error(requiredFieldMessage('start_date'));
        }

        const includeGift = toBool(insertData.include_gift_exchange) || toBool(is_secret_santa);
        const sendReminders = toBool(insertData.send_reminders);
        insertData.include_gift_exchange = includeGift;
        insertData.send_reminders = sendReminders;
        insertData.request_rsvp = toBool(insertData.request_rsvp);
        insertData.exclude_same_household = toBool(exclude_same_household ?? insertData.exclude_same_household);
        insertData.gift_draw_completed = false;

        if (budget !== undefined) insertData.budget = budget || null;
        if (draw_date !== undefined) insertData.draw_date = draw_date || null;
        if (gift_deadline !== undefined) insertData.gift_deadline = gift_deadline || null;

        const extras = eventExtras(eventData);
        Object.assign(insertData, extras);
        if (extras.join_deadline && !insertData.rsvp_deadline) {
            insertData.rsvp_deadline = extras.join_deadline;
        }

        // Map legacy secret_santa_data into new event gift fields when present
        if (includeGift && secret_santa_data) {
            const santa = typeof secret_santa_data === 'string' ? JSON.parse(secret_santa_data) : secret_santa_data;
            if (!insertData.budget && (santa.budgetMin != null || santa.budgetMax != null || santa.budget)) {
                insertData.budget = santa.budget || `$${santa.budgetMin || 0} - $${santa.budgetMax || 0}`;
            }
            if (!insertData.gift_deadline && santa.giftDeadline) {
                insertData.gift_deadline = santa.giftDeadline;
            }
            if (!insertData.draw_date && santa.drawDate) {
                insertData.draw_date = santa.drawDate;
            }
        }

        if (!coverFile && typeof insertData.cover_photo === 'string' && insertData.cover_photo.startsWith('http')) {
            insertData.cover_photo_url = insertData.cover_photo_url || insertData.cover_photo;
        }
        
        let coverImageUrl = insertData.cover_photo_url || insertData.cover_image;

        if (coverFile) {
            const fileName = `${insertData.family_space_id}/events/cover_${Date.now()}_${coverFile.originalname || 'image'}`;
            coverImageUrl = await uploadFile(BUCKETS.MEDIA, fileName, coverFile.buffer, coverFile.mimetype);
        }

        // Pack ritual/workflow metadata into description using hidden tags
        const ritualMetadata = {
            workflow_steps: workflow_steps ? (typeof workflow_steps === 'string' ? JSON.parse(workflow_steps) : workflow_steps) : [],
            offerings: offerings ? (typeof offerings === 'string' ? JSON.parse(offerings) : offerings) : [],
            dress_code,
            etiquette_notes
        };
        
        const metaTag = `\n\n<!--RITUAL_DATA:${JSON.stringify(ritualMetadata)}-->`;
        insertData.description = (insertData.description || '') + metaTag;

        let parsedInviteMethods = { notification: sendReminders, email: false };
        if (invite_methods) {
            const parsed = typeof invite_methods === 'string' ? JSON.parse(invite_methods) : invite_methods;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedInviteMethods = { ...parsed };
            }
        }
        parsedInviteMethods = {
            ...parsedInviteMethods,
            notification: parsedInviteMethods.notification ?? sendReminders,
            send_reminders: sendReminders,
            request_rsvp: insertData.request_rsvp,
            include_gift_exchange: includeGift
        };

        const parsedReminders = reminders
            ? (typeof reminders === 'string' ? JSON.parse(reminders) : reminders)
            : (sendReminders ? ['1d before'] : []);

        const scope = (participation_scope || audience || 'Entire family').toString().trim()
            || 'Entire family';

        parsedInviteMethods = {
            ...parsedInviteMethods,
            participation_scope: scope,
            ...extras
        };

        const event = await insertEventRow({
            ...pickEventRow(insertData),
            audience: audience || scope,
            participation_scope: scope,
            invite_methods: parsedInviteMethods,
            reminders: parsedReminders,
            guests_allowed: guests_allowed || 0,
            cover_photo_url: coverImageUrl,
            cover_image: coverImageUrl,
            created_at: new Date().toISOString()
        });

        // Surface scope and gift fields even when a DB column is not migrated yet.
        // They are also stored on invite_methods, which already exists.
        if (!event.participation_scope) {
            event.participation_scope = scope;
        }
        Object.assign(event, extras);

        try {
            if (insertData.family_space_id) {
                const { dispatchNotification } = await import('./notificationService.js');
                dispatchNotification(
                    insertData.family_space_id,
                    'Event reminder',
                    `New event: ${event.title || event.name || 'Family event'}`,
                    event.description
                        ? String(event.description).replace(/<!--RITUAL_DATA:[\s\S]*?-->/g, '').trim().slice(0, 240)
                        : 'A new family event was created.',
                    undefined,
                    { channel: 'events' }
                ).catch(() => {});
            }
        } catch (_) { /* non-blocking */ }

        // Handle Secret Santa / gift exchange
        if (includeGift || is_secret_santa === true || is_secret_santa === 'true') {
            const santa = typeof secret_santa_data === 'string' ? JSON.parse(secret_santa_data) : (secret_santa_data || {});
            const amount = budgetAmount(santa.budget || insertData.budget);
            const { data: exchange, error: ssError } = await supabase
                .from('secret_santa_exchanges')
                .insert({
                    event_id: event.id,
                    budget_min: santa.budgetMin ?? amount ?? 0,
                    budget_max: santa.budgetMax ?? amount ?? 0,
                    gift_deadline: santa.giftDeadline || insertData.gift_deadline || null,
                    notes: santa.notes || insertData.gift_theme || null,
                    anonymous_mode: insertData.keep_givers_secret != null
                        ? toBool(insertData.keep_givers_secret)
                        : santa.anonymousMode !== false,
                    is_locked: santa.isLocked || false
                })
                .select()
                .single();
                
            if (ssError) {
                console.error('Secret Santa initialization error:', ssError);
            } else if (santa.pairings && santa.pairings.length > 0) {
                const pairingsToInsert = santa.pairings.map(p => ({
                    exchange_id: exchange.id,
                    giver_id: p.giver_id,
                    receiver_id: p.receiver_id
                }));
                    
                const { error: pError } = await supabase.from('secret_santa_pairings').insert(pairingsToInsert);
                if (pError) {
                    console.error('Pairing insertion error:', pError);
                } else {
                    await supabase.from('secret_santa_exchanges').update({ is_drawn: true }).eq('id', exchange.id);
                }
            }
        }

        // Handle Invitations
        const inviteIds = parseIdList(invited_user_ids);
        if (inviteIds.length > 0) {
            const { data: validUsers } = await supabase.from('users').select('id').in('id', inviteIds);
            const validIds = (validUsers || []).map((u) => u.id);
            if (validIds.length > 0) {
                const rsvps = validIds.map(uid => ({
                    event_id: event.id,
                    user_id: uid,
                    status: 'pending'
                }));
                const { error: rsvpError } = await supabase.from('event_rsvps').insert(rsvps);
                if (rsvpError) console.error('RSVP insertion error:', rsvpError);
            }
        }

        return event;
    },

    async rsvpEvent(eventId, userId, status) {
        const normalizedStatus = canonicalRsvpStatus(status);
        if (!normalizedStatus) {
            const error = new Error('RSVP status must be Going, Maybe, or No');
            error.statusCode = 400;
            throw error;
        }
        const { data: event, error: eventError } = await supabase
            .from('events')
            .select('start_date, end_date')
            .eq('id', eventId)
            .maybeSingle();

        if (eventError) throw eventError;
        if (!event) {
            const error = new Error('Event not found');
            error.statusCode = 404;
            throw error;
        }

        const eventEnd = event.end_date || event.start_date;
        const eventEndTime = eventEnd ? new Date(eventEnd).getTime() : Number.NaN;
        if (Number.isFinite(eventEndTime) && eventEndTime <= Date.now()) {
            const error = new Error('This event has already ended');
            error.statusCode = 409;
            throw error;
        }

        const { data, error } = await supabase
            .from('event_rsvps')
            .upsert([{
                event_id: eventId,
                user_id: userId,
                status: normalizedStatus,
                responded_at: new Date().toISOString()
            }], { onConflict: 'event_id,user_id' })
            .select()
            .single();

        if (error) throw error;

        const joined = normalizedStatus === 'Going';
        if (joined) {
            try {
                const { GiftExchangeService } = await import('./giftExchangeService.js');
                await GiftExchangeService.join({ eventId, userId, preferences: null });
            } catch (_) { /* event may not be a gift exchange */ }
        }

        return data;
    },

    async updateEvent(id, eventData, coverFile = null, { previousDescription } = {}) {
        let { invited_user_ids, ...updateData } = eventData;
        const updatesInvites = invited_user_ids !== undefined;
        let coverImageUrl = updateData.cover_photo_url || updateData.cover_image;

        if (coverFile) {
            const fileName = `${updateData.family_space_id || 'global'}/events/cover_${Date.now()}_${coverFile.originalname || 'image'}`;
            coverImageUrl = await uploadFile(BUCKETS.MEDIA, fileName, coverFile.buffer, coverFile.mimetype);
        }

        // 1. Separate Account IDs from Person IDs
        const ids = parseIdList(invited_user_ids);

        let accountIds = [];
        let personIds = [];
        if (ids.length > 0) {
            const { data: users } = await supabase.from('users').select('id').in('id', ids);
            accountIds = (users || []).map(u => u.id);
            personIds = ids.filter(id => !accountIds.includes(id));
        }

        // 2. Metadata Hack: Store person IDs in description to ensure they "stick"
        if (updateData.description !== undefined || personIds.length > 0) {
            const description = updateData.description ?? previousDescription ?? '';
            const existingPersonIds = previousDescription?.match(/<!--INVITED_PERSONS:([^>]*)-->/)?.[1];
            const metadata = personIds.length > 0 ? personIds.join(',') : existingPersonIds;
            let cleanDescription = description.replace(/<!--INVITED_PERSONS:[^>]*-->/g, '').trim();
            if (metadata) cleanDescription += ` <!--INVITED_PERSONS:${metadata}-->`;
            updateData.description = cleanDescription;
        }

        // Keep audience in sync when participation_scope is the only boundary field sent
        if (updateData.participation_scope != null && updateData.audience === undefined) {
            updateData.audience = updateData.participation_scope;
        }
        if (updateData.audience != null && updateData.participation_scope === undefined) {
            updateData.participation_scope = updateData.audience;
        }

        const extras = eventExtras(updateData);
        Object.assign(updateData, extras);
        if (extras.join_deadline && updateData.rsvp_deadline === undefined) {
            updateData.rsvp_deadline = extras.join_deadline;
        }
        if (Object.keys(extras).length > 0) {
            const { data: existingEvent, error: existingEventError } = await supabase
                .from('events')
                .select('invite_methods')
                .eq('id', id)
                .maybeSingle();
            if (existingEventError) throw existingEventError;
            const storedMethods = parseMaybeJson(existingEvent?.invite_methods);
            const suppliedMethods = parseMaybeJson(updateData.invite_methods);
            updateData.invite_methods = {
                ...(storedMethods && typeof storedMethods === 'object' && !Array.isArray(storedMethods) ? storedMethods : {}),
                ...(suppliedMethods && typeof suppliedMethods === 'object' && !Array.isArray(suppliedMethods) ? suppliedMethods : {}),
                ...extras
            };
        }

        const row = { ...pickEventRow(updateData) };
        if (coverImageUrl) {
            row.cover_photo_url = coverImageUrl;
            row.cover_image = coverImageUrl;
        }
        const data = await updateEventRow(id, row);
        Object.assign(data, extras);

        // 3. Handle Account Invitations Sync (Standard DB Table)
        if (updatesInvites) {
            const { data: currentRSVPs } = await supabase.from('event_rsvps').select('user_id').eq('event_id', id);
            const currentIds = (currentRSVPs || []).map(r => r.user_id);

            const newIds = accountIds.filter(uid => !currentIds.includes(uid));
            if (newIds.length > 0) {
                const rsvpsToInsert = newIds.map(uid => ({ event_id: id, user_id: uid, status: 'pending' }));
                await supabase.from('event_rsvps').insert(rsvpsToInsert);
            }

            const idsToRemove = currentIds.filter(uid => !accountIds.includes(uid));
            if (idsToRemove.length > 0) {
                await supabase.from('event_rsvps').delete().eq('event_id', id).in('user_id', idsToRemove).eq('status', 'pending');
            }
        }

        return data; // return raw updated event (no joined rsvps on update)
    },

    async deleteEvent(id) {
        const { error } = await supabase
            .from('events')
            .delete()
            .eq('id', id);

        if (error) throw error;
        return true;
    }
};
