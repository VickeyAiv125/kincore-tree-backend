import { randomUUID } from 'node:crypto';
import { supabase } from '../../config/supabaseClient.js';
import { uploadFile, BUCKETS } from '../../config/storageClient.js';

const STORY_TEXT_LIMIT = 1000;
const isUuid = value => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

async function hasStoryAccess(userId, familyId) {
    const { data, error } = await supabase.from('family_memberships')
        .select('status').eq('user_id', userId).eq('family_space_id', familyId).maybeSingle();
    if (error) throw error;
    return Boolean(data && (!data.status || data.status === 'active'));
}


/**
 * Fetch all active stories in the family space.
 * Automatically filters out expired stories (>24h).
 */
export const getStories = async (req, res) => {
    try {
        const { family_space_id } = req.query;
        if (!isUuid(family_space_id)) return res.status(400).json({ error: 'A valid family space is required.' });
        if (!await hasStoryAccess(req.user.id, family_space_id)) {
            return res.status(403).json({ error: 'This family’s stories require an active membership.' });
        }
        const now = new Date().toISOString();

        const { data, error } = await supabase
            .from('stories')
            .select(`
                *,
                users (first_name, last_name, avatar_url)
            `)
            .eq('family_space_id', family_space_id)
            .gt('expires_at', now)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Upload a Story to Supabase Storage (PRD section 13A: Story System)
 * Stories bucket is separate from media (ephemeral storage policy).
 *
 * Accepts multipart/form-data:
 *   file            (optional) — an image or short video, or submit text_content
 *   family_space_id (required)
 *   text_content    (optional) — text overlay
 *   visibility      (optional, default: 'family')
 *   duration_hours  (optional, default: 24) — 24 | 48 | 72
 */
export const createStory = async (req, res) => {
    try {
        const { family_space_id, text_content, visibility, duration_hours } = req.body;
        const { user } = req;

        if (!isUuid(family_space_id)) return res.status(400).json({ error: 'A valid family space is required.' });
        if (text_content != null && (typeof text_content !== 'string' || text_content.trim().length > STORY_TEXT_LIMIT)) {
            return res.status(400).json({ error: 'Story text must be 1,000 characters or fewer.' });
        }
        const storyText = text_content?.trim() || null;
        if (!req.file && !storyText) return res.status(400).json({ error: 'Add text or a photo to your story.' });
        if (req.file && !/^(image|video)\//.test(req.file.mimetype)) {
            return res.status(400).json({ error: 'Story media must be a photo or video.' });
        }
        if (!await hasStoryAccess(user.id, family_space_id)) {
            return res.status(403).json({ error: 'An active family membership is required to share a story.' });
        }

        let media_url = null;
        let media_type = 'text';

        // Upload file to stories bucket if provided
        if (req.file) {
            const ext = req.file.originalname.split('.').pop().toLowerCase();
            const path = `${family_space_id}/${user.id}-${randomUUID()}.${ext}`;
            media_url = await uploadFile(BUCKETS.STORIES, path, req.file.buffer, req.file.mimetype);
            media_type = req.file.mimetype.startsWith('video') ? 'video' : 'image';
        }

        // Expiry: 24h default, max 72h (Family Admin configurable per PRD 13A.2)
        const hours = Math.max(1, Math.min(parseInt(duration_hours, 10) || 24, 72));
        const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

        const { data, error } = await supabase
            .from('stories')
            .insert({
                user_id: user.id,
                family_space_id,
                media_url,
                media_type,
                text_content: storyText,
                visibility: visibility || 'family',
                expires_at: expiresAt
            })
            .select()
            .single();

        if (error) throw error;
        res.status(201).json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Delete a story (soft-delete by marking expired, media cleanup on lifecycle job).
 */
export const deleteStory = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;

        const { data: story } = await supabase.from('stories').select('user_id').eq('id', id).maybeSingle();
        if (!story) return res.status(404).json({ error: 'Story not found' });
        if (story.user_id !== user.id) return res.status(403).json({ error: 'Not your story' });

        await supabase.from('stories').update({ expires_at: new Date().toISOString() }).eq('id', id);
        res.json({ message: 'Story deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
