/**
 * Post Settings helpers — visibility + who can comment.
 * New posts use family audiences. Existing saved audience values remain readable.
 */

export const FAMILY_POST_AUDIENCES = ['family', 'branch', 'connected_families', 'public'];
export const POST_VISIBILITY = [
    'public',
    'friends',
    'friends_except',
    'specific_friends',
    'family',
    'branch',
    'connected_families'
];

export const FAMILY_COMMENT_PERMISSIONS = ['audience', 'family', 'author_only'];
export const COMMENT_PERMISSIONS = [...FAMILY_COMMENT_PERMISSIONS, 'followers', 'friends', 'chosen_friends'];

const VISIBILITY_ALIASES = {
    Public: 'public',
    public: 'public',
    Friends: 'friends',
    friends: 'friends',
    family: 'family',
    Family: 'family',
    branch: 'branch',
    me: 'friends_except',
    friends_except: 'friends_except',
    friendsExcept: 'friends_except',
    sf: 'specific_friends',
    specific_friends: 'specific_friends',
    specificFriends: 'specific_friends'
};

const COMMENT_ALIASES = {
    followers: 'followers',
    Followers: 'followers',
    followers_only: 'followers',
    Friends: 'friends',
    friends: 'friends',
    'Chosen Friends': 'chosen_friends',
    chosen_friends: 'chosen_friends',
    chosenFriends: 'chosen_friends'
};

const asIdArray = (value) => {
    if (value == null || value === '') return [];
    let raw = value;
    if (typeof raw === 'string') {
        try {
            raw = JSON.parse(raw);
        } catch {
            raw = raw.split(',').map((s) => s.trim()).filter(Boolean);
        }
    }
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.map((id) => String(id)).filter(Boolean))];
};

export const normalizeVisibility = (value, fallback = 'family') => {
    if (value == null || value === '') return fallback;
    const key = String(value).trim();
    const mapped = VISIBILITY_ALIASES[key] || key.toLowerCase();
    return POST_VISIBILITY.includes(mapped) ? mapped : null;
};

export const normalizeCommentPermission = (value, fallback = 'friends') => {
    if (value == null || value === '') return fallback;
    const key = String(value).trim();
    const mapped = COMMENT_ALIASES[key] || key.toLowerCase();
    return COMMENT_PERMISSIONS.includes(mapped) ? mapped : null;
};

export const parsePostSettingsBody = (body = {}) => {
    const visibility = normalizeVisibility(
        body.visibility ?? body.who_can_see,
        null
    );
    const comment_permission = normalizeCommentPermission(
        body.comment_permission ?? body.who_can_comment ?? body.commentPrivacy,
        null
    );

    const errors = [];
    const audience_family_ids = asIdArray(body.audience_family_ids).map(id => id.toLowerCase());
    if (audience_family_ids.length > 50 || audience_family_ids.some(id => !isPostUuid(id))) {
        errors.push('Invalid connected family selection.');
    }
    if (body.visibility != null || body.who_can_see != null) {
        if (!visibility) errors.push('Invalid visibility option');
    }
    if (
        body.comment_permission != null
        || body.who_can_comment != null
        || body.commentPrivacy != null
    ) {
        if (!comment_permission) errors.push('Invalid comment_permission option');
    }

    return {
        errors,
        visibility,
        comment_permission,
        audience_family_ids: [...new Set(audience_family_ids)],
        visibility_except_ids: asIdArray(
            body.visibility_except_ids ?? body.friends_except_ids ?? body.except_user_ids
        ),
        visibility_allowed_ids: asIdArray(
            body.visibility_allowed_ids ?? body.specific_friends_ids ?? body.allowed_user_ids
        ),
        comment_allowed_ids: asIdArray(
            body.comment_allowed_ids ?? body.chosen_friends_ids
        )
    };
};

export const settingsFromPost = (post) => ({
    post_id: post.id,
    visibility: post.visibility || 'family',
    comment_permission: post.comment_permission || 'friends',
    visibility_except_ids: post.visibility_except_ids || [],
    visibility_allowed_ids: post.visibility_allowed_ids || [],
    comment_allowed_ids: post.comment_allowed_ids || [],
    audience_family_ids: post.audience_family_ids || [],
    options: { visibility: FAMILY_POST_AUDIENCES, comment_permission: FAMILY_COMMENT_PERMISSIONS }
});

export const isPostUuid = value => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export const publicPostAllowed = space =>
    Boolean(space && space.status !== 'suspended' &&
        (space.settings?.allow_public_posts ?? ['public', 'listed on marketplace'].includes(String(space.visibility).toLowerCase())) === true);

export const canManagePost = (post, context) => {
    if (!post || !context) return false;
    if (post.user_id === context.userId) return true;
    if (context.moderatedFamilies?.has(post.family_space_id)) return true;
    return post.visibility === 'branch'
        && Boolean(post.audience_branch_id)
        && context.branchModerators?.get(post.family_space_id) === post.audience_branch_id;
};

export const canUserSeePost = (post, context) => {
    if (!post || post.deleted_at) return false;
    const { userId, memberships, spaces, connections } = context;
    if (post.hidden_at && !canManagePost(post, context)) return false;
    const space = spaces.get(post.family_space_id);
    if (!space || space.status === 'suspended') return false;
    if (post.user_id === userId) return true;
    const membership = memberships.get(post.family_space_id);
    switch (String(post.visibility || 'family').toLowerCase()) {
    case 'public':
        return Boolean(membership) || publicPostAllowed(space);
    case 'family':
    case 'friends':
        return Boolean(membership);
    case 'branch':
        return Boolean(post.audience_branch_id && membership?.branch_id === post.audience_branch_id);
    case 'connected_families': {
        const peers = connections.get(post.family_space_id);
        return (post.audience_family_ids || []).some(id =>
            memberships.has(id) && peers?.has(id) && spaces.has(id) && spaces.get(id).status !== 'suspended');
    }
    case 'friends_except':
        return Boolean(membership) && !(post.visibility_except_ids || []).includes(userId);
    case 'specific_friends':
        return (post.visibility_allowed_ids || []).includes(userId);
    default:
        return false;
    }
};

export const canUserCommentOnPost = (post, context) => {
    if (!canUserSeePost(post, context)) return false;
    if (post.comments_locked === true) return false;
    if (post.user_id === context.userId) return true;
    switch (String(post.comment_permission || 'audience').toLowerCase()) {
    case 'audience':
    case 'followers':
    case 'friends':
        return true;
    case 'family':
        return context.memberships.has(post.family_space_id);
    case 'chosen_friends':
        return (post.comment_allowed_ids || []).includes(context.userId);
    default:
        return false;
    }
};
