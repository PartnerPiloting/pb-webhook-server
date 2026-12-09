/**
 * Mask API keys and passwords in text that is about to be shown, stored or sent to an LLM.
 *
 * 9 Dec 2026 (Guy): Owen Pyrah's dossier printed his Claude API key in full. He had emailed it
 * during setup on 26 Aug, and the dossier quotes the opening of every reply. Anything a client
 * emails - a key, a login - was served the same way to whoever asked about that person, and went
 * into the deep-read prompt and the stored payload on the way.
 *
 * The mailbox is untouched: the email itself still holds the value. This only stops a summary
 * from repeating it.
 *
 * Two kinds of match:
 *  1. Things shaped like a key, wherever they sit (sk-..., AWS, GitHub, Slack, Google, Airtable, Bearer).
 *  2. A value written straight after a label - "password: hunter2", "api key = abc123".
 *     Needs a ":" or "=" so ordinary sentences ("the password is wrong") are left alone, and is
 *     skipped inside a web address (?token=...) so links the dossier lists still work.
 */
const KEY_HIDDEN = '[key hidden]';
const PASSWORD_HIDDEN = '[password hidden]';

const KEY_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,                        // Anthropic (sk-ant-...), OpenAI
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,     // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,                           // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,                 // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/g,                       // Google
  /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{32,}/g,            // Airtable personal access token
  /\b(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}/g,  // Stripe
];
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g;
// label, then ":" or "=", then the value. Not when the label is a URL parameter.
const LABELLED = /(?<![?&\w])((?:pass ?word|passcode|pwd|api[ _-]?key|secret(?: key)?|access token|auth token)\s*[:=]\s*)(?!\[(?:key|password) hidden\])(\S{4,})/gi;

function maskSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const re of KEY_SHAPES) out = out.replace(re, KEY_HIDDEN);
  out = out.replace(BEARER, `$1${KEY_HIDDEN}`);
  out = out.replace(LABELLED, (m, label, value) => {
    if (/^https?:\/\//i.test(value)) return m; // "password: https://reset-link" is a link, not a password
    return `${label}${/pass|pwd/i.test(label) ? PASSWORD_HIDDEN : KEY_HIDDEN}`;
  });
  return out;
}

module.exports = { maskSecrets, KEY_HIDDEN, PASSWORD_HIDDEN };
