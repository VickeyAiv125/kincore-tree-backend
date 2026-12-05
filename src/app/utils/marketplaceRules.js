const normalize = (value) => String(value ?? '').trim().toLowerCase();
const languageMatches = (expected, actual) => {
    const wanted = normalize(expected).replaceAll('_', '-');
    const received = normalize(actual).replaceAll('_', '-');
    return wanted === received || wanted.split('-')[0] === received.split('-')[0];
};

export const sellerGroupLabel = (familyName, branchName) =>
    String(branchName || familyName || 'Member').trim();

const audienceFields = new Map([
    ['family_space_id', 'familySpaceId'],
    ['familySpaceId', 'familySpaceId'],
    ['branch_id', 'branchId'],
    ['branchId', 'branchId'],
    ['region', 'region'],
    ['language', 'language'],
]);

/** Return false for unknown targeting rules so targeted ads fail closed. */
export const campaignMatchesAudience = (audience, viewer = {}) => {
    if (audience == null) return true;
    if (typeof audience !== 'object' || Array.isArray(audience)) return false;

    const type = normalize(audience.type);
    if (type === 'family' && audience.family_space_id == null && audience.familySpaceId == null) return false;
    if (type === 'branch' && audience.branch_id == null && audience.branchId == null) return false;
    if (type === 'region' && audience.region == null) return false;
    if (type === 'language' && audience.language == null) return false;

    for (const [key, expected] of Object.entries(audience)) {
        if (expected === undefined || expected === null || expected === '') continue;
        if (key === 'type' && ['all', 'family', 'branch', 'region', 'language'].includes(normalize(expected))) continue;

        const viewerKey = audienceFields.get(key);
        if (!viewerKey) return false;

        const actual = viewer[viewerKey];
        const allowed = Array.isArray(expected) ? expected : [expected];
        const matches = viewerKey === 'language'
            ? allowed.some((value) => languageMatches(value, actual))
            : allowed.some((value) => normalize(value) === normalize(actual));
        if (!actual || !matches) return false;
    }

    return true;
};
