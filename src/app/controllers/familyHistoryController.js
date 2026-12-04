import { supabase } from '../../config/supabaseClient.js';
import { canManageFamilyRoles, normalizeFamilyRole } from '../../utils/familyRolePolicy.js';

const isUuid = value => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const chapterFields = 'id,title,content,title_zh,content_zh,cover_image,history_version';
const suggestionFields = 'id,base_version,proposed,status,created_at,reviewed_at';

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

function snapshot(body) {
    const result = {};
    for (const [field, limit] of [['title', 255], ['title_zh', 255], ['content', 100000], ['content_zh', 100000]]) {
        const value = body?.[field];
        if (value != null && (typeof value !== 'string' || value.trim().length > limit)) {
            fail(400, `Invalid ${field}. Maximum length is ${limit}.`);
        }
        result[field] = value?.trim() || null;
    }
    if (!result.title) fail(400, 'English title is required.');
    if (!result.content && !result.content_zh) fail(400, 'Enter the chapter text in at least one language.');
    return result;
}

function version(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) fail(400, 'Invalid chapter version.');
    return value;
}

export async function accessFamilyHistory(req, familyId = req.params.familyId) {
    const userId = req.user.id;
    if (!isUuid(familyId)) fail(400, 'A valid family space is required.');

    const [space, membership, staff] = await Promise.all([
        supabase.from('family_spaces').select('owner_id,status,visibility').eq('id', familyId).maybeSingle(),
        supabase.from('family_memberships').select('role,status').eq('family_space_id', familyId).eq('user_id', userId).maybeSingle(),
        supabase.from('family_space_staff').select('role').eq('family_space_id', familyId).eq('user_id', userId)
            .eq('is_active', true).maybeSingle()
    ]);
    for (const result of [space, membership, staff]) if (result.error) throw result.error;

    const activeMembership = membership.data && (!membership.data.status || membership.data.status === 'active');
    const owner = space.data?.owner_id === userId;
    const canManage = owner || (activeMembership && canManageFamilyRoles(membership.data.role)) ||
        (staff.data && canManageFamilyRoles(staff.data.role));
    const internalOnly = space.data?.visibility === 'Private (internal only)';
    const internalMember = activeMembership && normalizeFamilyRole(membership.data.role) !== 'member';
    if (!space.data || space.data.status === 'suspended' ||
        (!activeMembership && !staff.data && !owner) ||
        (internalOnly && !canManage && !staff.data && !internalMember)) {
        fail(403, 'Family history is available to authorized members of this family.');
    }
    return { familyId, userId, canManage: Boolean(canManage) };
}

const endpoint = handler => async (req, res) => {
    try {
        const scope = await accessFamilyHistory(req);
        await handler(req, res, scope);
    } catch (error) {
        const rpcStatus = { PT400: 400, PT404: 404, PT409: 409 }[error.code];
        const status = error.status || rpcStatus || 500;
        if (status === 500) console.error('[Family History]', error.code || error.message);
        res.status(status).json({ error: status === 500 ? 'Family history could not be loaded or saved.' : error.message });
    }
};

function admin(scope) {
    if (!scope.canManage) fail(403, 'A family admin must perform this action.');
}

async function chapterFor(req, scope, fields = chapterFields) {
    const id = req.params.chapterId;
    if (!isUuid(id)) fail(400, 'Invalid chapter ID.');
    const { data, error } = await supabase.from('family_history').select(fields)
        .eq('family_space_id', scope.familyId).eq('id', id).maybeSingle();
    if (error) throw error;
    if (!data) fail(404, 'Chapter not found.');
    return data;
}

export const listChapters = endpoint(async (_req, res, scope) => {
    const { data, error } = await supabase.from('family_history')
        .select('id,title,title_zh,history_version').eq('family_space_id', scope.familyId)
        .order('sort_order').order('created_at').order('id');
    if (error) throw error;
    res.json({ chapters: data, can_manage: scope.canManage });
});

export const createChapter = endpoint(async (req, res, scope) => {
    admin(scope);
    const { data, error } = await supabase.from('family_history')
        .insert({ ...snapshot(req.body), family_space_id: scope.familyId, history_created_by: scope.userId })
        .select(chapterFields).single();
    if (error) throw error;
    res.status(201).json(data);
});

export const readChapter = endpoint(async (req, res, scope) => {
    const chapter = await chapterFor(req, scope);
    let suggestions = supabase.from('family_history_suggestions').select(suggestionFields).eq('chapter_id', chapter.id);
    if (!scope.canManage) suggestions = suggestions.eq('submitted_by', scope.userId);
    const [suggestionRows, revisionRows] = await Promise.all([
        suggestions.order('created_at', { ascending: false }),
        scope.canManage ? supabase.from('family_history_revisions').select('version,action,source_version,created_at')
            .eq('chapter_id', chapter.id).order('version', { ascending: false }) : { data: [] }
    ]);
    if (suggestionRows.error) throw suggestionRows.error;
    if (revisionRows.error) throw revisionRows.error;
    res.json({ chapter, can_manage: scope.canManage, suggestions: suggestionRows.data, revisions: revisionRows.data });
});

export const suggestChapterEdit = endpoint(async (req, res, scope) => {
    const chapter = await chapterFor(req, scope);
    const baseVersion = version(req.body?.base_version);
    if (baseVersion !== chapter.history_version) fail(409, 'The chapter changed. Reload it before suggesting an edit.');
    const proposed = snapshot(req.body);
    if (Object.entries(proposed).every(([field, value]) => value === (chapter[field]?.trim() || null))) {
        fail(400, 'Change at least one field before submitting a suggestion.');
    }

    const { data, error } = await supabase.from('family_history_suggestions')
        .insert({ chapter_id: chapter.id, base_version: baseVersion, submitted_by: scope.userId, proposed })
        .select(suggestionFields).single();
    if (error) throw error;
    res.status(201).json(data);
});

export const applyChapterChange = endpoint(async (req, res, scope) => {
    admin(scope);
    const { chapterId } = req.params;
    if (!isUuid(chapterId)) fail(400, 'Invalid chapter ID.');
    const { action, suggestion_id: suggestionId, target_version: targetVersion, expected_version: expectedVersion } = req.body || {};
    if (!['approve', 'reject', 'restore'].includes(action)) fail(400, 'Invalid history action.');
    if (action !== 'restore' && !isUuid(suggestionId)) fail(400, 'Invalid suggestion ID.');
    const { data, error } = await supabase.rpc('apply_family_history_change', {
        p_family: scope.familyId, p_chapter: chapterId, p_actor: scope.userId, p_action: action,
        p_suggestion: action === 'restore' ? null : suggestionId,
        p_target_version: action === 'restore' ? version(targetVersion) : null,
        p_expected_version: action === 'restore' ? version(expectedVersion) : null
    });
    if (error) throw error;
    res.json({ version: data });
});

export const readChapterRevision = endpoint(async (req, res, scope) => {
    admin(scope);
    const chapter = await chapterFor(req, scope, 'id');
    const { data, error } = await supabase.from('family_history_revisions').select('version,snapshot,action,created_at')
        .eq('chapter_id', chapter.id).eq('version', version(Number(req.params.version))).maybeSingle();
    if (error) throw error;
    if (!data) fail(404, 'Revision not found.');
    res.json(data);
});
