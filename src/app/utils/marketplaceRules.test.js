import test from 'node:test';
import assert from 'node:assert/strict';
import { campaignMatchesAudience, sellerGroupLabel } from './marketplaceRules.js';

test('seller labels prefer branch, then family, then member', () => {
    assert.equal(sellerGroupLabel('Tan Family', 'Muar Branch'), 'Muar Branch');
    assert.equal(sellerGroupLabel('Tan Family', null), 'Tan Family');
    assert.equal(sellerGroupLabel(null, null), 'Member');
});

test('untargeted campaigns can be shown to all viewers', () => {
    assert.equal(campaignMatchesAudience({}, {}), true);
    assert.equal(campaignMatchesAudience(null, {}), true);
    assert.equal(campaignMatchesAudience('invalid-target', {}), false);
});

test('campaign targeting requires the viewer to match every configured field', () => {
    const audience = {
        family_space_id: 'family-1',
        branch_id: ['branch-1', 'branch-2'],
        language: 'zh_CN',
    };

    assert.equal(campaignMatchesAudience(audience, {
        familySpaceId: 'family-1', branchId: 'branch-2', language: 'ZH_cn',
    }), true);
    assert.equal(campaignMatchesAudience(audience, {
        familySpaceId: 'family-1', branchId: 'branch-3', language: 'zh_CN',
    }), false);
    assert.equal(campaignMatchesAudience({ region: 'Muar' }, {}), false);
});

test('unknown campaign targeting fails closed', () => {
    assert.equal(campaignMatchesAudience({ country_code: 'MY' }, { countryCode: 'MY' }), false);
    assert.equal(campaignMatchesAudience({ type: 'family' }, { familySpaceId: 'family-1' }), false);
});
