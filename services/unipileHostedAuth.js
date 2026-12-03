// services/unipileHostedAuth.js
// Mint the "connect your calendar and mailbox" link for a client, and catch Unipile's callback
// when they approve it - so the connection stops being invisible.
//
// Until 2026-09-16 this link was minted by hand from the Unipile dashboard during the call, and
// nothing told us when the client had approved it: the account id had to be read out of the
// dashboard and typed onto the row (docs/wingguy-onboarding-checklist.md, step 2, "the
// connection is invisible to us until Claude goes and looks"). Two things change here:
//
//   1. mintHostedLink()  - one POST to Unipile's hosted-auth endpoint, with `name` = the Client
//      ID and a `notify_url` pointing back at us. Returns the URL to paste.
//   2. handleNotify()    - Unipile POSTs { status, account_id, name } to that notify_url the
//      moment the client approves. We verify the URL's signed token, then set exactly the fields
//      step 2 says to set: Unipile Account ID, Calendar Provider = unipile, Email Provider =
//      unipile, Calendar Read IDs = all (every calendar, so the no-double-booking promise holds),
//      and BLANK Calendar Email (a value there forces the old Google path and Unipile is ignored).
//
// SECURITY: the notify URL carries an HMAC-signed, expiring token bound to the Client ID (same
// shape as routes/zohoAuthRoutes.js `state`), signed with UNIPILE_API_KEY - genuinely secret and
// always present when this flow is usable at all. A forged callback can't attach an account to an
// arbitrary client, and a replayed one past expiry is refused. The payload's `name` must ALSO
// match the token's client id, so a mix-up between two open links can't cross the streams.
//
// Payload shape confirmed against Unipile's docs (developer.unipile.com/docs/hosted-auth):
//   { "status": "CREATION_SUCCESS", "account_id": "e54m8LR22bA7G5qsAc8w", "name": "<our name>" }
// with status "RECONNECTED" for reconnect-type links.
//
// LINKEDIN (Reconnect, 5 Oct 2026 - docs/RECONNECT-BUILD-PLAN.md brick 6): the same link for a
// client's LinkedIn, so connecting it stops being a screen-share. It is a SEPARATE connection from
// mail-and-calendar and must never be mistaken for it:
//   - its callback has its own path (/notify-linkedin/) and its token is signed for the purpose
//     'linkedin', so a mail token is refused there and a LinkedIn token is refused on /notify/;
//   - handleLinkedinNotify() writes ONLY Unipile LinkedIn Account ID + LinkedIn Connected At. It
//     never touches Unipile Account ID or the provider fields - doing so would point the client's
//     mail and calendar at their LinkedIn account.

//
// CALENDAR ONLY (3 Dec 2026): for a client who will not let Wingguy near their email (clients send
// them confidential mail - Courtney Ives, 2 Dec). Same GOOGLE/OUTLOOK chooser, but the link itself
// asks Google/Microsoft for the diary and nothing else, so the approval screen never mentions mail:
//   - Google: calendar + calendar.events + userinfo.email. userinfo.email is only "which account is
//     this" - without Gmail, Unipile cannot tell whose account it is and refuses the connection
//     ("Unable to resolve Google account identity", Courtney's screen 2 Dec). Unipile support
//     (Pierre, 2 Dec) confirmed calendar-only works this way on their default Google app.
//   - Microsoft: Calendars.ReadWrite + Calendars.Read.Shared + User.Read (Pierre confirmed the same).
//   Scopes ride on the LINK, not the dashboard: saving scopes in the dashboard warns it can
//   disconnect every connected Gmail account (Guy's screen 3 Dec), so the dashboard is not touched.
//   Unipile only accepts Google scopes as full URLs, and refuses offline_access in microsoft_scopes
//   (both probed against the live API 3 Dec).
//   - its callback has its own path (/notify-calendar/) and token purpose 'calendar', and writes
//     Email Provider BLANK, so mailProvider.hasMailbox() is false and nothing tries to read mail.
//     (Blank = nylas, and a client with no Nylas grant has no mailbox. MAIL_PROVIDER is not set
//     on prod - checked 3 Dec - so blank cannot fall through to unipile.)

const crypto = require('crypto');
const { CLIENT_FIELDS } = require('../constants/airtableUnifiedConstants');

