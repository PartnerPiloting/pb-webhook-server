// Text out of a LinkedIn profile field, whatever shape it arrives in.
//
// Linked Helper normally sends About / summary / headline as plain strings, but on 2 Dec 2026 one
// profile (linkedin.com/in/goodpeople, client Guy-Wilson) arrived with a non-string About and
// `(profile.about || profile.summary || ...).trim()` threw - so the lead was never saved. One oddly
// shaped profile must never cost us the lead: everything that reads these fields goes through here.

const TEXT_KEYS = ['text', 'value', 'content', 'description', 'summary', 'about', 'body', 'name'];

/** Any value -> trimmed string. Objects and arrays give up the text inside them; junk gives ''. */
function toText(value, depth = 0) {
    if (value == null) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' || typeof value === 'bigint') return String(value);
    if (typeof value === 'boolean') return ''; // `about: true` is a flag, not a bio
    if (depth > 4) return '';
    if (Array.isArray(value)) {
        return value.map(v => toText(v, depth + 1)).filter(Boolean).join('\n').trim();
    }
    if (typeof value === 'object') {
        for (const key of TEXT_KEYS) {
            const found = toText(value[key], depth + 1);
            if (found) return found;
        }
        return '';
    }
    return '';
}

/** First candidate that actually holds text (so an empty object in `about` cannot hide `summary`). */
function firstText(...candidates) {
    for (const c of candidates) {
        const t = toText(c);
        if (t) return t;
    }
    return '';
}

/** The About / bio text of a scraped profile. */
function profileAboutText(profile) {
    const p = profile && typeof profile === 'object' ? profile : {};
    return firstText(p.about, p.summary, p.linkedinDescription);
}

module.exports = { toText, firstText, profileAboutText };
