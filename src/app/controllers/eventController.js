import { EventService } from '../../services/eventService.js';
import { loadEventInvitees, resolveEventInvitees } from '../../services/eventInvitees.js';
import { logActivity } from '../../utils/logger.js';
import { createNotification } from '../../shared/controllers/notificationController.js';
import { supabase } from '../../config/supabaseClient.js';

/**
 * List all events in a family space for the Mobile App.
 */
export const getEvents = async (req, res) => {
    try {
        const { family_space_id, filter, search, type } = req.query;
        const { user } = req;

        if (!family_space_id) return res.status(400).json({ error: 'family_space_id is required' });

        const events = await EventService.getEvents({
            familyId: family_space_id,
            filter,
            search,
            type,
            userId: user.id
        });

        res.json(events);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

export const getEventInvitees = async (req, res) => {
    try {
        const { family_space_id: familyId, event_id: eventId } = req.query;
        if (eventId && typeof eventId !== 'string') {
            return res.status(400).json({ error: 'Invalid event_id' });
        }
        const { members } = await loadEventInvitees(familyId, req.user.id, { eventId });
        res.json(members);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const createEvent = async (req, res) => {
    try {
        const { user } = req;

        const inviteIds = await resolveEventInvitees(
            req.body.invited_user_ids, req.body.family_space_id, user.id
        );
        const event = await EventService.createEvent({
            ...req.body,
            invited_user_ids: inviteIds,
            creator_id: user.id
        }, req.file);

        for (const invitedId of inviteIds || []) {
            await createNotification({
                user_id: invitedId,
                type: 'EVENT_INVITE',
                title: 'New Event Invitation',
                message: `You have been invited to: ${event.title}`,
                metadata: { event_id: event.id, space_id: event.family_space_id }
            });
        }

        await logActivity({
            actor_id: user.id,
            action: 'CREATE_EVENT',
            target_type: 'events',
            target_id: event.id,
            details: { title: event.title }
        });

        res.status(201).json(event);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const updateEvent = async (req, res) => {
    try {
        const { id } = req.params;
        const { family_space_id: familyId, creator_id: organizerId } = req.eventRecord;
        const inviteIds = await resolveEventInvitees(
            req.body.invited_user_ids, familyId, req.user.id, organizerId
        );
        const data = await EventService.updateEvent(id, {
            ...req.body,
            family_space_id: familyId,
            invited_user_ids: inviteIds
        }, req.file, { previousDescription: req.eventRecord.description });
        const event = await EventService.getEventById(id, req.user?.id);
        await logActivity({
            actor_id: req.user.id,
            action: 'UPDATE_EVENT',
            target_type: 'events',
            target_id: id,
            details: { title: event?.title || data?.title }
        });
        res.json(event || data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

export const deleteEvent = async (req, res) => {
    try {
        const { id } = req.params;
        const title = req.eventRecord?.title || null;
        await EventService.deleteEvent(id);
        await logActivity({
            actor_id: req.user.id,
            action: 'DELETE_EVENT',
            target_type: 'events',
            target_id: id,
            details: { title }
        });
        res.json({ message: 'Event deleted', event_id: id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

export const rsvpEvent = async (req, res) => {
    try {
        const { event_id, status, guest_count } = req.body;
        const data = await EventService.rsvpEvent(event_id, req.user.id, status);
        res.json(data);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message });
    }
};

export const getEventParticipants = async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('event_rsvps')
            .select('*, users(first_name, last_name, avatar_url)')
            .eq('event_id', id);

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
