import { supabase } from '../config/supabaseClient.js';
import { storageClient } from '../config/storageClient.js';
import { canManagePost, canUserSeePost, isPostUuid, publicPostAllowed } from '../utils/postSettings.js';
import { canManageFamilyRoles, normalizeFamilyRole } from '../utils/familyRolePolicy.js';

const MEDIA_BUCKET = 'post-media';

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

async function result(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data;
}

function isActive(row) {
    return row && (!row.status || row.status === 'active');
}

function isPostModerator(role) {
    const normalized = normalizeFamilyRole(role);
    return canManageFamilyRoles(normalized);
}

async function connectionsFor(ids) {
    const peers = new Map();
    if (!ids.length) return peers;
    const [a, b] = await Promise.all(['family_a_id', 'family_b_id'].map(field =>
        result(supabase.from('family_connections').select('family_a_id,family_b_id')
            .eq('status', 'connected').in(field, ids))
    ));
    for (const { family_a_id: left, family_b_id: right } of [...a, ...b]) {
        if (!peers.has(left)) peers.set(left, new Set());
        if (!peers.has(right)) peers.set(right, new Set());
        peers.get(left).add(right);
        peers.get(right).add(left);
    }
    return peers;
}

export async function postAudienceContext(userId, posts) {
    const originIds = [...new Set(posts.map(post => post.family_space_id).filter(Boolean))];
    const connectedOrigins = [...new Set(posts.filter(post => post.visibility === 'connected_families')
        .map(post => post.family_space_id).filter(Boolean))];
    const ids = [...new Set([...originIds, ...posts.flatMap(post => post.audience_family_ids || [])])];
    const [memberRows, spaceRows, connections, staffRows] = await Promise.all([
        ids.length ? result(supabase.from('family_memberships').select('family_space_id,branch_id,status,role')
            .eq('user_id', userId).in('family_space_id', ids)) : [],
        ids.length ? result(supabase.from('family_spaces').select('id,visibility,settings,status').in('id', ids)) : [],
        connectionsFor(connectedOrigins),
        ids.length ? result(supabase.from('family_space_staff').select('family_space_id,role,is_active')
            .eq('user_id', userId).in('family_space_id', ids)) : []
    ]);
    const activeMembers = memberRows.filter(isActive);
    const moderatedFamilies = new Set();
    const branchModerators = new Map();
    for (const membership of activeMembers) {
        const role = normalizeFamilyRole(membership.role);
        if (isPostModerator(role)) moderatedFamilies.add(membership.family_space_id);
        else if (role === 'branch-admin' && membership.branch_id) {
            branchModerators.set(membership.family_space_id, membership.branch_id);
        }
    }
    for (const staff of staffRows.filter(row => row && row.is_active !== false)) {
        const role = normalizeFamilyRole(staff.role);
        if (isPostModerator(role)) moderatedFamilies.add(staff.family_space_id);
    }
    return {
        userId,
        memberships: new Map(activeMembers.map(row => [row.family_space_id, row])),
        spaces: new Map(spaceRows.map(row => [row.id, row])),
        connections,
        moderatedFamilies,
        branchModerators
    };
}

export async function checkPostAccess(userId, postId) {
    if (!isPostUuid(postId)) fail(400, 'A valid post ID is required.');
    const post = await result(supabase.from('posts').select(
        'id,user_id,family_space_id,visibility,audience_branch_id,audience_family_ids,visibility_except_ids,visibility_allowed_ids,comment_permission,comment_allowed_ids,deleted_at,hidden_at,comments_locked'
    ).eq('id', postId).maybeSingle());
    if (!post || post.deleted_at) fail(404, 'Post not found.');
    const context = await postAudienceContext(userId, [post]);
    if (!canUserSeePost(post, context)) fail(403, 'You cannot view this post.');
    return { post, context };
}

