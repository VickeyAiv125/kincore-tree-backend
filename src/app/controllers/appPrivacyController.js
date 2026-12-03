import { supabase } from '../../config/supabaseClient.js';

const PROFILE_FIELDS = [
    'full_name', 'avatar_url', 'bio', 'date_of_birth', 'place_of_birth',
    'occupation', 'company_name', 'website', 'linkedin', 'instagram', 'facebook', 'other_link', 'timeline'
];
const VISIBILITY_OPTIONS = ['public', 'family', 'close_relatives', 'lineage', 'admin', 'private'];
const normalizeFieldVisibility = (value, fallback = 'family') => Object.fromEntries(
    PROFILE_FIELDS.map((field) => [field, VISIBILITY_OPTIONS.includes(value?.[field]) ? value[field] : fallback])
);

/**
 * Get privacy configuration for the app.
 * GET /api/app/privacy
 */
export const getAppPrivacy = async (req, res) => {
    try {
        const userId = req.user.id;

        // Fetch from user_privacy_settings
        const { data, error } = await supabase
            .from('user_privacy_settings')
            .select('search_visibility, is_profile_locked, field_visibility')
            .eq('user_id', userId)
            .maybeSingle();

        if (error && error.code !== 'PGRST116') throw error;

        // Map search_visibility or provide default
        const legacyVisibility = VISIBILITY_OPTIONS.includes(data?.search_visibility) ? data.search_visibility : 'family';
        res.status(200).json({
            visibility: legacyVisibility,
            field_visibility: normalizeFieldVisibility(data?.field_visibility, legacyVisibility),
        });

    } catch (error) {
        console.error('[getAppPrivacy] Error:', error);
        return res.status(500).json({ error: 'Internal server error fetching privacy configuration' });
    }
};

/**
 * Update privacy configuration for the app.
 * POST /api/app/privacy
 */
export const updateAppPrivacy = async (req, res) => {
    try {
        const userId = req.user.id;
        const { visibility, field_visibility: fieldVisibility } = req.body;
        const hasFieldVisibility = fieldVisibility !== undefined;
        if (!hasFieldVisibility && !VISIBILITY_OPTIONS.includes(visibility)) {
            return res.status(400).json({ error: 'Invalid visibility option selected' });
        }
        if (hasFieldVisibility && (!fieldVisibility || typeof fieldVisibility !== 'object' || Array.isArray(fieldVisibility))) {
            return res.status(400).json({ error: 'field_visibility must be an object' });
        }
        if (hasFieldVisibility && Object.entries(fieldVisibility).some(([field, value]) =>
            PROFILE_FIELDS.includes(field) && !VISIBILITY_OPTIONS.includes(value)
        )) {
            return res.status(400).json({ error: 'Every supplied profile field must have a valid visibility option' });
        }

        const update = {
            user_id: userId,
            updated_at: new Date().toISOString(),
            ...(hasFieldVisibility ? { field_visibility: normalizeFieldVisibility(fieldVisibility) } : {}),
            // Compatibility for older app clients: their single choice continues
            // to act as the profile-wide default and maps to every field.
            ...(!hasFieldVisibility ? { search_visibility: visibility, field_visibility: normalizeFieldVisibility({}, visibility) } : {}),
            ...(hasFieldVisibility && VISIBILITY_OPTIONS.includes(visibility) ? { search_visibility: visibility } : {}),
        };

        const { data, error } = await supabase
            .from('user_privacy_settings')
            .upsert(update, { onConflict: 'user_id' })
            .select()
            .single();

        if (error) throw error;

        return res.status(200).json({
            success: true,
            message: 'Privacy configuration saved successfully',
            visibility: data.search_visibility || visibility || 'family',
            field_visibility: normalizeFieldVisibility(data.field_visibility, data.search_visibility || visibility || 'family'),
        });

    } catch (error) {
        console.error('[updateAppPrivacy] Error:', error);
        return res.status(500).json({ error: 'Internal server error updating privacy configuration' });
    }
};