const LINK_TTL_MS = 24 * 60 * 60 * 1000;        // the link itself (Unipile also expires links on its daily restart)
const NOTIFY_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // the callback token - a client may click days later
const OK_STATUSES = new Set(['CREATION_SUCCESS', 'RECONNECTED']);
// GOOGLE and OUTLOOK each cover mail AND calendar in one approval - the "one click covers both"
// promise in the checklist. MAIL (plain IMAP) is deliberately not offered here: it has no calendar
// behind it, and a client on hosting-only mail needs the conversation, not a chooser.
const DEFAULT_PROVIDERS = ['GOOGLE', 'OUTLOOK'];
const LINKEDIN_PROVIDERS = ['LINKEDIN'];
const LINKEDIN_PURPOSE = 'linkedin';
const CALENDAR_PURPOSE = 'calendar';
const CALENDAR_ONLY_GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
].join(',');
const CALENDAR_ONLY_MICROSOFT_SCOPES = 'Calendars.ReadWrite,Calendars.Read.Shared,User.Read';

function env() {
  const dsn = String(process.env.UNIPILE_DSN || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return {
    apiKey: process.env.UNIPILE_API_KEY || '',
    apiUrl: dsn ? `https://${dsn}` : '',
    base: dsn ? `https://${dsn}/api/v1` : '',
  };
}

function publicBase() {
  return String(process.env.PUBLIC_BASE_URL || process.env.EXTENSION_DIST_SERVER || 'https://pb-webhook-server.onrender.com').replace(/\/+$/, '');
}

function secret() {
  return process.env.UNIPILE_NOTIFY_SECRET || process.env.UNIPILE_API_KEY || '';
}

function sign(payload, key) {
  return crypto.createHmac('sha256', key).update(payload).digest('hex').slice(0, 32);
}

// What is signed. A purpose rides in the signature only (the token text keeps its shape), so the
// default - no purpose - is byte-for-byte what mail-and-calendar links have always carried.
const signed = (payload, purpose) => (purpose ? `${payload}|${purpose}` : payload);

/** A signed, expiring token bound to one client id. base64url so it sits cleanly in a URL path. */
function signNotifyToken(clientId, { now = Date.now(), key = secret(), ttlMs = NOTIFY_TTL_MS, purpose = '' } = {}) {
  if (!key) throw new Error('UNIPILE_API_KEY is not set - cannot sign a notify token');
  if (!clientId || /\./.test(clientId)) throw new Error('client id missing or contains a dot');
  const payload = `${clientId}.${now + ttlMs}`;
  return Buffer.from(`${payload}.${sign(signed(payload, purpose), key)}`).toString('base64url');
}

/** @returns {string|null} the client id the token was minted for, or null if forged/expired. */
function verifyNotifyToken(token, { now = Date.now(), key = secret(), purpose = '' } = {}) {
  try {
    if (!key) return null;
    const [clientId, exp, sig] = Buffer.from(String(token || ''), 'base64url').toString('utf8').split('.');
    if (!clientId || !exp || !sig) return null;
    const expected = sign(signed(`${clientId}.${exp}`, purpose), key);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    if (now > Number(exp)) return null;
    return clientId;
  } catch (_) { return null; }
}

/** The body we send Unipile. Pure, so the test can pin it without a network. */
function buildLinkRequest(clientId, { now = Date.now(), providers = DEFAULT_PROVIDERS, apiUrl, notifyUrl, googleScopes, microsoftScopes } = {}) {
  const body = {
    type: 'create',
    providers,
    api_url: apiUrl,
    expiresOn: new Date(now + LINK_TTL_MS).toISOString(),
    name: clientId,
    notify_url: notifyUrl,
  };
  // Only a calendar-only link carries scopes; every other link stays exactly as it always was
  // (the dashboard's scopes apply).
  if (googleScopes) body.google_scopes = googleScopes;
  if (microsoftScopes) body.microsoft_scopes = microsoftScopes;
  return body;
}

/**
 * Mint the hosted-auth link for one client. Returns { url, expiresAt, providers }.
 * @param {string} clientId
 * @param {object} [deps]  { fetch, now, providers } - injectable for tests
 */
async function mintHostedLink(clientId, deps = {}) {
  const { apiKey, apiUrl, base } = env();
  if (!apiKey || !base) throw new Error('Unipile is not configured on this server (UNIPILE_DSN / UNIPILE_API_KEY)');
  const doFetch = deps.fetch || fetch;
  const now = deps.now || Date.now();
  // deps.linkedin / deps.calendarOnly each switch the WHOLE link: provider or scopes, callback
  // path and token purpose together.
  const linkedin = !!deps.linkedin;
  const calendarOnly = !linkedin && !!deps.calendarOnly;
  let notifyUrl;
  let extra = {};
  if (linkedin) {
    notifyUrl = `${publicBase()}/api/unipile/notify-linkedin/${signNotifyToken(clientId, { now, purpose: LINKEDIN_PURPOSE })}`;
    deps = { ...deps, providers: LINKEDIN_PROVIDERS };
  } else if (calendarOnly) {
    notifyUrl = `${publicBase()}/api/unipile/notify-calendar/${signNotifyToken(clientId, { now, purpose: CALENDAR_PURPOSE })}`;
    deps = { ...deps, providers: DEFAULT_PROVIDERS };
    extra = { googleScopes: CALENDAR_ONLY_GOOGLE_SCOPES, microsoftScopes: CALENDAR_ONLY_MICROSOFT_SCOPES };
  } else {
    notifyUrl = `${publicBase()}/api/unipile/notify/${signNotifyToken(clientId, { now })}`;
  }
  const body = buildLinkRequest(clientId, { now, providers: deps.providers, apiUrl, notifyUrl, ...extra });

  const res = await doFetch(`${base}/hosted/accounts/link`, {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* leave null */ }
  if (!res.ok || !json || !json.url) {
    throw new Error(`Unipile refused the hosted link (HTTP ${res.status}): ${(text || '').slice(0, 300)}`);
  }
  return { url: json.url, expiresAt: body.expiresOn, providers: body.providers, calendarOnly };
}

/** The exact field writes step 2 of the checklist prescribes - nothing more. */
function connectedFields(accountId) {
  return {
    'Unipile Account ID': accountId,
    'Calendar Provider': 'unipile',
    'Email Provider': 'unipile',
    'Calendar Read IDs': 'all',
    [CLIENT_FIELDS.CALENDAR_EMAIL]: null,
  };
}

/**
 * What a CALENDAR-ONLY approval writes: the calendar the same as a full connection, and Email
 * Provider blanked - so a client who once had mail connected and moves to calendar only stops
 * being treated as having a mailbox.
 */
function calendarOnlyConnectedFields(accountId) {
  return { ...connectedFields(accountId), 'Email Provider': null };
}

/**
 * Handle Unipile's callback. Returns a small result object; never throws on a bad payload (the
 * route answers 200 regardless so Unipile doesn't retry a callback we have decided to ignore).
 * @param {string} token   the path token from the notify URL
 * @param {object} body    Unipile's JSON payload
 * @param {object} deps    { clientService, updateFields(recordId, fields), now, logger, calendarOnly }
 */
async function handleNotify(token, body, deps = {}) {
  const now = deps.now || Date.now();
  const log = deps.logger || { info() {}, warn() {} };
  const calendarOnly = !!deps.calendarOnly;
  const clientId = verifyNotifyToken(token, { now, purpose: calendarOnly ? CALENDAR_PURPOSE : '' });
  if (!clientId) return { ok: false, reason: 'bad or expired token' };

  const status = String((body && body.status) || '');
  const accountId = String((body && body.account_id) || '').trim();
  const name = String((body && body.name) || '').trim();
  if (!OK_STATUSES.has(status)) return { ok: false, clientId, reason: `ignored status ${status || '(none)'}` };
  if (!accountId) return { ok: false, clientId, reason: 'no account_id in payload' };
  if (name && name !== clientId) return { ok: false, clientId, reason: `payload name ${name} does not match token client ${clientId}` };

  const cs = deps.clientService || require('./clientService');
  const client = await cs.getClientById(clientId);
  if (!client) return { ok: false, clientId, reason: 'client not found' };
  const recordId = client.recordId || client.id;
  if (!recordId) return { ok: false, clientId, reason: 'client has no record id' };

  const fields = calendarOnly ? calendarOnlyConnectedFields(accountId) : connectedFields(accountId);
  const update = deps.updateFields || defaultUpdateFields;
  await update(recordId, fields);
  log.info(`unipile notify: ${clientId} connected account ${accountId} (${status})${calendarOnly ? ' CALENDAR ONLY' : ''} - provider fields set`);
  return { ok: true, clientId, accountId, status, fields };
}

/** What a LinkedIn approval writes - and all it writes. */
function linkedinConnectedFields(accountId, now = Date.now()) {
  return { 'Unipile LinkedIn Account ID': accountId, 'LinkedIn Connected At': new Date(now).toISOString() };
}

/** Ask Unipile what kind of account this is. '' when it cannot be read. */
async function defaultAccountType(accountId) {
  const { apiKey, base } = env();
  if (!apiKey || !base) return '';
  try {
    const res = await fetch(`${base}/accounts/${encodeURIComponent(accountId)}`, { headers: { 'X-API-KEY': apiKey, Accept: 'application/json' } });
    if (!res.ok) return '';
    const j = await res.json();
    return String((j && j.type) || '').toUpperCase();
  } catch (_) { return ''; }
}

/**
 * Handle Unipile's callback for a LINKEDIN link. Same contract as handleNotify.
 * @param {object} deps  { clientService, updateFields, accountType(accountId), now, logger }
 */
async function handleLinkedinNotify(token, body, deps = {}) {
  const now = deps.now || Date.now();
  const log = deps.logger || { info() {}, warn() {} };
  const clientId = verifyNotifyToken(token, { now, purpose: LINKEDIN_PURPOSE });
  if (!clientId) return { ok: false, reason: 'bad or expired token' };

  const status = String((body && body.status) || '');
  const accountId = String((body && body.account_id) || '').trim();
  const name = String((body && body.name) || '').trim();
  if (!OK_STATUSES.has(status)) return { ok: false, clientId, reason: `ignored status ${status || '(none)'}` };
  if (!accountId) return { ok: false, clientId, reason: 'no account_id in payload' };
  if (name && name !== clientId) return { ok: false, clientId, reason: `payload name ${name} does not match token client ${clientId}` };

  const cs = deps.clientService || require('./clientService');
  const client = await cs.getClientById(clientId);
  if (!client) return { ok: false, clientId, reason: 'client not found' };
  const recordId = client.recordId || client.id;
  if (!recordId) return { ok: false, clientId, reason: 'client has no record id' };
  // The id of their mail-and-calendar connection can never be their LinkedIn one.
  if (client.unipileAccountId && String(client.unipileAccountId).trim() === accountId) {
    return { ok: false, clientId, reason: 'that account id is already this client\'s mail-and-calendar connection' };
  }
  // The link only offers LinkedIn, so anything else coming back is refused. An unreadable type
  // is let through: the id is recorded and the first read of it fails loudly if it is wrong.
  const type = await (deps.accountType || defaultAccountType)(accountId);
  if (type && type !== 'LINKEDIN') return { ok: false, clientId, reason: `account is ${type}, not LinkedIn` };

  const fields = linkedinConnectedFields(accountId, now);
  const update = deps.updateFields || defaultUpdateFields;
  await update(recordId, fields);
  log.info(`unipile notify: ${clientId} connected LINKEDIN account ${accountId} (${status})`);
  return { ok: true, clientId, accountId, status, fields };
}

async function defaultUpdateFields(recordId, fields) {
  const Airtable = require('airtable');
  const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.MASTER_CLIENTS_BASE_ID);
  await base('Clients').update(recordId, fields);
}

module.exports = {
  mintHostedLink,
  handleNotify,
  handleLinkedinNotify,
  linkedinConnectedFields,
  calendarOnlyConnectedFields,
  LINKEDIN_PROVIDERS,
  LINKEDIN_PURPOSE,
  CALENDAR_PURPOSE,
  CALENDAR_ONLY_GOOGLE_SCOPES,
  CALENDAR_ONLY_MICROSOFT_SCOPES,
  signNotifyToken,
  verifyNotifyToken,
  buildLinkRequest,
  connectedFields,
  DEFAULT_PROVIDERS,
  LINK_TTL_MS,
  NOTIFY_TTL_MS,
};
