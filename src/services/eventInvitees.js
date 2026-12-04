import { supabase } from '../config/supabaseClient.js';

const isActive = (row) => (row.status || 'active').toLowerCase() === 'active';

export async function loadEventInvitees(familyId, viewerId, { organizerId = viewerId, eventId } = {}) {
    if (!familyId || typeof familyId !== 'string') {
        throw Object.assign(new Error('family_space_id is required'), { status: 400 });
    }
    const { data: memberships, error: membershipError } = await supabase
        .from('family_memberships')
        .select('user_id, status')
        .eq('family_space_id', familyId);
    if (membershipError) throw membershipError;

    const activeIds = new Set(memberships.filter(isActive).map(({ user_id }) => user_id));
    if (!activeIds.has(viewerId)) {
        throw Object.assign(new Error('You do not have access to this family space'), { status: 403 });
    }
    if (eventId) {
        const { data, error } = await supabase.from('events')
            .select('creator_id').eq('family_space_id', familyId).eq('id', eventId).maybeSingle();
        if (error) throw error;
        if (!data) {
            throw Object.assign(new Error('Event not found in this family space'), { status: 404 });
        }
        organizerId = data.creator_id;
    }
    activeIds.delete(viewerId);
    activeIds.delete(organizerId);
    activeIds.delete(null);
    if (!activeIds.size) return { members: [], aliases: new Map() };

    const [profiles, accounts] = await Promise.all([
        supabase.from('persons')
            .select('id, full_name, avatar_url, claimed_by, status, created_at')
            .eq('family_space_id', familyId)
            .not('claimed_by', 'is', null)
            .order('created_at')
            .order('id'),
        supabase.from('users').select('id, first_name, last_name, avatar_url')
            .in('id', [...activeIds])
    ]);
    if (profiles.error) throw profiles.error;
    if (accounts.error) throw accounts.error;

    const activeProfiles = new Map();
    const hiddenAccounts = new Set();
    const aliases = new Map();
    for (const profile of profiles.data) {
        const userId = profile.claimed_by;
        if (!activeIds.has(userId)) continue;
        if (profile.status === 'deleted') {
            hiddenAccounts.add(userId);
        } else if (isActive(profile)) {
            if (!activeProfiles.has(userId)) activeProfiles.set(userId, profile);
            aliases.set(profile.id, userId);
        }
    }

    const members = [];
    for (const account of accounts.data) {
        const profile = activeProfiles.get(account.id);
        // Match the tree's membership fallback, including its removed-node marker.
        if (!profile && hiddenAccounts.has(account.id)) continue;
        const accountName = [account.first_name, account.last_name].filter(Boolean).join(' ').trim();
        members.push({
            id: account.id,
            full_name: accountName || profile?.full_name || 'Family member',
            avatar_url: profile?.avatar_url || account.avatar_url,
            claimed_by: account.id
        });
        aliases.set(account.id, account.id);
    }
    members.sort((a, b) => a.full_name.localeCompare(b.full_name));
    return { members, aliases };
}

export async function resolveEventInvitees(rawIds, familyId, viewerId, organizerId) {
    if (rawIds == null) return undefined;
    let ids = rawIds;
    if (typeof ids === 'string') {
        try { ids = JSON.parse(ids); } catch { ids = ids.split(','); }
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
        throw Object.assign(new Error('Invalid invite list'), { status: 400 });
    }
    if (!ids.length) return [];
    const { aliases, members } = await loadEventInvitees(familyId, viewerId, { organizerId });
    const eligibleIds = new Set(members.map(({ id }) => id));
    return [...new Set(ids.map((id) => aliases.get(id.trim())).filter((id) => eligibleIds.has(id)))];
}
