import { supabase } from '../../config/supabaseClient.js';

/**
 * Search for people in the PUBLIC directory.
 * (Only returns persons with privacy_mode = 'public').
 */
export const searchPublicPersons = async (req, res) => {
    try {
        const q = String(req.query.q || '').replace(/[%_,()]/g, '').trim().slice(0, 100);
        const city = String(req.query.city || '').replace(/[%_,()]/g, '').trim().slice(0, 80);
        const gender = String(req.query.gender || '').trim().toLowerCase();
        const birthYear = String(req.query.birth_year || '').replace(/\D/g, '').slice(0, 4);
        let search = supabase
            .from('persons')
            .select('id, full_name, chinese_name, avatar_url, birth_date, date_of_birth, gender, current_location, place_of_birth, hide_birth_date, hide_location, family_spaces(settings)')
            .eq('privacy_mode', 'public');
        if (q) search = search.or(`full_name.ilike.%${q}%,chinese_name.ilike.%${q}%`);
        if (city) {
            search = search.or('hide_location.is.null,hide_location.eq.false');
            search = search.or(`current_location.ilike.%${city}%,place_of_birth.ilike.%${city}%`);
        }
        if (gender && ['male', 'female', 'other', 'unknown'].includes(gender)) {
            search = search.eq('gender', gender);
        }
        if (birthYear.length === 4) {
            search = search.or('hide_birth_date.is.null,hide_birth_date.eq.false');
            search = search.or(`birth_date.ilike.${birthYear}%,date_of_birth.ilike.${birthYear}%`);
        }
        const { data, error } = await search.limit(100);

        if (error) throw error;
        
        const filtered = (data || []).filter(p => {
            const settings = p.family_spaces?.settings || {};
            return settings.lineageVisibility !== false;
        }).map(p => {
            const { family_spaces, ...rest } = p;
            if (rest.hide_birth_date) {
                rest.birth_date = null;
                rest.date_of_birth = null;
            }
            if (rest.hide_location) {
                rest.current_location = null;
                rest.place_of_birth = null;
            }
            return rest;
        });

        res.json(filtered);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get a public person's basic profile.
 */
export const getPublicPerson = async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('persons')
            .select('id, full_name, chinese_name, avatar_url, birth_date, gender, bio')
            .eq('id', id)
            .eq('privacy_mode', 'public')
            .single();

        if (error) throw error || new Error('Person not found or private');
        res.json(data);
    } catch (err) {
        res.status(404).json({ error: err.message });
    }
};
