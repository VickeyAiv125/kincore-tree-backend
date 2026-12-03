import { randomUUID } from 'node:crypto';
import { supabase } from '../../config/supabaseClient.js';
import { uploadFile, BUCKETS } from '../../config/storageClient.js';
import { logActivity } from '../../utils/logger.js';

const parseDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
};

const assertMember = async (userId, familySpaceId) => {
    const { data, error } = await supabase
        .from('family_memberships')
        .select('id')
        .eq('user_id', userId)
        .eq('family_space_id', familySpaceId)
        .maybeSingle();
    if (error) throw error;
    return Boolean(data);
};

const uploadAttachments = async (files, familySpaceId, userId) => {
    const uploaded = [];
    for (const file of files || []) {
        const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'attachment';
        const path = `profile-timeline/${familySpaceId}/${userId}/${randomUUID()}-${safeName}`;
        const url = await uploadFile(BUCKETS.MEDIA, path, file.buffer, file.mimetype, familySpaceId, userId);
        uploaded.push({ url, name: file.originalname, mime_type: file.mimetype, size: file.size });
    }
    return uploaded;
};

const validateTimelineFields = (body, { partial = false } = {}) => {
    const updates = {};
    if (!partial || body.event_type !== undefined) {
        const eventType = String(body.event_type || '').trim();
        if (!eventType || eventType.length > 100) throw Object.assign(new Error('Event type is required and must be 100 characters or fewer.'), { status: 400 });
        updates.event_type = eventType;
    }
    if (!partial || body.start_date !== undefined) {
        const startDate = parseDate(body.start_date);
        if (!startDate) throw Object.assign(new Error('A valid start_date in YYYY-MM-DD format is required.'), { status: 400 });
        updates.start_date = startDate;
    }
    if (body.end_date !== undefined || !partial) {
        const endDate = body.end_date ? parseDate(body.end_date) : null;
        if (body.end_date && !endDate) throw Object.assign(new Error('end_date must use YYYY-MM-DD format.'), { status: 400 });
        updates.end_date = endDate;
    }
    if (body.description !== undefined || !partial) {
        const description = String(body.description || '').trim();
        if (description.length > 10000) throw Object.assign(new Error('Description must be 10,000 characters or fewer.'), { status: 400 });
        updates.description = description || null;
    }
    return updates;
};

const validateDateRange = (values) => {
    if (values.start_date && values.end_date && values.end_date < values.start_date) {
        throw Object.assign(new Error('End date cannot be before start date.'), { status: 400 });
    }
};

export const createProfileTimelineEntry = async (req, res) => {
    try {
        const userId = req.user.id;
        const familySpaceId = req.body.family_space_id || req.headers['x-family-space-id'];
        if (!familySpaceId) return res.status(400).json({ error: 'family_space_id is required.' });
        if (!await assertMember(userId, familySpaceId)) return res.status(403).json({ error: 'You are not a member of this family space.' });

        const values = validateTimelineFields(req.body);
        validateDateRange(values);
        const attachments = await uploadAttachments(req.files, familySpaceId, userId);
        const { data: person } = await supabase
            .from('persons')
            .select('id')
            .eq('family_space_id', familySpaceId)
            .eq('claimed_by', userId)
            .maybeSingle();

        const { data, error } = await supabase.from('profile_timeline_entries').insert({
            family_space_id: familySpaceId,
            user_id: userId,
            person_id: person?.id || null,
            ...values,
            attachments,
        }).select().single();
        if (error) throw error;
        await logActivity(userId, 'CREATE_PROFILE_TIMELINE_ENTRY', 'profile_timeline_entries', data.id, familySpaceId);
        return res.status(201).json({ success: true, entry: data });
    } catch (error) {
        console.error('[createProfileTimelineEntry] Error:', error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not create timeline entry.' });
    }
};

export const updateProfileTimelineEntry = async (req, res) => {
    try {
        const userId = req.user.id;
        const familySpaceId = req.body.family_space_id || req.headers['x-family-space-id'];
        if (!familySpaceId) return res.status(400).json({ error: 'family_space_id is required.' });
        if (!await assertMember(userId, familySpaceId)) return res.status(403).json({ error: 'You are not a member of this family space.' });

        const { data: current, error: currentError } = await supabase
            .from('profile_timeline_entries')
            .select('*')
            .eq('id', req.params.entryId)
            .eq('user_id', userId)
            .eq('family_space_id', familySpaceId)
            .is('deleted_at', null)
            .maybeSingle();
        if (currentError) throw currentError;
        if (!current) return res.status(404).json({ error: 'Timeline entry not found.' });

        const updates = validateTimelineFields(req.body, { partial: true });
        validateDateRange({ ...current, ...updates });
        const newAttachments = await uploadAttachments(req.files, familySpaceId, userId);
        if (newAttachments.length) updates.attachments = [...(current.attachments || []), ...newAttachments];
        updates.updated_at = new Date().toISOString();

        const { data, error } = await supabase.from('profile_timeline_entries')
            .update(updates)
            .eq('id', current.id)
            .eq('user_id', userId)
            .select().single();
        if (error) throw error;
        await logActivity(userId, 'UPDATE_PROFILE_TIMELINE_ENTRY', 'profile_timeline_entries', data.id, familySpaceId);
        return res.json({ success: true, entry: data });
    } catch (error) {
        console.error('[updateProfileTimelineEntry] Error:', error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not update timeline entry.' });
    }
};

export const deleteProfileTimelineEntry = async (req, res) => {
    try {
        const userId = req.user.id;
        const familySpaceId = req.body?.family_space_id || req.query?.family_space_id || req.headers['x-family-space-id'];
        if (!familySpaceId) return res.status(400).json({ error: 'family_space_id is required.' });
        if (!await assertMember(userId, familySpaceId)) return res.status(403).json({ error: 'You are not a member of this family space.' });

        const { data, error } = await supabase.from('profile_timeline_entries')
            .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', req.params.entryId)
            .eq('user_id', userId)
            .eq('family_space_id', familySpaceId)
            .is('deleted_at', null)
            .select('id')
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Timeline entry not found.' });
        await logActivity(userId, 'REMOVE_PROFILE_TIMELINE_ENTRY', 'profile_timeline_entries', data.id, familySpaceId);
        return res.json({ success: true, id: data.id, message: 'Timeline entry removed from your profile.' });
    } catch (error) {
        console.error('[deleteProfileTimelineEntry] Error:', error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not remove timeline entry.' });
    }
};
