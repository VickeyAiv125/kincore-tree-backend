const parseDobValue = (raw) => {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s || s.toLowerCase() === 'unknown' || s.toLowerCase() === 'null') return null;
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
        const d = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3], 12));
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const yearOnly = s.match(/^(\d{4})$/);
    if (yearOnly) {
        const d = new Date(Date.UTC(+yearOnly[1], 0, 1, 12));
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (slash) {
        let month = +slash[1];
        let day = +slash[2];
        const year = +slash[3];
        // Prefer DD/MM/YYYY when the first segment cannot be a month (e.g. 26/09/1997).
        if (month > 12 && day <= 12) {
            const tmp = month;
            month = day;
            day = tmp;
        }
        const d = new Date(Date.UTC(year, month - 1, day, 12));
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
};

const personLabel = (person) => {
    const named = [person?.first_name, person?.last_name].filter(Boolean).join(' ').trim();
    return named || person?.full_name || 'This person';
};

/**
 * Missing dates are allowed for historical profiles. Exact dates are compared
 * when both are available; partial precision is handled without a hard stop.
 */
const assertParentChildDob = ({ role, newDobRaw, targetPerson, relationship = 'biological', newDobApproximate = false, targetDobApproximate = false }) => {
    const newDob = parseDobValue(newDobRaw);
    const targetDob = parseDobValue(targetPerson?.date_of_birth || targetPerson?.birth_date);
    const who = role === 'parent' ? 'Parent' : 'Child';
    const name = personLabel(targetPerson);

    if (!newDob) return;

    const today = new Date();
    const endOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 23, 59, 59);
    if (newDob.getTime() > endOfToday) {
        const err = new Error('Date of birth cannot be in the future.');
        err.status = 400;
        throw err;
    }

    if (!targetDob) return;
    // Non-biological relationships are not constrained by biological chronology.
    // Approximate dates can indicate a likely order, but must not hard-block a user.
    if (relationship !== 'biological' || newDobApproximate || targetDobApproximate) return;

    if (role === 'parent' && newDob.getTime() >= targetDob.getTime()) {
        const err = new Error(`Parent date of birth must be earlier than ${name}'s date of birth.`);
        err.status = 400;
        throw err;
    }
    if (role === 'child' && newDob.getTime() <= targetDob.getTime()) {
        const err = new Error(`Child date of birth must be later than ${name}'s date of birth.`);
        err.status = 400;
        throw err;
    }
};

export { parseDobValue, assertParentChildDob };
