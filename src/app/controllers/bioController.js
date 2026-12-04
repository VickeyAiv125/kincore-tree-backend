import { randomUUID } from 'node:crypto';
import { supabase } from '../../config/supabaseClient.js';
import { uploadFile, BUCKETS } from '../../config/storageClient.js';
import { upload } from '../../shared/controllers/mediaController.js';
import { recordRewardSubmission } from '../../services/rewardSubmissionService.js';
import { accessFamilyHistory } from './familyHistoryController.js';

const fields = '*, users(first_name, last_name, avatar_url)';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

function route(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (error) {
            const status = error.status || { PT400: 400, PT404: 404, PT409: 409, '23505': 409 }[error.code] || 500;
            if (status === 500) console.error('[Family Bio]', error.code || error.message);
            res.status(status).json({ error: status === 500 ? 'The bio could not be loaded or saved.' : error.message });
        }
    };
}

async function getBio(id) {
    if (!uuid.test(id || '')) fail(400, 'Invalid bio ID.');
    const { data, error } = await supabase.from('family_bios').select(fields).eq('id', id).maybeSingle();
    if (error) throw error;
    if (!data) fail(404, 'Bio not found.');
    return data;
}

function version(value) {
    const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 2147483647) fail(400, 'Invalid bio version.');
    return parsed;
}

async function storyFields(body, familyId) {
    const result = {};
    for (const [key, max] of [['title', 255], ['location', 255], ['content', 50000], ['bio_period', 100]]) {
        const value = body?.[key];
        if (value != null && (typeof value !== 'string' || value.trim().length > max)) {
            fail(400, `Invalid ${key}. Maximum length is ${max}.`);
        }
        result[key] = value?.trim() || null;
    }
    if (!result.title) fail(400, 'Story name is required.');
    const date = body?.bio_date || null;
    if (date && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
        fail(400, 'Enter a valid historical date.');
    }
    result.bio_date = date;
    result.next_chapter_id = body?.next_chapter_id || null;
    if (result.next_chapter_id) {
        if (!uuid.test(result.next_chapter_id)) fail(400, 'Invalid next chapter.');
        const { data, error } = await supabase.from('family_history').select('id')
            .eq('id', result.next_chapter_id).eq('family_space_id', familyId).maybeSingle();
        if (error) throw error;
        if (!data) fail(400, 'Select a chapter from this family.');
    }
    return result;
}

async function uploadedMedia(req, scope) {
    const media = {};
    const prefix = `${scope.familyId}/bios/${scope.userId}-${randomUUID()}`;
    if (req.files?.cover_image?.length) {
        const file = req.files.cover_image[0];
        const ext = file.originalname.split('.').pop().toLowerCase();
        media.cover_image_url = await uploadFile(BUCKETS.MEDIA, `${prefix}-cover.${ext}`, file.buffer, file.mimetype);
    }
    if (req.files?.gallery?.length) {
        media.gallery_urls = [];
        for (const [index, file] of req.files.gallery.entries()) {
            const ext = file.originalname.split('.').pop().toLowerCase();
            media.gallery_urls.push(await uploadFile(BUCKETS.MEDIA, `${prefix}-${index}.${ext}`, file.buffer, file.mimetype));
        }
    }
    return media;
}

export const createBio = route(async (req, res) => {
    const scope = await accessFamilyHistory(req, req.params.family_space_id);
    const values = await storyFields(req.body, scope.familyId);
    const { data, error } = await supabase.from('family_bios').insert({
        ...values,
        ...await uploadedMedia(req, scope),
        family_space_id: scope.familyId,
        user_id: scope.userId,
        bio_status: 'pending',
        bio_version: 0
    }).select().single();
    if (error) throw error;
    res.status(201).json(data);
});

