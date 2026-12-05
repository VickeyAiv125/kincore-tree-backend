import { supabase } from '../../config/supabaseClient.js';
import { logActivity } from '../../utils/logger.js';
import { randomUUID } from 'node:crypto';
import { createNotification } from '../../shared/controllers/notificationController.js';
import {
    parsePostSettingsBody,
    settingsFromPost,
    canManagePost,
    canUserSeePost,
    canUserCommentOnPost,
    normalizeVisibility,
    isPostUuid
} from '../../utils/postSettings.js';
import multer from 'multer';
import { checkPostAccess, postAudienceOptions, postAudienceContext, resolvePostAudience,
    uploadPostMedia, postsWithMedia, visiblePostPage } from '../../services/postAudienceService.js';

const postSettingsFields = 'id,user_id,family_space_id,visibility,audience_branch_id,audience_family_ids,comment_permission,visibility_except_ids,visibility_allowed_ids,comment_allowed_ids';
const pageNumber = (value, defaultValue, max) => Math.max(1, Math.min(max, parseInt(value, 10) || defaultValue));

export const getAudienceOptions = async (req, res) => {
    try {
        res.json(await postAudienceOptions(req.user.id, req.query.family_space_id));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};
import { recordRewardSubmission } from '../../services/rewardSubmissionService.js';

// Multer setup for post media uploads (images/videos)
const storage = multer.memoryStorage();
export const upload = multer({
    storage,
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB for videos
    fileFilter: (req, file, cb) => {
        const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime'];
        if (allowed.includes(file.mimetype)) cb(null, true);
        else cb(new Error('Only images and videos allowed.'));
    }
});

/**
 * GET Feed — family posts + stories bar
 * PRD Section 13: chronological, no algorithmic ranking
 * Visibility follows the post audience, membership and active family connections.
 */
export const getPosts = async (req, res) => {
    try {
        const { family_space_id, visibility } = req.query;
        if (!isPostUuid(family_space_id)) return res.status(400).json({ error: 'A valid family space is required.' });
        const familyId = family_space_id.toLowerCase();
        const page = pageNumber(req.query.page, 1, 10000);
        const limit = pageNumber(req.query.limit, 20, 1000);
        const filter = normalizeVisibility(visibility, null);
        if (visibility && !filter) return res.status(400).json({ error: 'Invalid visibility option.' });

        const query = () => {
            let builder = supabase.from('posts').select(`
                *, users:users!user_id (id, first_name, last_name, avatar_url),
                comments (id, content, created_at, users(first_name, last_name, avatar_url)),
                reactions (id, type, user_id)
            `).or(`family_space_id.eq.${familyId},and(visibility.eq.connected_families,audience_family_ids.cs.{${familyId}})`)
                .is('deleted_at', null).order('is_pinned', { ascending: false })
                .order('created_at', { ascending: false }).order('id', { ascending: false });
            if (filter) builder = builder.eq('visibility', filter);
            return builder;
        };
        const posts = await visiblePostPage(query, req.user.id, page, limit);
        res.json({ posts: await postsWithMedia(posts), page, limit });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET Reels — returns only posts with post_type = 'reel'
 */
export const getReels = async (req, res) => {
    try {
        const { family_space_id } = req.query;
        const page = pageNumber(req.query.page, 1, 10000);
        const limit = pageNumber(req.query.limit, 10, 50);
        const search = String(req.query.query || '').trim().slice(0, 100).replace(/[%_,]/g, '');
        if (family_space_id && !isPostUuid(family_space_id)) {
            return res.status(400).json({ error: 'A valid family space is required.' });
        }
        const query = () => {
            let builder = supabase.from('posts').select(`
                *, users:users!user_id (id, first_name, last_name, avatar_url),
                comments (id), reactions (id, type, user_id)
            `).eq('post_type', 'reel').is('deleted_at', null)
                .order('created_at', { ascending: false }).order('id', { ascending: false });
            if (search) builder = builder.ilike('content', `%${search}%`);
            if (family_space_id) {
                const familyId = family_space_id.toLowerCase();
                builder = builder.or(`family_space_id.eq.${familyId},and(visibility.eq.connected_families,audience_family_ids.cs.{${familyId}})`);
            }
            return builder;
        };
        const visible = await visiblePostPage(query, req.user.id, page, limit);
        const data = await postsWithMedia(visible);

        // Map data to match Flutter app expectations (ReelsController)
        const formatted = data.map(post => ({
            id: post.id,
            videoUrl: post.media_urls?.[0] || '',
            user: `${post.users?.first_name || ''} ${post.users?.last_name || ''}`.trim(),
            userPic: post.users?.avatar_url || '',
            likes: post.reactions?.length || 0,
            isLiked: (post.reactions || []).some(r => r.user_id === req.user.id),
            comments: (post.comments?.length || 0).toString(),
            description: post.content,
            audio: 'Original Audio', // Static for now as per app
            created_at: post.created_at
        }));

        res.json(formatted);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST Create Post with optional media upload
 * Screen: "Create Post" — text + "Add media" button + "Tag people"
 * PRD Section 13: post types = text | media | event | milestone | product
 *
 * Accepts multipart/form-data:
 *   file[]         — optional, up to 5 images/videos (field name: 'media')
 *   content        — text body ("What's on your mind?")
 *   family_space_id
 *   visibility     — family | branch | connected_families | public (default: family)
 *   audience_family_ids — selected connected family IDs (JSON array)
 *   comment_permission — audience | family | author_only (default: audience)
 *   post_type      — text | media | event | milestone | product (default: text)
 *   tagged_users   — JSON array of user IDs e.g. ["uuid1","uuid2"]
 */
export const createPost = async (req, res) => {
    try {
        const { family_space_id, content, post_type, tagged_users } = req.body;
        const { user } = req;

        if (!family_space_id) return res.status(400).json({ error: 'family_space_id is required' });

        // Ensure there is something to post (text or media)
        if (!content && (!req.files || req.files.length === 0)) {
            return res.status(400).json({ error: 'Content or media is required to create a post.' });
        }

        const settings = parsePostSettingsBody(req.body);
        if (settings.errors.length) {
            return res.status(400).json({ error: settings.errors.join('; ') });
        }

        const visibility = settings.visibility
            || normalizeVisibility(req.body.visibility, 'family')
            || 'family';
        const comment_permission = settings.comment_permission || 'audience';
        const audience = await resolvePostAudience(user.id, family_space_id, visibility, settings.audience_family_ids);

        // Upload media files to Supabase storage
        const privateMedia = [];
        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const ext = file.originalname.split('.').pop().toLowerCase();
                const path = `${family_space_id}/${user.id}/${randomUUID()}.${ext}`;
                privateMedia.push(await uploadPostMedia(path, file.buffer, file.mimetype));
            }
        }

        // Parse tagged users
        let tags = [];
        if (tagged_users) {
            try { tags = JSON.parse(tagged_users); } catch { tags = []; }
        }

        // Determine Post Type based on media mimetypes & extensions (AI categorization)
        let final_post_type = post_type || 'text';
        if (req.files && req.files.length > 0) {
            const videoExtensions = ['.mp4', '.mov', '.avi', '.mkv', '.webm'];
            const hasVideo = req.files.some(file => {
                const isVideoMime = file.mimetype.startsWith('video/');
                const isVideoExt = videoExtensions.some(ext => file.originalname.toLowerCase().endsWith(ext));
                return isVideoMime || isVideoExt;
            });

            final_post_type = hasVideo ? 'reel' : 'media';
        }

        console.log(`[PostCreate] Final Type: ${final_post_type} | Files: ${req.files?.length || 0}`);

        const { data, error } = await supabase
            .from('posts')
            .insert({
                user_id: user.id,
                family_space_id,
                content: content || '',
                post_type: final_post_type,
                private_media_paths: privateMedia,
                tagged_users: tags.length > 0 ? tags : null,
                visibility,
                ...audience,
                comment_permission,
                visibility_except_ids: settings.visibility_except_ids,
                visibility_allowed_ids: settings.visibility_allowed_ids,
                comment_allowed_ids: settings.comment_allowed_ids
            })
            .select()
            .single();

        if (error) throw error;
        await logActivity(user.id, 'CREATE_POST', 'posts', data.id, null, data);
        await recordRewardSubmission({ userId: user.id, familySpaceId: family_space_id,
            actionType: 'family_post', sourceType: 'posts', sourceId: data.id });

        if (visibility === 'family' || visibility === 'public') {
            const { dispatchNotification } = await import('../../services/notificationService.js');
            dispatchNotification(
                family_space_id,
                'New content posted',
                'New family content',
                'A new post was published in your family space.'
            ).catch(() => {});
        }

        const [created] = await postsWithMedia([data]);
        res.status(201).json(created);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET /api/posts/:id/settings — who can see / who can comment
 */
export const getPostSettings = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;

        const { data: post, error } = await supabase
            .from('posts')
            .select(postSettingsFields)
            .eq('id', id)
            .is('deleted_at', null)
            .maybeSingle();

        if (error) throw error;
        if (!post) return res.status(404).json({ error: 'Post not found' });
        if (post.user_id !== user.id) return res.status(403).json({ error: 'Not your post' });

        res.json(settingsFromPost(post));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * PUT /api/posts/:id/settings — update visibility + comment rules
 */
export const updatePostSettings = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;

        const { data: post, error: findErr } = await supabase
            .from('posts')
            .select(postSettingsFields)
            .eq('id', id)
            .is('deleted_at', null)
            .maybeSingle();

        if (findErr) throw findErr;
        if (!post) return res.status(404).json({ error: 'Post not found' });
        if (post.user_id !== user.id) return res.status(403).json({ error: 'Not your post' });

        const settings = parsePostSettingsBody(req.body);
        if (settings.errors.length) {
            return res.status(400).json({ error: settings.errors.join('; ') });
        }

        const patch = {};
        if (settings.visibility || req.body.audience_family_ids != null) {
            patch.visibility = settings.visibility || post.visibility;
            const selected = req.body.audience_family_ids != null ? settings.audience_family_ids : post.audience_family_ids || [];
            const audience = await resolvePostAudience(user.id, post.family_space_id, patch.visibility, selected);
            if (patch.visibility === 'branch' && post.visibility === 'branch' && post.audience_branch_id) {
                audience.audience_branch_id = post.audience_branch_id;
            }
            Object.assign(patch, audience);
        }
        if (settings.comment_permission) patch.comment_permission = settings.comment_permission;
        if (
            req.body.visibility_except_ids != null
            || req.body.friends_except_ids != null
            || req.body.except_user_ids != null
        ) {
            patch.visibility_except_ids = settings.visibility_except_ids;
        }
        if (
            req.body.visibility_allowed_ids != null
            || req.body.specific_friends_ids != null
            || req.body.allowed_user_ids != null
        ) {
            patch.visibility_allowed_ids = settings.visibility_allowed_ids;
        }
        if (
            req.body.comment_allowed_ids != null
            || req.body.chosen_friends_ids != null
        ) {
            patch.comment_allowed_ids = settings.comment_allowed_ids;
        }

        if (!Object.keys(patch).length) {
            return res.status(400).json({ error: 'No settings fields provided' });
        }

        const { data, error } = await supabase
            .from('posts')
            .update(patch)
            .eq('id', id)
            .select(postSettingsFields)
            .single();

        if (error) throw error;
        await logActivity(user.id, 'UPDATE_POST_SETTINGS', 'posts', id, post, data);
        res.json(settingsFromPost(data));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

async function loadPostForManagement(postId, userId) {
    if (!isPostUuid(postId)) {
        throw Object.assign(new Error('A valid post ID is required.'), { status: 400 });
    }
    const { data: post, error } = await supabase
        .from('posts')
        .select('*')
        .eq('id', postId)
        .is('deleted_at', null)
        .maybeSingle();
    if (error) throw error;
    if (!post) throw Object.assign(new Error('Post not found.'), { status: 404 });

    const context = await postAudienceContext(userId, [post]);
    if (context.spaces.get(post.family_space_id)?.status === 'suspended') {
        throw Object.assign(new Error('This family space is suspended.'), { status: 403 });
    }
    if (!canManagePost(post, context)) {
        throw Object.assign(new Error('You cannot manage this post.'), { status: 403 });
    }
    return post;
}

/**
 * PATCH /api/posts/:id — edit post text (owner or family moderator).
 */
export const updatePost = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;
        const post = await loadPostForManagement(id, user.id);
        const content = typeof req.body?.content === 'string' ? req.body.content.trim() : null;
        if (content === null) return res.status(400).json({ error: 'content is required' });
        if (content.length > 10000) return res.status(400).json({ error: 'Post text cannot exceed 10,000 characters.' });
        const hasMedia = (Array.isArray(post.media_urls) && post.media_urls.length > 0)
            || (Array.isArray(post.private_media_paths) && post.private_media_paths.length > 0);
        if (!content && !hasMedia) return res.status(400).json({ error: 'A post must contain text or media.' });

        const { data, error } = await supabase.from('posts')
            .update({ content, edited_at: new Date().toISOString() })
            .eq('id', id)
            .is('deleted_at', null)
            .select('id,content,edited_at')
            .single();
        if (error) throw error;

        logActivity(user.id, 'EDIT_POST', 'posts', id, req.ip || null, {
            family_space_id: post.family_space_id,
            edited_fields: ['content']
        });
        res.json({ message: 'Post updated.', post: data });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * PATCH /api/posts/:id/moderation — pin, hide, or lock comments.
 */
export const updatePostModeration = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;
        const { action, enabled } = req.body || {};
        if (!['pin', 'hide', 'lock_comments'].includes(action) || typeof enabled !== 'boolean') {
            return res.status(400).json({ error: 'Provide a supported moderation action and boolean enabled value.' });
        }

        const post = await loadPostForManagement(id, user.id);
        const now = new Date().toISOString();
        const patch = action === 'pin'
            ? { is_pinned: enabled, pinned_at: enabled ? now : null, pinned_by: enabled ? user.id : null }
            : action === 'hide'
                ? { hidden_at: enabled ? now : null, hidden_by: enabled ? user.id : null }
                : { comments_locked: enabled };

        const { data, error } = await supabase.from('posts')
            .update(patch)
            .eq('id', id)
            .is('deleted_at', null)
            .select('id,is_pinned,pinned_at,hidden_at,comments_locked')
            .single();
        if (error) throw error;

        const actionName = action === 'lock_comments'
            ? `${enabled ? '' : 'UN'}LOCK_POST_COMMENTS`
            : `${enabled ? '' : 'UN'}${action.toUpperCase()}_POST`;
        logActivity(user.id, actionName, 'posts', id, req.ip || null, {
            family_space_id: post.family_space_id,
            enabled
        });
        res.json({ message: 'Post moderation updated.', post: data });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * DELETE Post (soft delete)
 */
export const deletePost = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;
        const post = await loadPostForManagement(id, user.id);
        const { error } = await supabase.from('posts').update({ deleted_at: new Date().toISOString() })
            .eq('id', id).is('deleted_at', null);
        if (error) throw error;
        logActivity(user.id, 'DELETE_POST', 'posts', id, req.ip || null, {
            family_space_id: post.family_space_id,
            soft_delete: true
        });
        res.json({ message: 'Post deleted' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST Toggle Reaction on a post (like/heart etc.)
 * PRD: heart ❤️ is shown in the feed screenshot
 */
export const addReaction = async (req, res) => {
    try {
        const { post_id, type } = req.body;
        const { user } = req;
        const { post } = await checkPostAccess(user.id, post_id);

        const { data: existing } = await supabase
            .from('reactions')
            .select('id')
            .eq('post_id', post_id)
            .eq('user_id', user.id)
            .maybeSingle();

        if (existing) {
            await supabase.from('reactions').delete().eq('id', existing.id);
            return res.json({ message: 'Reaction removed', action: 'removed' });
        }

        const { data, error } = await supabase
            .from('reactions')
            .insert({ post_id, user_id: user.id, type: type || 'heart' })
            .select()
            .single();

        if (error) throw error;

        // ── TRIGGER NOTIFICATION (Except if reacting to own post) ──
        if (post.user_id !== user.id) {
            const { data: sender } = await supabase.from('users').select('first_name').eq('id', user.id).single();
            await createNotification({
                user_id: post.user_id,
                type: 'POST_REACTION',
                title: 'New Reaction',
                message: `${sender?.first_name || 'Someone'} reacted to your post`,
                metadata: { post_id }
            });
        }

        res.json({ ...data, action: 'added' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST Add comment to a post
 */
export const addComment = async (req, res) => {
    try {
        const post_id = req.body.post_id || req.params.id;
        const { content } = req.body;
        const { user } = req;

        if (!post_id) return res.status(400).json({ error: 'post_id is required' });
        if (!content || !String(content).trim()) {
            return res.status(400).json({ error: 'content is required' });
        }

        const { post, context } = await checkPostAccess(user.id, post_id);
        if (post.comments_locked === true) {
            return res.status(423).json({ error: 'Comments are locked for this post.' });
        }
        if (!canUserCommentOnPost(post, context)) {
            return res.status(403).json({ error: 'You cannot comment on this post' });
        }

        const { data, error } = await supabase
            .from('comments')
            .insert({ post_id, user_id: user.id, content })
            .select()
            .single();
        if (error) throw error;

        // ── TRIGGER NOTIFICATION (Except if commenting on own post) ──
        if (post.user_id !== user.id) {
            const { data: sender } = await supabase.from('users').select('first_name').eq('id', user.id).single();
            await createNotification({
                user_id: post.user_id,
                type: 'POST_COMMENT',
                title: 'New Comment',
                message: `${sender?.first_name || 'Someone'} commented on your post`,
                metadata: { post_id, comment_id: data.id }
            });
        }

        res.status(201).json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET Comments for a post
 */
export const getComments = async (req, res) => {
    try {
        const { id } = req.params;
        await checkPostAccess(req.user.id, id);
        const { data, error } = await supabase
            .from('comments')
            .select('*, users(first_name, last_name, avatar_url)')
            .eq('post_id', id)
            .order('created_at', { ascending: true });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * DELETE Comment
 */
export const deleteComment = async (req, res) => {
    try {
        const { id } = req.params;
        const { user } = req;
        const { data: comment } = await supabase.from('comments').select('user_id').eq('id', id).maybeSingle();
        if (!comment) return res.status(404).json({ error: 'Comment not found' });
        if (comment.user_id !== user.id) return res.status(403).json({ error: 'Not your comment' });
        await supabase.from('comments').delete().eq('id', id);
        res.json({ message: 'Comment deleted' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST Bookmark a post (toggle)
 * PRD: bookmark icon visible on each post card in feed
 */
export const toggleBookmark = async (req, res) => {
    try {
        const { post_id } = req.body;
        const { user } = req;
        await checkPostAccess(user.id, post_id);

        const { data: existing } = await supabase
            .from('bookmarks')
            .select('id')
            .eq('post_id', post_id)
            .eq('user_id', user.id)
            .maybeSingle();

        if (existing) {
            await supabase.from('bookmarks').delete().eq('id', existing.id);
            return res.json({ message: 'Bookmark removed', bookmarked: false });
        }

        await supabase.from('bookmarks').insert({ post_id, user_id: user.id });
        res.json({ message: 'Post bookmarked', bookmarked: true });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * GET My bookmarked posts
 */
export const getBookmarks = async (req, res) => {
    try {
        const { user } = req;
        const { data, error } = await supabase
            .from('bookmarks')
            .select('*, posts(*, users:users!user_id(first_name, last_name, avatar_url))')
            .eq('user_id', user.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        const rows = data || [];
        const context = await postAudienceContext(user.id, rows.map(row => row.posts).filter(Boolean));
        const visible = rows.filter(row => canUserSeePost(row.posts, context));
        const posts = await postsWithMedia(visible.map(row => row.posts));
        res.json(visible.map((row, index) => ({ ...row, posts: posts[index] })));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * POST Report a post (moderation)
 * PRD Section 13: report/block support
 */
export const reportPost = async (req, res) => {
    try {
        const { post_id, reason } = req.body;
        const { user } = req;
        const { post } = await checkPostAccess(user.id, post_id);
        if (post.user_id === user.id) {
            return res.status(400).json({ error: 'You cannot report your own post.' });
        }
        const { data, error } = await supabase
            .from('abuse_reports')
            .insert({ 
                target_id: post_id,
                target_type: 'post',
                reporter_id: user.id, 
                reason: reason || 'Inappropriate Content',
                status: 'pending'
            })
            .select()
            .single();
        if (error) throw error;

        await logActivity(user.id, 'SUBMIT_ABUSE_REPORT', 'abuse_reports', data.id, req.ip || null, {
            target_type: 'post',
            target_id: post_id,
            reason
        });

        try {
            if (post?.family_space_id) {
                const { dispatchNotification } = await import('../../services/notificationService.js');
                dispatchNotification(
                    post.family_space_id,
                    'Abuse report',
                    'New abuse report',
                    reason || 'A post was reported for moderation.',
                    undefined,
                    { channel: 'abuse' }
                ).catch(() => {});
            }
        } catch (_) { /* non-blocking */ }

        res.status(201).json({ message: 'Post reported', report: data });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};
