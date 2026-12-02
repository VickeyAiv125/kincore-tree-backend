import { supabase } from '../config/supabaseClient.js';

// A successful contribution creates one review request. No wallet credit occurs here.
export const recordRewardSubmission = async ({ userId, familySpaceId, actionType, sourceType, sourceId }) => {
    if (!userId || !sourceId) return;
    const { error } = await supabase.from('kcc_reward_submissions').upsert({
        user_id: userId,
        family_space_id: familySpaceId || null,
        action_type: actionType,
        source_type: sourceType,
        source_id: sourceId,
        status: 'pending'
    }, { onConflict: 'user_id,action_type,source_type,source_id', ignoreDuplicates: true });
    if (error) console.error('[KCC_REWARD] Could not record pending submission:', error.message);
};
