import { supabase } from '../../config/supabaseClient.js';
import { logActivity } from '../../utils/logger.js';
import { sendEmail } from '../../services/emailService.js';
import { assertParentChildDob } from '../utils/parentChildDob.js';
import { enrichPersonWithAccountDob, fillPersonsDobFromUsers } from '../utils/personDobEnrichment.js';
import { collectDisconnectedPersonIds } from '../utils/treePruneDisconnected.js';
import { normalizeFamilyRole } from '../../utils/familyRolePolicy.js';
import { recordRewardSubmission } from '../../services/rewardSubmissionService.js';
import {
    createTreeWebviewCode,
    decryptTreeWebviewToken,
    encryptTreeWebviewToken,
    hashTreeWebviewCode,
    isValidTreeWebviewCode,
    TREE_WEBVIEW_CODE_TTL_SECONDS,
} from '../utils/treeWebviewAuth.js';

const PARENT_ROLES = new Set(['father', 'mother', 'parent']);
const PARENT_LINKS = new Set(['biological', 'adoptive', 'step-parent', 'foster', 'guardian', 'godparent', 'other', 'unknown']);
const CLAIMED_PROFILE_MANAGER_ROLES = new Set(['owner', 'family-admin', 'co-admin', 'super-admin']);
const RELATIONSHIP_APPROVAL_TYPES = new Set([
    'add_parent', 'add_child', 'add_family_member',
    'update_parent_relationship', 'delete_parent_relationship'
]);

const canManageClaimedProfiles = (role) =>
    CLAIMED_PROFILE_MANAGER_ROLES.has(normalizeFamilyRole(role));

export const encodeParentRelation = (relationship, role) => {
    const link = PARENT_LINKS.has(relationship) ? relationship : 'biological';
    const parentRole = PARENT_ROLES.has(role) ? role : 'parent';
    return `parent:${link}:${parentRole}`;
};

export const relationMetadata = (kind, role, label, verification = 'user_reported') => ({
    relationship_kind: PARENT_LINKS.has(kind) ? kind : 'biological',
    relationship_role: PARENT_ROLES.has(role) ? role : 'parent',
    relationship_label: typeof label === 'string' ? (label.trim() || null) : null,
    verification_status: verification === 'verified' ? 'verified' : 'user_reported',
});

export async function assertSafeParentLink(parentId, childId, familySpaceId, relationType) {
    if (parentId === childId) throw Object.assign(new Error('A person cannot be their own parent.'), { status: 400 });
    const { data: people, error: peopleError } = await supabase.from('persons').select('id, family_space_id').in('id', [parentId, childId]);
    if (peopleError) throw peopleError;
    if ((people || []).length !== 2 || people.some((person) => person.family_space_id !== familySpaceId)) {
        throw Object.assign(new Error('Both people must belong to the same family space.'), { status: 400 });
    }
    const { data: links, error: linkError } = await supabase.from('person_relations')
        .select('id, person_id_1, person_id_2, relation_type')
        .eq('person_id_1', parentId).eq('person_id_2', childId);
    if (linkError) throw linkError;
    const requestedKind = relationType.split(':')[1] || 'biological';
    const { data: legacyLinks, error: legacyLinkError } = await supabase.from('person_relationships')
        .select('id, relationship_type').eq('person_id', parentId).eq('related_person_id', childId);
    if (legacyLinkError) throw legacyLinkError;
    if ([...(links || []).map((link) => link.relation_type), ...(legacyLinks || []).map((link) => link.relationship_type)].some((value) => {
        const existingType = String(value || '').toLowerCase();
        return (existingType === 'parent' || existingType.startsWith('parent:'))
            && (existingType.split(':')[1] || 'biological') === requestedKind;
    })) {
        throw Object.assign(new Error('This relationship already exists.'), { status: 409 });
    }
    // Traverse upward from the proposed parent. If the child is already an ancestor,
    // adding this edge would create a cycle. Reads are limited to this family space.
    const visited = new Set();
    const pending = [parentId];
    while (pending.length) {
        const current = pending.pop();
        if (current === childId) throw Object.assign(new Error('This relationship would create a circular ancestry.'), { status: 400 });
        if (visited.has(current)) continue;
        visited.add(current);
        const { data: parents, error } = await supabase.from('person_relations').select('person_id_1, relation_type')
            .eq('person_id_2', current).or('relation_type.eq.parent,relation_type.like.parent:%');
        if (error) throw error;
        const { data: legacyParents, error: legacyParentsError } = await supabase.from('person_relationships')
            .select('person_id, relationship_type').eq('related_person_id', current);
        if (legacyParentsError) throw legacyParentsError;
        pending.push(...[...(parents || []).map((row) => ({ personId: row.person_id_1, type: row.relation_type })), ...(legacyParents || []).map((row) => ({ personId: row.person_id, type: row.relationship_type }))].filter((row) => {
            const type = String(row.type || '').toLowerCase();
            if (!(type === 'parent' || type.startsWith('parent:'))) return false;
            const kind = type.split(':')[1] || 'biological';
            return !['guardian', 'godparent'].includes(kind);
        }).map((row) => row.personId));
    }
}

const rejectInvalidRelationDob = (res, role, newDobRaw, targetPerson, relationship, newDobApproximate, newDobPrecision) => {
    try {
        assertParentChildDob({
            role, newDobRaw, targetPerson, relationship,
            newDobApproximate: newDobApproximate || ['year', 'approximate', 'unknown'].includes(newDobPrecision),
            targetDobApproximate: targetPerson?.date_of_birth_approximate || ['year', 'approximate', 'unknown'].includes(targetPerson?.date_of_birth_precision),
        });
        return false;
    } catch (dobErr) {
        res.status(dobErr.status || 400).json({ error: dobErr.message, message: dobErr.message });
        return true;
    }
};

/**
 * Internal Helper: Enforce Branch Governance rules.
 */
async function checkBranchGovernance(branchId, userId, familyRole, actionType) {
    if (!branchId) return true; // Global/no branch = standard family role check only (already done by middleware)

    const { data: branch } = await supabase
        .from('family_branches')
        .select('*')
        .eq('id', branchId)
        .single();

    if (!branch) return true;

    // Family Owners & Admins bypass branch restrictions
    if (familyRole === 'owner' || familyRole === 'admin') return true;

    if (actionType === 'ADD_MEMBER' && branch.can_add_members === 'head_only') {
        const { data: userRecord } = await supabase.from('users').select('person_id').eq('id', userId).single();
        if (userRecord?.person_id !== branch.head_person_id && userId !== branch.branch_admin_id) {
            throw new Error('GOVERNANCE: Only the Branch Head or Admin can add members to this branch.');
        }
    }

    // Add more checks (history, media) as needed
    return true;
}

/**
 * Internal Helper: Enforce Global Governance Rules (All 4 Modes)
 */
async function handleAdminControlledPending(user, familyRole, family_space_id, request_type, proposed_value, current_value = null) {
    const { data: config } = await supabase.from('system_configs').select('value').eq('key', 'GOVERNANCE_MODE').single();
    let mode = 'open_collaborative';
    if (config?.value) {
        let rawVal = config.value;
        if (typeof rawVal === 'string' && rawVal.startsWith('"')) rawVal = rawVal.replace(/^"|"$/g, '');
        mode = rawVal;
    }

    const normalizedRole = normalizeFamilyRole(familyRole);
    const isFamilyAdmin = ['owner', 'family-admin', 'co-admin', 'super-admin'].includes(normalizedRole);
    const isCouncil = ['council', 'council-admin', 'editor'].includes(String(familyRole || '').toLowerCase())
        || normalizedRole === 'editor';

    const insertApprovalRequest = async (status, reason) => {
        let branchId = proposed_value?.branch_id || null;
        const targetPersonId = proposed_value?.target_person_id || proposed_value?.person_id || null;
        if (!branchId && targetPersonId) {
            const { data: targetPerson, error: targetPersonError } = await supabase
                .from('persons')
                .select('branch_id')
                .eq('id', targetPersonId)
                .eq('family_space_id', family_space_id)
                .maybeSingle();
            if (targetPersonError) throw targetPersonError;
            branchId = targetPerson?.branch_id || null;
        }
        const { data, error } = await supabase.from('branch_edit_requests').insert({
            family_space_id,
            branch_id: branchId,
            target_person_id: targetPersonId,
            requested_by: user.id,
            request_type,
            proposed_value,
            current_value,
            status,
            reason,
        }).select('id').single();
        if (error) throw error;
        return data;
    };

    if (mode === 'locked_preservation') {
        if (!isFamilyAdmin) {
            return { blocked: true, message: 'This family tree is in Preservation Mode (View-Only). Edits are disabled.' };
        }
        return false;
    }

    if (mode === 'council_governed') {
        if (!isCouncil && familyRole !== 'super_admin') {
            const request = await insertApprovalRequest('pending_council', 'Auto-intercepted for Council approval.');
            return { intercepted: true, target: 'Family Council', requestId: request.id };
        }
        return false;
    }

    // Profile relationship changes require review even when the family has
    // selected open collaboration. Family admins can still apply them directly.
    if (RELATIONSHIP_APPROVAL_TYPES.has(request_type) && !isFamilyAdmin) {
        const request = await insertApprovalRequest('pending', 'Submitted for Family Admin approval.');
        return { intercepted: true, target: 'Family Admin', requestId: request.id };
    }

    if (mode === 'admin_controlled') {
        if (!isFamilyAdmin) {
            const request = await insertApprovalRequest('pending', 'Auto-intercepted for Family Admin approval.');
            return { intercepted: true, target: 'Family Admin', requestId: request.id };
        }
        return false;
    }

    return false; // open_collaborative
}