async function authorSpace(userId, familyId) {
    if (!isPostUuid(familyId)) fail(400, 'A valid family space is required.');
    const [space, membership] = await Promise.all([
        result(supabase.from('family_spaces').select('id,status,visibility,settings').eq('id', familyId).maybeSingle()),
        result(supabase.from('family_memberships').select('branch_id,status')
            .eq('family_space_id', familyId).eq('user_id', userId).maybeSingle())
    ]);
    if (!space || space.status === 'suspended' || !isActive(membership)) {
        fail(403, 'An active membership in this family is required.');
    }
    return { space, membership };
}

async function connectedSpaces(familyId) {
    const ids = [...((await connectionsFor([familyId])).get(familyId) || [])];
    if (!ids.length) return [];
    const peers = await result(supabase.from('family_spaces').select('id,name,status').in('id', ids).order('name'));
    return peers.filter(space => space.status !== 'suspended');
}

export async function postAudienceOptions(userId, familyId) {
    const { space, membership } = await authorSpace(userId, familyId);
    return {
        can_post_public: publicPostAllowed(space),
        has_branch: Boolean(membership.branch_id),
        connected_families: await connectedSpaces(familyId)
    };
}

export async function resolvePostAudience(userId, familyId, visibility, selectedFamilies) {
    const { space, membership } = await authorSpace(userId, familyId);
    if (visibility === 'public' && !publicPostAllowed(space)) {
        fail(403, 'Public posts are disabled for this family.');
    }
    if (visibility === 'branch' && !membership.branch_id) fail(400, 'Join a branch to use Branch visibility.');
    if (visibility === 'connected_families') {
        const peers = new Set((await connectedSpaces(familyId)).map(peer => peer.id));
        if (!selectedFamilies.length || selectedFamilies.some(id => !peers.has(id))) {
            fail(400, 'Select at least one confirmed connected family.');
        }
    }
    return {
        audience_branch_id: visibility === 'branch' ? membership.branch_id : null,
        audience_family_ids: visibility === 'connected_families' ? selectedFamilies : []
    };
}

export async function uploadPostMedia(path, buffer, contentType) {
    const bucket = await result(storageClient.storage.getBucket(MEDIA_BUCKET));
    if (bucket.public !== false) throw new Error('Post media storage must be private.');
    await result(storageClient.storage.from(MEDIA_BUCKET).upload(path, buffer, { contentType }));
    return path;
}

export async function postsWithMedia(posts) {
    const paths = [...new Set(posts.flatMap(post => post.private_media_paths || []))];
    const links = new Map();
    for (let offset = 0; offset < paths.length; offset += 100) {
        try {
            const signed = await result(storageClient.storage.from(MEDIA_BUCKET)
                .createSignedUrls(paths.slice(offset, offset + 100), 3600));
            for (const item of signed || []) {
                if (item.path && item.signedUrl) links.set(item.path, item.signedUrl);
            }
        } catch (error) {
            console.error('[Post media] Could not sign attachments:', error.message);
        }
    }
    return posts.map(({ private_media_paths, ...post }) => private_media_paths?.length
        ? { ...post, media_urls: private_media_paths.map(path => links.get(path)).filter(Boolean) }
        : post);
}

export async function visiblePostPage(query, userId, page, limit) {
    const skip = (page - 1) * limit;
    const visible = [];
    let seen = 0;
    const batchSize = 100;
    for (let offset = 0; visible.length < limit; offset += batchSize) {
        const rows = await result(query().range(offset, offset + batchSize - 1));
        if (!rows.length) break;
        const context = await postAudienceContext(userId, rows);
        for (const post of rows) {
            if (canUserSeePost(post, context)) {
                const isAuthor = post.user_id === userId;
                if (seen++ >= skip) {
                    visible.push({
                        ...post,
                        viewer_is_author: isAuthor,
                        viewer_can_moderate: !isAuthor && canManagePost(post, context)
                    });
                }
            }
            if (visible.length === limit) break;
        }
        if (rows.length < batchSize) break;
    }
    return visible;
}
