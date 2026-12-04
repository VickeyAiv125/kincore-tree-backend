import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canManagePost, canUserSeePost, canUserCommentOnPost, parsePostSettingsBody, publicPostAllowed, settingsFromPost } from '../src/utils/postSettings.js';

const author = 'author';
const origin = 'origin';
const selected = 'selected';
const excluded = 'excluded';
const north = 'north';
const south = 'south';

const post = { user_id: author, family_space_id: origin, audience_branch_id: north, audience_family_ids: [selected] };
function viewer({ userId = 'reader', memberOf, branch, visibility = 'private', status = 'active',
    selectedStatus = 'active', confirmed = true, moderatedFamilies = new Set(), branchModerators = new Map() } = {}) {
    return {
        userId,
        memberships: new Map(memberOf ? [[memberOf, { branch_id: branch }]] : []),
        spaces: new Map([
            [origin, { visibility, status }],
            [selected, { status: selectedStatus }],
            [excluded, { status: 'active' }]
        ]),
        connections: new Map([[origin, new Set(confirmed ? [selected, excluded] : [])]]),
        moderatedFamilies,
        branchModerators
    };
}

test('family default scopes private posts to members', () => {
    assert.equal(canUserSeePost(post, viewer({ memberOf: origin })), true);
    assert.equal(canUserSeePost(post, viewer({ memberOf: excluded })), false);
    assert.equal(canUserSeePost({ ...post, deleted_at: 'now' }, viewer({ userId: author })), false);
});

test('branch requires the stored branch in the source family', () => {
    const branchPost = { ...post, visibility: 'branch' };
    assert.equal(canUserSeePost(branchPost, viewer({ memberOf: origin, branch: north })), true);
    assert.equal(canUserSeePost(branchPost, viewer({ memberOf: origin, branch: south })), false);
    assert.equal(canUserSeePost(branchPost, viewer({ memberOf: selected, branch: north })), false);
    assert.equal(canUserSeePost({ ...branchPost, audience_branch_id: null }, viewer({ memberOf: origin })), false);
});

test('connected sharing requires a selected, active, confirmed family', () => {
    const shared = { ...post, visibility: 'connected_families' };
    assert.equal(canUserSeePost(shared, viewer({ memberOf: selected })), true);
    assert.equal(canUserSeePost(shared, viewer({ memberOf: origin })), false);
    assert.equal(canUserSeePost(shared, viewer({ memberOf: excluded })), false);
    assert.equal(canUserSeePost(shared, viewer({ memberOf: selected, confirmed: false })), false);
    assert.equal(canUserSeePost(shared, viewer({ memberOf: selected, selectedStatus: 'suspended' })), false);
    assert.equal(canUserSeePost(shared, viewer({ userId: author })), true);
});

test('public content is available outside the family only if enabled', () => {
    const publicPost = { ...post, visibility: 'public' };
    assert.equal(canUserSeePost(publicPost, viewer()), false);
    assert.equal(canUserSeePost(publicPost, viewer({ visibility: 'Listed on marketplace' })), true);
    assert.equal(canUserSeePost(publicPost, viewer({ visibility: 'Public', status: 'suspended' })), false);
    assert.equal(publicPostAllowed({ visibility: 'Public', settings: { allow_public_posts: false } }), false);
});

test('comment permissions never allow comments on hidden posts', () => {
    assert.equal(canUserCommentOnPost({ ...post, comment_permission: 'audience' }, viewer()), false);
    assert.equal(canUserCommentOnPost({ ...post, comment_permission: 'audience' }, viewer({ memberOf: origin })), true);
    assert.equal(canUserCommentOnPost({ ...post, comment_permission: 'author_only' }, viewer({ memberOf: origin })), false);
    assert.equal(canUserCommentOnPost({ ...post, comments_locked: true }, viewer({ userId: author })), false);
});

test('authors and family moderators can manage posts; ordinary viewers cannot', () => {
    const moderator = viewer({ moderatedFamilies: new Set([origin]) });
    const reader = viewer({ memberOf: origin });
    assert.equal(canManagePost(post, viewer({ userId: author })), true);
    assert.equal(canManagePost(post, moderator), true);
    assert.equal(canManagePost(post, reader), false);
});

test('hidden posts stay visible to their author and moderators only', () => {
    const hidden = { ...post, hidden_at: '2026-12-05T00:00:00Z', visibility: 'family' };
    assert.equal(canUserSeePost(hidden, viewer({ memberOf: origin })), false);
    assert.equal(canUserSeePost(hidden, viewer({ userId: author })), true);
    assert.equal(canUserSeePost(hidden, viewer({ memberOf: origin, moderatedFamilies: new Set([origin]) })), true);
});

test('branch moderators are limited to the post branch', () => {
    const branchPost = { ...post, visibility: 'branch', audience_branch_id: north };
    assert.equal(canManagePost(branchPost, viewer({
        userId: 'branch-admin',
        branchModerators: new Map([[origin, north]])
    })), true);
    assert.equal(canManagePost(branchPost, viewer({
        userId: 'branch-admin',
        branchModerators: new Map([[origin, south]])
    })), false);
});

test('settings parse multipart selection and allow partial legacy updates', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    const current = parsePostSettingsBody({ visibility: 'connected_families', audience_family_ids: JSON.stringify([id, id]) });
    assert.deepEqual(current.audience_family_ids, [id]);
    assert.deepEqual(current.errors, []);
    assert.equal(parsePostSettingsBody({ comment_permission: 'followers' }).visibility, null);
    assert.equal(parsePostSettingsBody({ visibility: 'friends' }).visibility, 'friends');
    assert.equal(parsePostSettingsBody({ audience_family_ids: 'not-a-uuid' }).errors.length, 1);
    assert.deepEqual(settingsFromPost(post).options.visibility, ['family', 'branch', 'connected_families', 'public']);
    assert.equal(settingsFromPost(post).options.comment_permission.includes('followers'), false);
});