async function getTargetPerson(targetPersonId, familySpaceId) {
    const { data, error } = await supabase
        .from('persons')
        .select('id, family_space_id, clan_tree_id, date_of_birth, birth_date, date_of_birth_precision, date_of_birth_approximate, first_name, last_name, full_name')
        .eq('id', targetPersonId)
        .eq('family_space_id', familySpaceId)
        .maybeSingle();

    if (error) throw error;
    return enrichPersonWithAccountDob(data);
}

const normalizePersonEmail = (email) => {
    if (email == null || email === '') return null;
    const clean = String(email).trim().toLowerCase();
    return clean.includes('@') ? clean : null;
};

const personEmailField = (email) => {
    const normalized = normalizePersonEmail(email);
    return normalized ? { email: normalized } : {};
};

/**
 * Email the address entered when adding someone on the family tree.
 * Uses SMTP notification + Supabase invite/OTP so they can open/claim the profile.
 */
async function notifyTreeMemberAddedByEmail({
    email,
    firstName,
    lastName,
    familySpaceId,
    personId,
    relationshipLabel = 'family member',
}) {
    const clean = normalizePersonEmail(email);
    if (!clean) return { sent: false, reason: 'no_email' };

    try {
        const { data: space } = await supabase
            .from('family_spaces')
            .select('id, name, code')
            .eq('id', familySpaceId)
            .maybeSingle();

        const familyName = space?.name || 'a Kincore family';
        const inviteCode = space?.code ? String(space.code).toUpperCase() : '';
        const webBase = (
            process.env.LANDING_URL
            || process.env.INVITE_WEB_BASE_URL
            || 'https://uat.kincore.com'
        ).replace(/\/$/, '');
        const appBase = (
            process.env.MOBILE_WEB_URL
            || 'https://uat-app.kincore.com'
        ).replace(/\/$/, '');
        const inviteQs = new URLSearchParams({ code: inviteCode || '' });
        if (clean) inviteQs.set('email', clean);
        if (firstName) inviteQs.set('first_name', String(firstName).trim());
        if (lastName) inviteQs.set('last_name', String(lastName).trim());
        if (personId) inviteQs.set('person_id', String(personId));
        const joinUrl = inviteCode
            ? `${webBase}/join.html?${inviteQs.toString()}`
            : `${webBase}/join.html`;
        const displayName = `${firstName || ''} ${lastName || ''}`.trim() || 'there';

        const subject = `You've been added to ${familyName} on Kincore`;
        const { renderTreeInviteEmail } = await import('../../services/emailTemplateService.js');
        const inviteRendered = await renderTreeInviteEmail({
            displayName,
            familyName,
            relationshipLabel,
            joinUrl,
            appBase
        });
        const html = inviteRendered.html;
        const text = inviteRendered.text;

        const mailResult = await sendEmail({ to: clean, subject, html, text });

        // If SMTP notification went out, skip Supabase auth mail to avoid duplicate emails.
        // Fall back to invite/OTP when SMTP is unavailable or failed.
        let authInvite = { ok: false, skipped: false };
        if (mailResult.ok && !mailResult.mocked) {
            authInvite = { ok: false, skipped: true, reason: 'smtp_sent' };
        } else {
            const redirectTo = joinUrl;
            try {
                const { error: inviteErr } = await supabase.auth.admin.inviteUserByEmail(clean, {
                    data: {
                        first_name: firstName || 'Member',
                        last_name: lastName || '',
                        family_space_id: familySpaceId,
                        person_id: personId || null,
                    },
                    redirectTo,
                });
                if (inviteErr) {
                    const { error: otpErr } = await supabase.auth.signInWithOtp({
                        email: clean,
                        options: { emailRedirectTo: redirectTo },
                    });
                    authInvite = otpErr
                        ? { ok: false, error: otpErr.message }
                        : { ok: true, via: 'otp' };
                } else {
                    authInvite = { ok: true, via: 'invite' };
                }
            } catch (err) {
                authInvite = { ok: false, error: err.message };
                console.error('[TREE_ADD] auth invite failed:', err.message);
            }
        }

        if (personId) {
            await supabase.from('persons').update({
                member_status: 'invitation_pending',
                email: clean,
            }).eq('id', personId);
        }

        console.log('[TREE_ADD] email notify', {
            to: clean,
            mailOk: mailResult.ok,
            mailMocked: mailResult.mocked,
            authInvite,
            familySpaceId,
            personId,
        });

        return {
            sent: Boolean(mailResult.ok || authInvite.ok),
            mailResult,
            authInvite,
        };
    } catch (err) {
        console.error('[TREE_ADD] notifyTreeMemberAddedByEmail failed:', err.message);
        return { sent: false, error: err.message };
    }
}

/**
 * Add a Parent to a specific target person.
 * Creates a new Person record and a 'parent' relationship edge.
 */
export const addParent = async (req, res) => {
    let createdParentId = null;
    try {
        const {
            family_space_id, target_person_id,
            first_name, last_name, gender, is_alive,
            date_of_birth, place_of_birth, anniversary_date,
            current_location, avatar_url, branch_id, email,
            parent_role, relationship_to_child, relationship_label,
            relationship_verification_status, life_status,
            date_of_birth_precision, date_of_birth_approximate, existing_person_id
        } = req.body;
        const { user, familyRole } = req;

        if (!family_space_id || !target_person_id || (!existing_person_id && !first_name)) {
            return res.status(400).json({
                error: 'family_space_id, target_person_id, and first_name are required'
            });
        }

        const targetPerson = await getTargetPerson(target_person_id, family_space_id);
        if (!targetPerson) {
            return res.status(404).json({
                error: 'Target person was not found in this family space'
            });
        }

        // Reject an impossible birth date before governance can store the request.
        if (rejectInvalidRelationDob(res, 'parent', date_of_birth, targetPerson, relationship_to_child, date_of_birth_approximate, date_of_birth_precision)) return;

        // Enforce Governance
        if (branch_id) {
            await checkBranchGovernance(branch_id, user.id, familyRole, 'ADD_MEMBER');
        }

        // Global Governance Intercept
        const governance = await handleAdminControlledPending(user, familyRole, family_space_id, 'add_parent', req.body);
        if (governance?.blocked) {
            return res.status(400).json({ error: governance.message, message: governance.message });
        }
        if (governance?.intercepted) {
            return res.status(202).json({ request_pending: true, request_id: governance.requestId, message: `Request sent to ${governance.target} for approval.` });
        }

        if (existing_person_id) {
            const existingParent = await getTargetPerson(existing_person_id, family_space_id);
            if (!existingParent) return res.status(404).json({ error: 'Selected person was not found in this family space.' });
            const relationType = encodeParentRelation(relationship_to_child, parent_role);
            try {
                assertParentChildDob({ role: 'parent', newDobRaw: existingParent.date_of_birth || existingParent.birth_date, targetPerson, relationship: relationship_to_child || 'biological', newDobApproximate: existingParent.date_of_birth_approximate || ['year', 'approximate', 'unknown'].includes(existingParent.date_of_birth_precision), targetDobApproximate: targetPerson.date_of_birth_approximate || ['year', 'approximate', 'unknown'].includes(targetPerson.date_of_birth_precision) });
            } catch (dobErr) {
                return res.status(dobErr.status || 400).json({ error: dobErr.message, message: dobErr.message });
            }
            await assertSafeParentLink(existingParent.id, target_person_id, family_space_id, relationType);
            const { error } = await supabase.from('person_relations').insert({
                clan_tree_id: targetPerson.clan_tree_id || existingParent.clan_tree_id || null,
                person_id_1: existingParent.id,
                person_id_2: target_person_id,
                relation_type: relationType,
                ...relationMetadata(relationship_to_child, parent_role, relationship_label, relationship_verification_status),
            });
            if (error) throw error;
            if (targetPerson.clan_tree_id && !existingParent.clan_tree_id) await supabase.from('persons').update({ clan_tree_id: targetPerson.clan_tree_id }).eq('id', existingParent.id);
            await logActivity(user.id, 'LINK_EXISTING_PARENT', 'persons', existingParent.id, family_space_id);
            return res.status(200).json({ ...existingParent, relationship_added: true });
        }

        // 1. Create the Parent Person
        const { data: parent, error: pError } = await supabase
            .from('persons')
            .insert({
                family_space_id,
                first_name,
                last_name,
                full_name: `${first_name} ${last_name}`.trim(),
                gender,
                // Keep the legacy boolean usable by older clients; life_status is authoritative.
                is_alive: life_status ? life_status !== 'deceased' : (is_alive === 'true' || is_alive === true),
                life_status: ['living', 'deceased', 'unknown'].includes(life_status) ? life_status : null,
                date_of_birth: date_of_birth || null,
                date_of_birth_precision: date_of_birth_precision || (date_of_birth ? 'exact' : 'unknown'),
                date_of_birth_approximate: date_of_birth_approximate === true || date_of_birth_approximate === 'true',
                place_of_birth,
                current_location,
                avatar_url,
                branch_id: branch_id || null,
                privacy_mode: 'family',
                ...personEmailField(email)
            })
            .select()
            .single();

        if (pError) throw pError;
        createdParentId = parent.id;

        // 2. Add Relationship: Parent -> Target (Child)
        const parentRelationType = encodeParentRelation(relationship_to_child, parent_role);
        await assertSafeParentLink(parent.id, target_person_id, family_space_id, parentRelationType);
        const { error: rError } = await supabase
            .from('person_relations')
            .insert({
                clan_tree_id: targetPerson.clan_tree_id || null,
                person_id_1: parent.id, // Source is Parent
                person_id_2: target_person_id, // Target is Child
                relation_type: parentRelationType,
                ...relationMetadata(relationship_to_child, parent_role, relationship_label, relationship_verification_status)
            });
        if (rError) throw rError;

        // Sync parent to the same tree if they aren't already
        if (targetPerson.clan_tree_id) {
            await supabase.from('persons').update({ clan_tree_id: targetPerson.clan_tree_id }).eq('id', parent.id);
        }

        await logActivity(user.id, 'ADD_PARENT', 'persons', parent.id, family_space_id);
        await recordRewardSubmission({ userId: user.id, familySpaceId: family_space_id,
            actionType: 'add_relative', sourceType: 'persons', sourceId: parent.id });
        const invite = await notifyTreeMemberAddedByEmail({
            email,
            firstName: first_name,
            lastName: last_name,
            familySpaceId: family_space_id,
            personId: parent.id,
            relationshipLabel: 'parent',
        });
        res.status(201).json({ ...parent, invite_email_sent: Boolean(invite?.sent) });
    } catch (err) {
        // Avoid leaving an orphan person when relationship creation fails.
        if (createdParentId) {
            await supabase.from('persons').delete().eq('id', createdParentId);
        }
        res.status(500).json({ error: err.message });
    }
};