export const getBios = route(async (req, res) => {
    const scope = await accessFamilyHistory(req, req.params.family_space_id);
    const workflow = req.query.workflow === 'true';
    let query = supabase.from('family_bios').select(fields).eq('family_space_id', scope.familyId);
    if (!workflow) query = query.eq('bio_status', 'published');
    else if (!scope.canManage) query = query.or(`bio_status.eq.published,and(user_id.eq.${scope.userId},bio_status.in.(pending,rejected))`);
    const { data, error } = await query.order('created_at', { ascending: false });
    if (error) throw error;
    res.json(workflow ? { bios: data, can_manage: scope.canManage } : data);
});

export const getBioDetails = route(async (req, res) => {
    const bio = await getBio(req.params.id);
    const scope = await accessFamilyHistory(req, bio.family_space_id);
    const isAuthor = bio.user_id === scope.userId;
    if (bio.bio_status !== 'published' && !scope.canManage && !(isAuthor && bio.bio_status !== 'removed')) {
        fail(404, 'Bio not found.');
    }
    if (req.query.workflow !== 'true') return res.json(bio);

    const [changes, revisions, next] = await Promise.all([
        (scope.canManage || isAuthor)
            ? supabase.from('family_bio_changes').select('id, action, proposed, status, created_at')
                .eq('bio_id', bio.id).order('created_at', { ascending: false })
            : { data: [] },
        scope.canManage
            ? supabase.from('family_bio_revisions').select('version, action, created_at, snapshot')
                .eq('bio_id', bio.id).order('version', { ascending: false })
            : { data: [] },
        bio.next_chapter_id
            ? supabase.from('family_history').select('id,title,title_zh')
                .eq('family_space_id', scope.familyId).eq('id', bio.next_chapter_id).maybeSingle()
            : { data: null }
    ]);
    for (const result of [changes, revisions, next]) if (result.error) throw result.error;
    res.json({
        bio, changes: changes.data, revisions: revisions.data, next_chapter: next.data,
        can_manage: scope.canManage, can_request: (scope.canManage || isAuthor) && bio.bio_status === 'published'
    });
});

export const applyBioAction = route(async (req, res) => {
    const bio = await getBio(req.params.id);
    const scope = await accessFamilyHistory(req, bio.family_space_id);
    const { action, bio_version: expected, request_id: requestId, target_version: target, expected_version: current } = req.body || {};
    if (!['edit', 'remove', 'approve', 'reject', 'restore'].includes(action)) fail(400, 'Invalid bio action.');
    const requestEdit = action === 'edit' || action === 'remove';
    if (!scope.canManage && (!requestEdit || scope.userId !== bio.user_id)) fail(403, 'This action requires permission.');

    let payload = null;
    let requestedVersion = null;
    if (requestEdit) {
        requestedVersion = version(expected);
        if (bio.bio_status !== 'published' || requestedVersion !== bio.bio_version) {
            fail(409, 'The bio changed. Reload it and try again.');
        }
        if (action === 'edit') payload = {
            ...await storyFields(req.body, scope.familyId),
            ...await uploadedMedia(req, scope)
        };
    } else if (action === 'restore') {
        requestedVersion = version(target);
        payload = { expected_version: version(current) };
    } else if (!uuid.test(requestId || '')) fail(400, 'Invalid bio request ID.');

    const { data, error } = await supabase.rpc('change_family_bio', {
        p_family: scope.familyId, p_bio: bio.id, p_actor: scope.userId, p_action: action,
        p_version: requestedVersion, p_payload: payload,
        p_change: ['approve', 'reject'].includes(action) ? requestId : null
    });
    if (error) throw error;
    if (action === 'approve' && bio.bio_status === 'pending' && data?.bio_status === 'published') {
        await recordRewardSubmission({ userId: bio.user_id, familySpaceId: scope.familyId,
            actionType: 'family_bio', sourceType: 'family_bios', sourceId: bio.id })
            .catch(() => console.warn('[Family Bio] Could not queue contribution reward.'));
    }
    res.json(data);
});

export const bioUpload = upload.fields([
    { name: 'cover_image', maxCount: 1 },
    { name: 'gallery', maxCount: 20 }
]);