/**
 * Add a Child to a specific target person.
 * Creates a new Person record and a 'parent' relationship edge from target to child.
 */
export const addChild = async (req, res) => {
    let createdChildId = null;
    let createdParentIds = [];
    try {
        const {
            family_space_id, target_person_id, second_parent_id,
            first_name, last_name, gender, is_alive,
            date_of_birth, place_of_birth, anniversary_date,
            current_location, avatar_url,
            school_college, qualification, study_location, branch_id, email,
            relationship_to_parent, relationship_label, relationship_verification_status,
            life_status, date_of_birth_precision, date_of_birth_approximate, existing_person_id
        } = req.body;
        const { user, familyRole } = req;

        if (!family_space_id || !target_person_id || (!existing_person_id && !first_name)) {
            return res.status(400).json({
                error: 'family_space_id, target_person_id, and first_name are required'
            });
        }

        const targetPerson = await getTargetPerson(target_person_id, family_space_id);
        if (!targetPerson) {
            return res.status(404).json({
                error: 'Target person was not found in this family space'
            });
        }

        let secondParent = null;
        if (second_parent_id) {
            if (String(second_parent_id) === String(target_person_id)) {
                return res.status(400).json({ error: 'The two parent selections must be different people.' });
            }
            secondParent = await getTargetPerson(second_parent_id, family_space_id);
            if (!secondParent) {
                return res.status(404).json({ error: 'Second parent was not found in this family space.' });
            }
        }

        // Reject an impossible birth date before governance can store the request.
        if (rejectInvalidRelationDob(res, 'child', date_of_birth, targetPerson, relationship_to_parent, date_of_birth_approximate, date_of_birth_precision)) return;
        if (secondParent && rejectInvalidRelationDob(res, 'child', date_of_birth, secondParent, relationship_to_parent, date_of_birth_approximate, date_of_birth_precision)) return;

        // Enforce Governance
        if (branch_id) {
            await checkBranchGovernance(branch_id, user.id, familyRole, 'ADD_MEMBER');
        }

        // Global Governance Intercept
        const governance = await handleAdminControlledPending(user, familyRole, family_space_id, 'add_child', req.body);
        if (governance?.blocked) {
            return res.status(400).json({ error: governance.message, message: governance.message });
        }
        if (governance?.intercepted) {
            return res.status(202).json({ request_pending: true, request_id: governance.requestId, message: `Request sent to ${governance.target} for approval.` });
        }

        if (existing_person_id) {
            const existingChild = await getTargetPerson(existing_person_id, family_space_id);
            if (!existingChild) return res.status(404).json({ error: 'Selected person was not found in this family space.' });
            const relationKind = PARENT_LINKS.has(relationship_to_parent) ? relationship_to_parent : 'biological';
            const relationType = encodeParentRelation(relationKind, 'parent');
            const parents = [targetPerson, ...(secondParent ? [secondParent] : [])];
            const relationRows = [];
            for (const parent of parents) {
                try {
                    assertParentChildDob({ role: 'child', newDobRaw: existingChild.date_of_birth || existingChild.birth_date, targetPerson: parent, relationship: relationKind, newDobApproximate: existingChild.date_of_birth_approximate || ['year', 'approximate', 'unknown'].includes(existingChild.date_of_birth_precision), targetDobApproximate: parent.date_of_birth_approximate || ['year', 'approximate', 'unknown'].includes(parent.date_of_birth_precision) });
                } catch (dobErr) {
                    return res.status(dobErr.status || 400).json({ error: dobErr.message, message: dobErr.message });
                }
                try {
                    await assertSafeParentLink(parent.id, existingChild.id, family_space_id, relationType);
                    relationRows.push({
                        clan_tree_id: parent.clan_tree_id || existingChild.clan_tree_id || null,
                        person_id_1: parent.id,
                        person_id_2: existingChild.id,
                        relation_type: relationType,
                        ...relationMetadata(relationKind, 'parent', relationship_label, relationship_verification_status),
                    });
                } catch (linkErr) {
                    // Linking an existing child to both parents may include one link already present.
                    if (linkErr.status !== 409) throw linkErr;
                }
            }
            if (relationRows.length) {
                const { error } = await supabase.from('person_relations').insert(relationRows);
                if (error) throw error;
            }
            const parentTreeId = targetPerson.clan_tree_id || secondParent?.clan_tree_id;
            if (parentTreeId && !existingChild.clan_tree_id) await supabase.from('persons').update({ clan_tree_id: parentTreeId }).eq('id', existingChild.id);
            await logActivity(user.id, 'LINK_EXISTING_CHILD', 'persons', existingChild.id, family_space_id);
            return res.status(200).json({
                ...existingChild,
                relationship_added: relationRows.length > 0,
                parent_ids: parents.map((parent) => parent.id),
                relationship_kind: relationKind,
            });
        }

        // 1. Create the Child Person
        const { data: child, error: cError } = await supabase
            .from('persons')
            .insert({
                family_space_id,
                first_name,
                last_name,
                full_name: `${first_name} ${last_name}`.trim(),
                gender,
                // Keep the legacy boolean usable by older clients; life_status is authoritative.
                is_alive: life_status ? life_status !== 'deceased' : (is_alive === 'true' || is_alive === true),
                life_status: ['living', 'deceased', 'unknown'].includes(life_status) ? life_status : null,
                date_of_birth: date_of_birth || null,
                date_of_birth_precision: date_of_birth_precision || (date_of_birth ? 'exact' : 'unknown'),
                date_of_birth_approximate: date_of_birth_approximate === true || date_of_birth_approximate === 'true',
                place_of_birth,
                anniversary_date: anniversary_date || null,
                current_location,
                avatar_url,
                school_college,
                qualification,
                study_location,
                branch_id: branch_id || null,
                privacy_mode: 'family',
                ...personEmailField(email)
            })
            .select()
            .single();

        if (cError) throw cError;
        createdChildId = child.id;

        // 2. Add a parent -> child edge for each selected parent.
        const childRelationKind = PARENT_LINKS.has(relationship_to_parent) ? relationship_to_parent : 'biological';
        const childRelationType = encodeParentRelation(childRelationKind, 'parent');
        const parents = [targetPerson, ...(secondParent ? [secondParent] : [])];
        createdParentIds = parents.map((parent) => parent.id);
        for (const parent of parents) await assertSafeParentLink(parent.id, child.id, family_space_id, childRelationType);
        const relationRows = parents.map((parent) => ({
            clan_tree_id: parent.clan_tree_id || targetPerson.clan_tree_id || null,
            person_id_1: parent.id,
            person_id_2: child.id,
            relation_type: childRelationType,
            ...relationMetadata(childRelationKind, 'parent', relationship_label, relationship_verification_status),
        }));
        const { error: rError } = await supabase.from('person_relations').insert(relationRows);
        if (rError) throw rError;

        // Sync child to the same tree
        const parentTreeId = targetPerson.clan_tree_id || secondParent?.clan_tree_id;
        if (parentTreeId) {
            await supabase.from('persons').update({ clan_tree_id: parentTreeId }).eq('id', child.id);
        }

        await logActivity(user.id, 'ADD_CHILD', 'persons', child.id, family_space_id);
        await recordRewardSubmission({ userId: user.id, familySpaceId: family_space_id,
            actionType: 'add_relative', sourceType: 'persons', sourceId: child.id });
        const invite = await notifyTreeMemberAddedByEmail({
            email,
            firstName: first_name,
            lastName: last_name,
            familySpaceId: family_space_id,
            personId: child.id,
            relationshipLabel: 'child',
        });
        res.status(201).json({
            ...child,
            invite_email_sent: Boolean(invite?.sent),
            parent_ids: parents.map((parent) => parent.id),
            relationship_kind: childRelationKind,
        });
    } catch (err) {
        if (createdChildId) {
            if (createdParentIds.length) {
                await supabase.from('person_relations').delete().eq('person_id_2', createdChildId).in('person_id_1', createdParentIds);
            }
            await supabase.from('persons').delete().eq('id', createdChildId);
        }
        res.status(500).json({ error: err.message });
    }
};

export const updateParentRelationship = async (req, res) => {
    try {
        const { relationship_id } = req.params;
        const { family_space_id, relationship_kind, relationship_role, relationship_label } = req.body;
        const legacy = req.body?.relationship_source === 'person_relationships';
        const table = legacy ? 'person_relationships' : 'person_relations';
        const parentColumn = legacy ? 'person_id' : 'person_id_1';
        const childColumn = legacy ? 'related_person_id' : 'person_id_2';
        const typeColumn = legacy ? 'relationship_type' : 'relation_type';
        if (!relationship_id || !family_space_id || !PARENT_LINKS.has(relationship_kind)) {
            return res.status(400).json({ error: 'relationship_id, family_space_id, and a valid relationship_kind are required.' });
        }
        const { data: relation, error } = await supabase.from(table).select('*').eq('id', relationship_id).maybeSingle();
        if (error) throw error;
        const currentType = String(relation?.[typeColumn] || '').toLowerCase();
        if (!relation || !(currentType === 'parent' || currentType.startsWith('parent:'))) {
            return res.status(404).json({ error: 'Parent relationship was not found.' });
        }
        const parentRole = PARENT_ROLES.has(relationship_role) ? relationship_role : 'parent';
        const nextType = encodeParentRelation(relationship_kind, parentRole);
        const { data: duplicates, error: duplicateError } = await supabase.from(table)
            .select(`id, ${typeColumn}`)
            .eq(parentColumn, relation[parentColumn]).eq(childColumn, relation[childColumn]).neq('id', relationship_id);
        if (duplicateError) throw duplicateError;
        if ((duplicates || []).some((row) => {
            const type = String(row[typeColumn] || '').toLowerCase();
            return (type === 'parent' || type.startsWith('parent:'))
                && (type.split(':')[1] || 'biological') === relationship_kind;
        })) {
            return res.status(409).json({ error: 'This relationship type already exists for these people.' });
        }
        const { data: people, error: peopleError } = await supabase.from('persons').select('id, family_space_id')
            .in('id', [relation[parentColumn], relation[childColumn]]);
        if (peopleError) throw peopleError;
        if ((people || []).length !== 2 || people.some((person) => person.family_space_id !== family_space_id)) {
            return res.status(404).json({ error: 'Relationship does not belong to this family space.' });
        }
        const governance = await handleAdminControlledPending(
            req.user,
            req.familyRole,
            family_space_id,
            'update_parent_relationship',
            {
                relationship_id,
                relationship_source: legacy ? 'person_relationships' : 'person_relations',
                relationship_kind,
                relationship_role: parentRole,
                relationship_label: relationship_label || null,
                target_person_id: relation[childColumn],
            },
            relation
        );
        if (governance?.blocked) return res.status(400).json({ error: governance.message, message: governance.message });
        if (governance?.intercepted) {
            return res.status(202).json({ request_pending: true, request_id: governance.requestId, message: `Request sent to ${governance.target} for approval.` });
        }
        const { data: updated, error: updateError } = await supabase.from(table).update({
            [typeColumn]: nextType,
            ...relationMetadata(relationship_kind, parentRole, relationship_label, relation.verification_status),
        }).eq('id', relationship_id).select().single();
        if (updateError) throw updateError;
        await logActivity(req.user?.id, 'UPDATE_PARENT_RELATIONSHIP', table, relationship_id, family_space_id);
        return res.json(updated);
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Could not update relationship.' });
    }
};

export const deleteParentRelationship = async (req, res) => {
    try {
        const { relationship_id } = req.params;
        const familySpaceId = req.body?.family_space_id || req.query?.family_space_id;
        const legacy = req.body?.relationship_source === 'person_relationships' || req.query?.relationship_source === 'person_relationships';
        const table = legacy ? 'person_relationships' : 'person_relations';
        const parentColumn = legacy ? 'person_id' : 'person_id_1';
        const childColumn = legacy ? 'related_person_id' : 'person_id_2';
        const typeColumn = legacy ? 'relationship_type' : 'relation_type';
        if (!relationship_id || !familySpaceId) return res.status(400).json({ error: 'relationship_id and family_space_id are required.' });
        const { data: relation, error } = await supabase.from(table).select('*').eq('id', relationship_id).maybeSingle();
        if (error) throw error;
        const currentType = String(relation?.[typeColumn] || '').toLowerCase();
        if (!relation || !(currentType === 'parent' || currentType.startsWith('parent:'))) {
            return res.status(404).json({ error: 'Parent relationship was not found.' });
        }
        const { data: people, error: peopleError } = await supabase.from('persons').select('id, family_space_id')
            .in('id', [relation[parentColumn], relation[childColumn]]);
        if (peopleError) throw peopleError;
        if ((people || []).length !== 2 || people.some((person) => person.family_space_id !== familySpaceId)) {
            return res.status(404).json({ error: 'Relationship does not belong to this family space.' });
        }
        const governance = await handleAdminControlledPending(
            req.user,
            req.familyRole,
            familySpaceId,
            'delete_parent_relationship',
            {
                relationship_id,
                relationship_source: legacy ? 'person_relationships' : 'person_relations',
                target_person_id: relation[childColumn],
            },
            relation
        );
        if (governance?.blocked) return res.status(400).json({ error: governance.message, message: governance.message });
        if (governance?.intercepted) {
            return res.status(202).json({ request_pending: true, request_id: governance.requestId, message: `Request sent to ${governance.target} for approval.` });
        }
        const { error: deleteError } = await supabase.from(table).delete().eq('id', relationship_id);
        if (deleteError) throw deleteError;
        await logActivity(req.user?.id, 'REMOVE_PARENT_RELATIONSHIP', table, relationship_id, familySpaceId);
        return res.json({ success: true, relationship_id, person_profiles_preserved: true });
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Could not remove relationship.' });
    }
};

/**
 * Add a generic Family Member with a specific relationship.
 */
export const addFamilyMember = async (req, res) => {
    let createdPersonId = null;
    try {
        const {
            family_space_id, target_person_id, relationship_type,
            first_name, last_name, gender, is_alive,
            date_of_birth, anniversary_date, place_of_birth,
            occupation, bio_notes, profile_visibility,
            hide_sensitive_details, avatar_url, link_existing_id, branch_id, email
        } = req.body;
        const { user, familyRole } = req;

        // Enforce Governance
        if (branch_id) {
            await checkBranchGovernance(branch_id, user.id, familyRole, 'ADD_MEMBER');
        }

        // Global Governance Intercept
        const governance = await handleAdminControlledPending(user, familyRole, family_space_id, 'add_family_member', req.body);
        if (governance?.blocked) {
            return res.status(400).json({ error: governance.message, message: governance.message });
        }
        if (governance?.intercepted) {
            return res.status(202).json({ request_pending: true, request_id: governance.requestId, message: `Request sent to ${governance.target} for approval.` });
        }

        if (!family_space_id || (!link_existing_id && !first_name)) {
            return res.status(400).json({
                error: 'family_space_id and first_name are required when creating a person'
            });
        }
        if ((target_person_id && !relationship_type) || (!target_person_id && relationship_type)) {
            return res.status(400).json({
                error: 'target_person_id and relationship_type must be provided together'
            });
        }

        let targetPerson = null;
        if (target_person_id) {
            targetPerson = await getTargetPerson(target_person_id, family_space_id);
            if (!targetPerson) {
                return res.status(404).json({
                    error: 'Target person was not found in this family space'
                });
            }
        }

        let personId = link_existing_id;

        if (personId) {
            const existingPerson = await getTargetPerson(personId, family_space_id);
            if (!existingPerson) {
                return res.status(404).json({
                    error: 'Linked person was not found in this family space'
                });
            }
        } else {
            // Create new person if not linking
            const { data: person, error: pError } = await supabase
                .from('persons')
                .insert({
                    family_space_id,
                    first_name,
                    last_name,
                    full_name: `${first_name} ${last_name}`.trim(),
                    gender,
                    is_alive: is_alive === 'true' || is_alive === true,
                    date_of_birth: date_of_birth || null,
                    anniversary_date: anniversary_date || null,
                    place_of_birth,
                    occupation,
                    bio_notes,
                    profile_visibility,
                    hide_sensitive_details: hide_sensitive_details === 'true' || hide_sensitive_details === true,
                    avatar_url,
                    branch_id: branch_id || null,
                    privacy_mode: 'family',
                    ...personEmailField(email)
                })
                .select()
                .single();

            if (pError) throw pError;
            personId = person.id;
            createdPersonId = person.id;
        }

        // Add Relationship Edge
        if (target_person_id && relationship_type) {
            // Determine orientation based on type
            let sourceId = personId;
            let targetId = target_person_id;
            let type = relationship_type.toLowerCase();

            if (type === 'child') {
                sourceId = target_person_id;
                targetId = personId;
                type = 'parent';
            }

            const { error: rError } = await supabase
                .from('person_relations')
                .insert({
                    clan_tree_id: targetPerson.clan_tree_id || null,
                    person_id_1: sourceId,
                    person_id_2: targetId,
                    relation_type: type
                });
            if (rError) throw rError;

            // Sync person to the same tree
            if (targetPerson.clan_tree_id) {
                await supabase.from('persons').update({ clan_tree_id: targetPerson.clan_tree_id }).eq('id', personId);
            }
        }

        await logActivity(user.id, 'ADD_MEMBER', 'persons', personId, family_space_id);
        if (createdPersonId) await recordRewardSubmission({ userId: user.id, familySpaceId: family_space_id,
            actionType: 'add_relative', sourceType: 'persons', sourceId: personId });
        const invite = await notifyTreeMemberAddedByEmail({
            email,
            firstName: first_name,
            lastName: last_name,
            familySpaceId: family_space_id,
            personId,
            relationshipLabel: relationship_type || 'family member',
        });
        res.status(201).json({
            id: personId,
            message: 'Member added successfully',
            invite_email_sent: Boolean(invite?.sent),
        });
    } catch (err) {
        if (createdPersonId) {
            await supabase.from('persons').delete().eq('id', createdPersonId);
        }
        res.status(500).json({ error: err.message });
    }
};

/**
 * Search people across every family, not only the caller's space.
 * family_space_id is accepted and ignored so older clients keep working.
 */
export const searchTreeMembers = async (req, res) => {
    try {
        const term = String(req.query.query || '').replace(/[%_,()]/g, '').trim();

        let dbQuery = supabase
            .from('persons')
            .select('*');

        if (term) {
            dbQuery = dbQuery.or(`full_name.ilike.%${term}%,first_name.ilike.%${term}%,last_name.ilike.%${term}%`);
        }

        let { data: persons, error } = await dbQuery.limit(50);
        if (error) throw error;
        persons = persons || [];

        // Role-Aware Search Supplement across every family, not one space.
        if (term) {
            const { data: roleMatches } = await supabase
                .from('family_memberships')
                .select('user_id, role')
                .ilike('role', `%${term}%`)
                .limit(50);

            const { data: userMatches } = await supabase
                .from('users')
                .select('id, first_name, last_name, email')
                .or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%`)
                .limit(50);

            const userIdsFromNames = userMatches?.map(u => u.id) || [];
            const userById = new Map((userMatches || []).map(u => [u.id, u]));

            let memberMatches = [];
            if (userIdsFromNames.length > 0) {
                const { data: m } = await supabase
                    .from('family_memberships')
                    .select('user_id, role')
                    .in('user_id', userIdsFromNames);
                memberMatches = m || [];
            }

            const allMemberMatches = [...(roleMatches || []), ...memberMatches];
            const uniqueUserIds = [...new Set(allMemberMatches.map(m => m.user_id))];

            if (uniqueUserIds.length > 0) {
                const existingPersonIds = persons.map(p => p.id);
                // Users who have claimed a node
                const { data: claimedPersons } = await supabase
                    .from('persons')
                    .select('*')
                    .in('claimed_by', uniqueUserIds);

                const userIdsWithClaim = new Set();

                if (claimedPersons) {
                    claimedPersons.forEach(cp => {
                        userIdsWithClaim.add(cp.claimed_by);
                        if (!existingPersonIds.includes(cp.id)) {
                            const member = allMemberMatches.find(m => m.user_id === cp.claimed_by);
                            if (member) cp.full_name = `${cp.full_name} (${member.role})`;
                            persons.push(cp);
                        } else {
                            const pIndex = persons.findIndex(p => p.id === cp.id);
                            const member = allMemberMatches.find(m => m.user_id === cp.claimed_by);
                            if (member && !persons[pIndex].full_name.includes(`(${member.role})`)) {
                                persons[pIndex].full_name = `${persons[pIndex].full_name} (${member.role})`;
                            }
                        }
                    });
                }

                allMemberMatches.forEach(match => {
                    if (userIdsWithClaim.has(match.user_id)) return;
                    if (persons.some(p => p.id === match.user_id || p.user_id === match.user_id || p.claimed_by === match.user_id)) return;
                    const account = userById.get(match.user_id);
                    persons.push({
                        id: match.user_id,
                        full_name: `${account?.first_name || 'Member'} ${account?.last_name || ''} (${match.role} - Unlinked)`.trim(),
                        first_name: account?.first_name,
                        last_name: account?.last_name,
                        email: account?.email || null,
                        is_virtual: true,
                        user_id: match.user_id
                    });
                });
            }
        }

        // Profile edits are stored on users. A claimed tree person often has those
        // columns empty, so fill them from the linked account when missing.
        const userIdsToLookup = [...new Set(persons.map(p => p.claimed_by || p.user_id).filter(Boolean))];
        const userProfileMap = new Map();
        if (userIdsToLookup.length > 0) {
            const { data: uDocs } = await supabase
                .from('users')
                .select('id, email, date_of_birth, place_of_birth, occupation, bio, avatar_url')
                .in('id', userIdsToLookup);
            (uDocs || []).forEach(u => userProfileMap.set(u.id, u));
        }
        const fillIfEmpty = (person, key, value) => {
            if (value == null || value === '') return;
            if (person[key] == null || person[key] === '') person[key] = value;
        };
        persons.forEach(p => {
            const account = userProfileMap.get(p.claimed_by || p.user_id);
            if (!account) return;
            fillIfEmpty(p, 'email', account.email);
            fillIfEmpty(p, 'date_of_birth', account.date_of_birth);
            fillIfEmpty(p, 'birth_date', account.date_of_birth);
            fillIfEmpty(p, 'place_of_birth', account.place_of_birth);
            fillIfEmpty(p, 'occupation', account.occupation);
            fillIfEmpty(p, 'bio', account.bio);
            fillIfEmpty(p, 'avatar_url', account.avatar_url);
        });

        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.json(persons);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Paginated member directory for one family space.
 * Shares the tree's membership check and omits sensitive profile fields.
 */
export const getFamilyTreeDirectory = async (req, res) => {
    try {
        let familySpaceId = String(req.query.family_space_id || '').trim();
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.page_size, 10) || 25));
        const query = String(req.query.query || '')
            .replace(/[^\p{L}\p{N}\s'-]/gu, '')
            .trim()
            .slice(0, 100);
        const city = String(req.query.city || '')
            .replace(/[^\p{L}\p{N}\s'-]/gu, '')
            .trim()
            .slice(0, 80);
        const gender = String(req.query.gender || '').trim().toLowerCase();
        const birthYear = String(req.query.birth_year || '').replace(/\D/g, '').slice(0, 4);

        if (!familySpaceId) {
            const { data: memberships, error: membershipError } = await supabase
                .from('family_memberships')
                .select('family_space_id, role')
                .eq('user_id', req.user.id);
            if (membershipError) throw membershipError;
            familySpaceId = memberships?.find((membership) => membership.role === 'owner')?.family_space_id
                || memberships?.[0]?.family_space_id
                || '';
        }
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(familySpaceId)) {
            return res.status(400).json({ error: 'A valid family_space_id is required' });
        }

        if (!req.adminRole) {
            const { data: membership, error: membershipError } = await supabase
                .from('family_memberships')
                .select('role')
                .eq('family_space_id', familySpaceId)
                .eq('user_id', req.user.id)
                .maybeSingle();
            if (membershipError) throw membershipError;
            if (!membership) return res.status(403).json({ error: 'Access denied to this family space' });
        }

        const { data: trees, error: treeError } = await supabase
            .from('clan_trees')
            .select('id')
            .eq('family_space_id', familySpaceId);
        if (treeError) throw treeError;
        const treeIds = (trees || []).map((tree) => tree.id);
        const familyScope = treeIds.length
            ? `family_space_id.eq.${familySpaceId},clan_tree_id.in.(${treeIds.join(',')})`
            : `family_space_id.eq.${familySpaceId}`;

        let dbQuery = supabase
            .from('persons')
            .select('id, first_name, last_name, full_name, avatar_url, gender, is_alive, status, claimed_by, birth_date, date_of_birth, current_location, place_of_birth, hide_birth_date, hide_location', { count: 'exact' })
            .or(familyScope)
            .or('status.is.null,status.neq.deleted');
        if (query) {
            dbQuery = dbQuery.or(`full_name.ilike.%${query}%,first_name.ilike.%${query}%,last_name.ilike.%${query}%`);
        }
        if (city) {
            dbQuery = dbQuery.or('hide_location.is.null,hide_location.eq.false');
            dbQuery = dbQuery.or(`current_location.ilike.%${city}%,place_of_birth.ilike.%${city}%`);
        }
        if (gender && ['male', 'female', 'other', 'unknown'].includes(gender)) {
            dbQuery = dbQuery.eq('gender', gender);
        }
        if (birthYear.length === 4) {
            dbQuery = dbQuery.or('hide_birth_date.is.null,hide_birth_date.eq.false');
            dbQuery = dbQuery.or(`birth_date.ilike.${birthYear}%,date_of_birth.ilike.${birthYear}%`);
        }
        const offset = (page - 1) * pageSize;
        const { data, count, error } = await dbQuery
            .order('full_name', { ascending: true, nullsFirst: false })
            .order('id', { ascending: true })
            .range(offset, offset + pageSize - 1);
        if (error) throw error;
        const safeMembers = (data || []).map((person) => {
            const safe = { ...person };
            if (safe.hide_birth_date) {
                safe.birth_date = null;
                safe.date_of_birth = null;
            }
            if (safe.hide_location) {
                safe.current_location = null;
                safe.place_of_birth = null;
            }
            delete safe.hide_birth_date;
            delete safe.hide_location;
            return safe;
        });

        res.set('Cache-Control', 'no-store');
        return res.json({
            family_space_id: familySpaceId,
            members: safeMembers,
            page,
            page_size: pageSize,
            total: count || 0,
            total_pages: Math.ceil((count || 0) / pageSize),
        });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
};

/** Get full Tree Data (Nodes + Relationships) for a specific family space. */
export const getTreeData = async (req, res) => {
    try {
        let { family_space_id } = req.query;
        const { user, adminRole } = req;
        let canManageClaimedPeople = canManageClaimedProfiles(adminRole);

        // ── Smart Family Space Resolution (mirrors getMembers logic) ──
        const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(family_space_id);

        if (!isValidUuid) {
            // Provided ID is missing, invalid, or a placeholder like 'DEFAULT_FAMILY_ID'
            // Auto-detect from user's memberships, preferring the space they own
            const { data: myMemberships } = await supabase
                .from('family_memberships')
                .select('family_space_id, role')
                .eq('user_id', user.id);

            if (myMemberships?.length > 0) {
                const ownerSpace = myMemberships.find(m => m.role === 'owner');
                family_space_id = ownerSpace
                    ? ownerSpace.family_space_id
                    : myMemberships[0].family_space_id;
                console.log(`[getTreeData] Auto-detected family_space_id: ${family_space_id} (role: ${ownerSpace ? 'owner' : myMemberships[0].role})`);
            }
        }

        if (!family_space_id) {
            return res.status(400).json({ error: 'Could not determine family_space_id' });
        }

        console.log(`[getTreeData] Fetching tree for family_space_id: ${family_space_id}`);

        // RBAC: non-admin must be a member of this space
        if (!adminRole) {
            const { data: membership } = await supabase
                .from('family_memberships')
                .select('role')
                .eq('family_space_id', family_space_id)
                .eq('user_id', user.id)
                .maybeSingle();

            if (!membership) {
                return res.status(403).json({ error: 'Access denied. You are not a member of this family space.' });
            }
            canManageClaimedPeople = canManageClaimedProfiles(membership.role);
        }


        // ── 1. Fetch real persons (has DOB, relationships, profile data) ──
        const { data: pDirect, error: pError } = await supabase
            .from('persons')
            .select('*, family_branches:branch_id (name)')
            .eq('family_space_id', family_space_id);
        if (pError) throw pError;

        // ── 1b. Also try via clan_trees (legacy path) ──
        let personsFromTree = [];
        const { data: trees } = await supabase
            .from('clan_trees')
            .select('id')
            .eq('family_space_id', family_space_id);
        const treeIds = trees?.map(t => t.id) || [];
        if (treeIds.length > 0) {
            const { data: tp } = await supabase
                .from('persons')
                .select('*, family_branches:branch_id (name)')
                .in('clan_tree_id', treeIds);
            personsFromTree = tp || [];
        }

        // Merge both persons sources (deduplicate by id)
        const personIdsSeen = new Set();
        const allPersons = [];
        for (const p of [...(pDirect || []), ...personsFromTree]) {
            if (p.status === 'deleted') continue;
            if (!personIdsSeen.has(p.id)) {
                personIdsSeen.add(p.id);
                allPersons.push(p);
            }
        }

        // ── 2. ALWAYS merge with family_memberships ──
        // Split into two queries to avoid silent FK join issues.
        // Step A: get all user_ids in this family space
        const { data: memberships, error: memErr } = await supabase
            .from('family_memberships')
            .select('user_id, role, status')
            .eq('family_space_id', family_space_id);

        console.log(`[getTreeData] memberships count: ${memberships?.length ?? 'error'}`, memErr?.message);

        // Set of user_ids already represented by a real persons record
        const claimedUserIds = new Set(
            allPersons.filter(p => p.claimed_by).map(p => p.claimed_by)
        );
        const personIdsSet = new Set(allPersons.map(p => p.id));
        const removedFromTreeUserIds = new Set(
            [...(pDirect || []), ...personsFromTree]
                .filter((p) => p.status === 'deleted' && p.claimed_by)
                .map((p) => p.claimed_by)
        );

        if (memberships && memberships.length > 0) {
            // Step B: get user profile details for those user_ids
            // Guard: filter out any null/undefined user_ids
            const memberUserIds = memberships.map(m => m.user_id).filter(Boolean);

            let userProfiles = [];
            if (memberUserIds.length > 0) {
                const { data: up, error: upErr } = await supabase
                    .from('users')
                    .select('id, first_name, last_name, email, avatar_url')
                    .in('id', memberUserIds);
                if (upErr) console.warn('[getTreeData] users fetch error:', upErr.message);
                userProfiles = up || [];
            }

            console.log(`[getTreeData] userProfiles count: ${userProfiles.length}`);

            const userMap = new Map(userProfiles.map(u => [u.id, u]));

            for (const m of memberships) {
                if (!m.user_id) continue; // skip null user_ids
                // Skip if this member already has a person node, or was removed from the tree
                if (claimedUserIds.has(m.user_id) || personIdsSet.has(m.user_id)) continue;
                if (removedFromTreeUserIds.has(m.user_id)) continue;
                const u = userMap.get(m.user_id) || {};
                const firstName = u.first_name || '';
                const lastName = u.last_name || '';
                const fullName = `${firstName} ${lastName}`.trim() || u.email || 'Unknown Member';
                allPersons.push({
                    id: m.user_id,
                    first_name: firstName,
                    last_name: lastName,
                    full_name: fullName,
                    avatar_url: u.avatar_url || null,
                    family_space_id,
                    claimed_by: m.user_id,
                    occupation: m.role || 'Family Member',
                    is_alive: true,
                    is_synthesized: true,
                });
            }
        }



        // Get all clan_tree_ids for this family_space
        const { data: allTrees } = await supabase
            .from('clan_trees')
            .select('id')
            .eq('family_space_id', family_space_id);
        const allTreeIds = allTrees?.map(t => t.id) || [];
        const allPersonIds = allPersons.map(p => p.id);

        let normalizedRelations = [];

        const { data: rels, error: rErr } = await supabase
            .from('person_relations')
            .select('*')
            .eq('clan_tree_id', allTreeIds[0] || null); // Primary tree search
        
        // Fallback: If no tree ID, search by person IDs in space
        let relsByPerson = [];
        if (allPersonIds.length > 0) {
            const { data: relsByPersonRows, error: relsByPersonErr } = await supabase
                .from('person_relations')
                .select('*')
                .or(`person_id_1.in.(${allPersonIds.join(',')}),person_id_2.in.(${allPersonIds.join(',')})`);
            if (relsByPersonErr) {
                console.warn('[getTreeData] person_relations by person id failed:', relsByPersonErr.message);
            } else {
                relsByPerson = relsByPersonRows || [];
            }
        }

        const combinedRels = [...(rels || []), ...relsByPerson];
        const relIdsSeen = new Set();
        
        normalizedRelations = combinedRels.filter(r => {
            if (relIdsSeen.has(r.id)) return false;
            relIdsSeen.add(r.id);
            return true;
        }).map(r => ({
            id: r.id,
            person_id: r.person_id_1,
            related_person_id: r.person_id_2,
            relationship_type: r.relation_type,
            relation_type: r.relation_type,
            relationship_kind: r.relationship_kind || r.relation_type?.split(':')[1] || 'biological',
            relationship_role: r.relationship_role || r.relation_type?.split(':')[2] || 'parent',
            relationship_label: r.relationship_label || null,
            verification_status: r.verification_status || 'user_reported',
            clan_tree_id: r.clan_tree_id,
            family_space_id,
            relationship_source: 'person_relations',
        }));

        // Also check person_relationships (legacy table from treeController.addChild/addParent)
        const { data: rels2 } = await supabase
            .from('person_relationships')
            .select('*')
            .eq('family_space_id', family_space_id);

        // Merge both, deduplicate by id
        (rels2 || []).forEach(r => {
            if (!relIdsSeen.has(r.id)) {
                relIdsSeen.add(r.id);
                normalizedRelations.push({ ...r, relationship_source: 'person_relationships' }); // legacy table shape
            }
        });
        
        // Apply Sensitive Data Redaction from Council Privacy Settings
        const { data: space } = await supabase.from('family_spaces').select('settings').eq('id', family_space_id).single();
        const settings = space?.settings || {};
        
        // Build graph for descendant check if postMortemAccess is enabled
        const childrenMap = new Map();
        if (settings.sensitiveDataRedaction && settings.postMortemAccess) {
            normalizedRelations.forEach(r => {
                if (String(r.relationship_type || r.relation_type || '').toLowerCase().startsWith('parent')) {
                    if (!childrenMap.has(r.person_id)) childrenMap.set(r.person_id, []);
                    childrenMap.get(r.person_id).push(r.related_person_id);
                }
            });
        }
        
        const userNode = allPersons.find(p => p.claimed_by === user.id);
        const userIdNode = userNode ? userNode.id : null;

        const isDescendant = (ancestorId, targetId) => {
            if (!targetId) return false;
            let queue = [ancestorId];
            let visited = new Set();
            while (queue.length > 0) {
                const curr = queue.shift();
                if (curr === targetId) return true;
                if (visited.has(curr)) continue;
                visited.add(curr);
                const children = childrenMap.get(curr) || [];
                queue.push(...children);
            }
            return false;
        };

        await fillPersonsDobFromUsers(allPersons);

        if (settings.sensitiveDataRedaction) {
            allPersons.forEach(p => {
                // Post-Mortem Access rule: Skip redaction for deceased ancestors of the current user
                if (settings.postMortemAccess && p.is_alive === false && isDescendant(p.id, userIdNode)) {
                    return; // Skip redaction
                }

                if (p.date_of_birth != null && p.date_of_birth !== '') {
                    const dobStr = String(p.date_of_birth);
                    p.date_of_birth = dobStr.length >= 4
                        ? `${dobStr.substring(0, 4)}-01-01`
                        : dobStr;
                    // This is a privacy-redacted year, not a real Jan 1 birthday.
                    p.date_of_birth_precision = 'year';
                }
                if (p.latitude) p.latitude = null;
                if (p.longitude) p.longitude = null;
                if (p.current_location) p.current_location = '[REDACTED]';
                if (p.place_of_birth) p.place_of_birth = '[REDACTED]';
                if (p.dna_markers) p.dna_markers = '[REDACTED]';
            });
        }

        console.log(`[getTreeData] Sending ${allPersons.length} persons and ${normalizedRelations.length} relations`);
        normalizedRelations.forEach(r => {
            const p1 = allPersons.find(p => p.id === r.person_id);
            const p2 = allPersons.find(p => p.id === r.related_person_id);
            console.log(`[REL] ${p1?.full_name || r.person_id} -> ${p2?.full_name || r.related_person_id} (${r.relationship_type})`);
        });

        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0',
            'Surrogate-Control': 'no-store'
        });

        // Family space display name for mobile tree chrome
        let familyName = null;
        try {
            const { data: space } = await supabase
                .from('family_spaces')
                .select('name')
                .eq('id', family_space_id)
                .maybeSingle();
            familyName = space?.name || null;
        } catch (_) {
            familyName = null;
        }

        res.json({
            persons: allPersons,
            relationships: normalizedRelations,
            family_space_id,
            family_name: familyName,
            can_manage_claimed_people: canManageClaimedPeople,
        });

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

const relationTouchingPerson = (personId) =>
    `person_id_1.eq.${personId},person_id_2.eq.${personId}`;

const legacyRelationTouchingPerson = (personId) =>
    `person_id.eq.${personId},related_person_id.eq.${personId}`;

const deleteRelationsForPerson = async (personId) => {
    await supabase.from('person_relations').delete().or(relationTouchingPerson(personId));
    await supabase.from('person_relationships').delete().or(legacyRelationTouchingPerson(personId));
};

const removePersonRecord = async (personRow) => {
    if (personRow?.claimed_by) {
        const { error } = await supabase
            .from('persons')
            .update({ status: 'deleted', updated_at: new Date().toISOString() })
            .eq('id', personRow.id);
        if (error) throw error;
        return;
    }
    const { error } = await supabase.from('persons').delete().eq('id', personRow.id);
    if (error) throw error;
};

const loadFamilyTreeGraph = async (familySpaceId, currentUserId = null) => {
    const { data: persons, error: personsErr } = await supabase
        .from('persons')
        .select('id, full_name, first_name, last_name, claimed_by, role, status, clan_tree_id')
        .eq('family_space_id', familySpaceId);
    if (personsErr) throw personsErr;

    const activePersons = (persons || []).filter((p) => p.status !== 'deleted');
    const ids = activePersons.map((p) => p.id);
    let relations = [];
    if (ids.length) {
        const inList = ids.join(',');
        const treeIds = [...new Set(activePersons.map((p) => p.clan_tree_id).filter(Boolean))];
        const [{ data: relsByPerson }, { data: relsByTree }, { data: rels2 }] = await Promise.all([
            supabase
                .from('person_relations')
                .select('id, person_id_1, person_id_2, relation_type')
                .or(`person_id_1.in.(${inList}),person_id_2.in.(${inList})`),
            treeIds.length
                ? supabase
                    .from('person_relations')
                    .select('id, person_id_1, person_id_2, relation_type')
                    .in('clan_tree_id', treeIds)
                : Promise.resolve({ data: [] }),
            supabase
                .from('person_relationships')
                .select('id, person_id, related_person_id, relationship_type')
                .eq('family_space_id', familySpaceId)
        ]);
        const seen = new Set();
        relations = [...(relsByPerson || []), ...(relsByTree || []), ...(rels2 || [])].filter((r) => {
            if (!r?.id || seen.has(r.id)) return false;
            seen.add(r.id);
            return true;
        });
    }

    const { data: space } = await supabase
        .from('family_spaces')
        .select('owner_id')
        .eq('id', familySpaceId)
        .maybeSingle();

    const ownerPersonIds = activePersons
        .filter((p) => space?.owner_id && p.claimed_by === space.owner_id)
        .map((p) => p.id);
    const rootPersonIds = activePersons
        .filter((p) => String(p.role || '').toLowerCase().includes('root'))
        .map((p) => p.id);
    const selfPersonIds = currentUserId
        ? activePersons.filter((p) => p.claimed_by === currentUserId).map((p) => p.id)
        : [];

    return {
        activePersons,
        personIds: ids,
        relations,
        anchorPersonIds: [...ownerPersonIds, ...rootPersonIds, ...selfPersonIds]
    };
};

const getPersonRemovalPlan = async ({ personId, familySpaceId, userId, familyRole }) => {
    const { data: foundPerson, error: personError } = await supabase
        .from('persons')
        .select('id, family_space_id, full_name, first_name, last_name, claimed_by, status')
        .eq('id', personId)
        .eq('family_space_id', familySpaceId)
        .maybeSingle();
    if (personError) throw personError;

    let person = foundPerson;
    let isMembershipPlaceholder = false;
    if (!person) {
        const { data: membership, error: membershipError } = await supabase
            .from('family_memberships')
            .select('user_id')
            .eq('family_space_id', familySpaceId)
            .eq('user_id', personId)
            .maybeSingle();
        if (membershipError) throw membershipError;

        if (membership?.user_id) {
            const { data: profile, error: profileError } = await supabase
                .from('users')
                .select('first_name, last_name, email')
                .eq('id', membership.user_id)
                .maybeSingle();
            if (profileError) throw profileError;
            person = {
                id: membership.user_id,
                family_space_id: familySpaceId,
                full_name: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim() || profile?.email || 'Family member',
                claimed_by: membership.user_id,
                status: 'active',
            };
            isMembershipPlaceholder = true;
        }
    }

    if (!person || person.status === 'deleted') throw Object.assign(new Error('Person not found in this family tree'), { status: 404 });

    const adminRoles = new Set(['owner', 'admin', 'co-admin', 'family-admin', 'super_admin', 'super-admin']);
    if (person.claimed_by && !adminRoles.has(familyRole)) {
        throw Object.assign(new Error('This profile is linked to a member account. Only a family admin can remove it from the tree.'), { status: 403 });
    }

    if (isMembershipPlaceholder) {
        return {
            person,
            isMembershipPlaceholder,
            disconnectedIds: [],
            disconnectedPeople: [],
            disconnectedRows: [],
            confirmedPersonIds: [String(person.id)],
        };
    }

    const graph = await loadFamilyTreeGraph(familySpaceId, userId);
    const disconnectedIds = collectDisconnectedPersonIds({
        personIds: graph.personIds,
        relations: graph.relations,
        removedPersonId: personId,
        anchorPersonIds: graph.anchorPersonIds,
    });
    const disconnectedIdSet = new Set(disconnectedIds.map(String));
    const disconnectedPeople = graph.activePersons
        .filter((entry) => disconnectedIdSet.has(String(entry.id)))
        .map((entry) => ({
            id: String(entry.id),
            name: entry.full_name || [entry.first_name, entry.last_name].filter(Boolean).join(' ').trim() || 'Family member',
        }));
    const disconnectedRows = graph.activePersons.filter((entry) => disconnectedIdSet.has(String(entry.id)));

    return {
        person,
        isMembershipPlaceholder,
        disconnectedIds,
        disconnectedPeople,
        disconnectedRows,
        confirmedPersonIds: [String(person.id), ...disconnectedPeople.map((entry) => entry.id)],
    };
};

const serializePersonRemovalPlan = (plan) => ({
    person: {
        id: String(plan.person.id),
        name: plan.person.full_name || [plan.person.first_name, plan.person.last_name].filter(Boolean).join(' ').trim() || 'Family member',
    },
    also_removed: plan.disconnectedPeople,
    confirmed_person_ids: plan.confirmedPersonIds,
    removal_type: plan.isMembershipPlaceholder ? 'hide_tree_node' : (plan.person.claimed_by ? 'soft_hide_profile' : 'permanent_remove'),
    undo_available: false,
});

export const previewDeletePerson = async (req, res) => {
    try {
        const personId = req.params.person_id;
        const familySpaceId = req.query?.family_space_id;
        if (!familySpaceId || !personId) return res.status(400).json({ error: 'family_space_id is required' });
        const plan = await getPersonRemovalPlan({ personId, familySpaceId, userId: req.user?.id, familyRole: req.familyRole });
        res.json(serializePersonRemovalPlan(plan));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message || 'Could not preview removal' });
    }
};

/**
 * Remove a person from the family tree (wrong add / cleanup).
 * Also drops any branch that is no longer connected to the main family tree.
 * DELETE /clantree/person/:person_id  body: { family_space_id }
 */
export const deletePerson = async (req, res) => {
    try {
        const { person_id: personId } = req.params;
        const familySpaceId = req.body?.family_space_id || req.query?.family_space_id;
        const { user, familyRole } = req;

        if (!familySpaceId || !personId) {
            return res.status(400).json({ error: 'family_space_id is required' });
        }
        const plan = await getPersonRemovalPlan({ personId, familySpaceId, userId: user?.id, familyRole });
        const { person, isMembershipPlaceholder, disconnectedIds, disconnectedRows } = plan;

        // Modern clients bind confirmation to the exact preview. If the family
        // graph changed while the dialog was open, ask them to review the new list.
        if (Array.isArray(req.body?.confirmed_person_ids)) {
            const confirmed = [...new Set(req.body.confirmed_person_ids.map(String))].sort();
            const current = [...new Set(plan.confirmedPersonIds.map(String))].sort();
            if (confirmed.length !== current.length || confirmed.some((id, index) => id !== current[index])) {
                return res.status(409).json({
                    error: 'The family tree changed since you reviewed this removal. Please review the updated list.',
                    removal_preview: serializePersonRemovalPlan(plan),
                });
            }
        }

        const governance = await handleAdminControlledPending(
            user,
            familyRole,
            familySpaceId,
            'delete_member',
            { person_id: personId },
            person
        );
        if (governance?.blocked) {
            return res.status(400).json({ error: governance.message, message: governance.message });
        }
        if (governance?.intercepted) {
            return res.status(202).json({ message: `Removal sent to ${governance.target} for approval.` });
        }

        if (isMembershipPlaceholder) {
            // A deleted claimed-person row is the existing tree-hidden marker used
            // by getTreeData. Leave family_memberships and the user account intact.
            const { error: markerErr } = await supabase
                .from('persons')
                .insert({
                    family_space_id: familySpaceId,
                    claimed_by: person.claimed_by,
                    full_name: person.full_name,
                    status: 'deleted',
                });
            if (markerErr) throw markerErr;

            await logActivity(user.id, 'DELETE_PERSON', 'persons', personId, null, {
                family_space_id: familySpaceId,
                removal_type: 'hide_tree_node',
                removed_person_ids: plan.confirmedPersonIds,
                removed_people: [{ id: String(person.id), name: person.full_name }],
                cascaded_person_ids: [],
            });
            return res.json({
                message: 'Person removed from the family tree',
                id: personId,
                removed_disconnected_ids: [],
                removed_disconnected_people: [],
            });
        }

        console.log('[DELETE_PERSON] prune', {
            personId,
            familySpaceId,
            disconnectedIds
        });

        await deleteRelationsForPerson(personId);
        await removePersonRecord(person);

        for (const extra of disconnectedRows) {
            await deleteRelationsForPerson(extra.id);
            await removePersonRecord(extra);
        }

        const removedPeople = [
            { id: String(person.id), name: person.full_name || [person.first_name, person.last_name].filter(Boolean).join(' ').trim() || 'Family member' },
            ...plan.disconnectedPeople,
        ];
        await logActivity(user.id, 'DELETE_PERSON', 'persons', personId, null, {
            family_space_id: familySpaceId,
            removal_type: plan.person.claimed_by ? 'soft_hide_profile' : 'permanent_remove',
            removed_person_ids: plan.confirmedPersonIds,
            removed_people: removedPeople,
            cascaded_person_ids: disconnectedIds.map(String),
        });
        res.json({
            message: 'Person removed from the family tree',
            id: personId,
            removed_disconnected_ids: disconnectedIds,
            removed_disconnected_people: plan.disconnectedPeople,
        });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/**
 * Update a person's profile data
 */
export const updatePerson = async (req, res) => {
    try {
        const { person_id } = req.params;
        const updates = { ...req.body };
        const { user } = req;

        // Sanitize - remove fields that shouldn't be updated via this simple endpoint
        delete updates.id;
        delete updates.created_at;
        delete updates.family_space_id;
        delete updates.clan_tree_id;

        // Global Governance Intercept
        const { data: currentPerson } = await supabase.from('persons').select('*').eq('id', person_id).single();
        const family_space_id = currentPerson?.family_space_id;
        
        const governance = await handleAdminControlledPending(user, req.familyRole, family_space_id, 'edit_member', updates, currentPerson);
        if (governance?.blocked) {
            return res.status(400).json({ error: governance.message, message: governance.message });
        }
        if (governance?.intercepted) {
            return res.status(202).json({ message: `Update sent to ${governance.target} for approval.` });
        }

        const { data, error } = await supabase
            .from('persons')
            .update(updates)
            .eq('id', person_id)
            .select()
            .single();

        if (error) throw error;

        await logActivity(user.id, 'UPDATE_PERSON', 'persons', person_id, data.family_space_id);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /tree/webview-url — signed-in mobile app URL for admin family-tree WebView.
 * Query: family_space_id (required)
 * Returns a URL containing a short-lived, one-time code (never the access token).
 */
export const getTreeWebviewUrl = async (req, res) => {
    try {
        const { user } = req;
        const familySpaceId = String(
            req.query.family_space_id
            || req.body?.family_space_id
            || ''
        ).trim();

        const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(familySpaceId);
        if (!isValidUuid) {
            return res.status(400).json({
                error: 'family_space_id is required and must be a valid UUID'
            });
        }

        const authHeader = String(req.headers.authorization || '');
        const bearerToken = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';

        if (!bearerToken) {
            return res.status(401).json({ error: 'Bearer token required' });
        }

        const { data: membership } = await supabase
            .from('family_memberships')
            .select('role')
            .eq('family_space_id', familySpaceId)
            .eq('user_id', user.id)
            .maybeSingle();

        if (!membership) {
            return res.status(403).json({ error: 'Access denied. You are not a member of this family space.' });
        }

        const now = new Date();
        const expiresAt = new Date(
            now.getTime() + TREE_WEBVIEW_CODE_TTL_SECONDS * 1000,
        ).toISOString();

        // This table contains only temporary authentication handoffs. Remove
        // expired codes here so abandoned opens do not accumulate indefinitely.
        const { error: cleanupError } = await supabase
            .from('tree_webview_auth_codes')
            .delete()
            .lt('expires_at', now.toISOString());
        if (cleanupError) throw cleanupError;

        const code = createTreeWebviewCode();
        const encryptedToken = encryptTreeWebviewToken(bearerToken);
        const { error: insertError } = await supabase
            .from('tree_webview_auth_codes')
            .insert({
                code_hash: hashTreeWebviewCode(code),
                user_id: user.id,
                family_space_id: familySpaceId,
                ...encryptedToken,
                expires_at: expiresAt,
            });
        if (insertError) throw insertError;

        const frontendBase = String(process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
        const params = new URLSearchParams({
            view: 'app',
            code,
            // Bust SPA/iframe caches whenever tree is opened in the app
            _v: String(Date.now()),
        });
        const url = `${frontendBase}/family-tree/webview/${familySpaceId}?${params.toString()}`;

        res.set('Cache-Control', 'no-store, private');
        res.json({
            url,
            family_space_id: familySpaceId,
            web_app_base: frontendBase
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

/**
 * Atomically consume a short-lived tree WebView handoff code.
 * POST /tree/webview-auth/exchange { code }
 */
export const exchangeTreeWebviewAuthCode = async (req, res) => {
    try {
        const code = String(req.body?.code || '').trim();
        if (!isValidTreeWebviewCode(code)) {
            return res.status(401).json({ error: 'Tree session code is invalid or expired.' });
        }

        const { data: handoff, error } = await supabase
            .from('tree_webview_auth_codes')
            .delete()
            .eq('code_hash', hashTreeWebviewCode(code))
            .gt('expires_at', new Date().toISOString())
            .select('user_id,family_space_id,token_ciphertext,token_iv,token_auth_tag')
            .maybeSingle();

        if (error) throw error;
        if (!handoff) {
            return res.status(401).json({ error: 'Tree session code is invalid or expired.' });
        }

        const accessToken = decryptTreeWebviewToken(handoff);
        const { data: authData, error: authError } = await supabase.auth.getUser(accessToken);
        if (authError || !authData?.user || authData.user.id !== handoff.user_id) {
            return res.status(401).json({ error: 'The signed-in session is no longer valid.' });
        }

        const { data: membership, error: membershipError } = await supabase
            .from('family_memberships')
            .select('role')
            .eq('family_space_id', handoff.family_space_id)
            .eq('user_id', handoff.user_id)
            .maybeSingle();
        if (membershipError) throw membershipError;
        if (!membership) {
            return res.status(403).json({ error: 'Access to this family space is no longer available.' });
        }

        res.set('Cache-Control', 'no-store, private');
        res.set('Pragma', 'no-cache');
        return res.json({
            access_token: accessToken,
            family_space_id: handoff.family_space_id,
        });
    } catch (err) {
        console.error('[TREE WEBVIEW AUTH] Handoff exchange failed:', err.message);
        return res.status(500).json({ error: 'Could not open the family tree session.' });
    }
};
