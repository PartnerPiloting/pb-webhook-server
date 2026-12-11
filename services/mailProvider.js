/**
 * Mail provider adapter — the ONE swappable seam for writing a coach's email, mirroring
 * services/calendarProvider.js (which does the same for calendar). Multi-tenant by construction:
 * every call reads the tenant's OWN Nylas grant, so onboarding a coach = giving them a grant, no
 * code change.
 *
 * WHY THIS EXISTS: creating a Gmail draft through Google's hosted Gmail MCP connector rewrites every
 * hyperlink into a `https://www.google.com/url?q=...` redirect at compose time — baked into the
 * stored message, so recipients hit an interstitial and the sender has to hand-fix every link. Nylas
 * writes the draft straight to the provider's own API (Gmail, Outlook, …), which does NOT rewrite
 * links, so the HTML lands byte-for-byte. This adapter is that clean write path.
 *
 * Provider switch (CALENDAR_PROVIDER is calendar's; mail uses the coach's Nylas grant directly —
 * a mailbox behind a Nylas grant is the only compose path we support, by design). The Google
 * service account is read-only and cannot compose, exactly as in calendarProvider.
 *
 * Nylas v3 Drafts API: POST/GET /v3/grants/{grantId}/drafts[/{id}]. `body` carries HTML verbatim.
 */

const { createSafeLogger } = require('../utils/loggerHelper');

const log = createSafeLogger('SYSTEM', null, 'mail_provider');

// Per-tenant mail backend, independent of the calendar provider. Blank => 'nylas' (back-compat:
// this file was Nylas-only until the Unipile branch landed 2026-07-22). Fed by the `Email Provider`
// master field (coach.emailProvider).
function activeMailProvider(coach) {
  return String((coach && coach.emailProvider) || process.env.MAIL_PROVIDER || 'nylas').trim().toLowerCase();
}

/**
 * Does this coach have a readable mailbox behind whichever provider THEY are on? The one gate
 * every mailbox-touching feature should ask, added 2026-08-15: the follow-up pipeline's guards
 * all checked `coach.nylasGrantId` — a Nylas-only field — so a Unipile tenant with no legacy
 * grant (Julian, migrated 2026-07-22) was refused a brief his mailbox could serve perfectly
 * well. Deliberately does NOT honour the NYLAS_GRANT_ID env fallback: that fallback is the
 * OWNER's grant, and a feature gate falling through to it would read Guy's mailbox for another
 * tenant.
 */
function hasMailbox(coach) {
  if (activeMailProvider(coach) === 'unipile') return !!(coach && coach.unipileAccountId);
  return !!(coach && coach.nylasGrantId);
}

function nylasConfig(coach) {
  const apiKey = process.env.NYLAS_API_KEY;
  const grantId = (coach && coach.nylasGrantId) || process.env.NYLAS_GRANT_ID;
  const apiUri = (process.env.NYLAS_API_URI || 'https://api.us.nylas.com').replace(/\/$/, '');
  return { apiKey, grantId, apiUri };
}

/** Normalise a recipient list: accepts ["a@b.com"] or [{email,name}] → [{email,name}]. */
function toParticipants(list) {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  return arr
    .map((r) => (typeof r === 'string' ? { email: r } : r))
    .filter((r) => r && r.email)
    .map((r) => ({ email: String(r.email).trim(), ...(r.name ? { name: String(r.name).trim() } : {}) }));
}

/**
 * Everyone on a message, WITH their display name and which header they sat in. Added 2026-09-15
 * for the contacts warehouse: the flat fromEmail/toEmails/ccEmails fields above keep addresses
 * only, and an address book needs "Bob Carter", not "bob.carter@acme.com". Purely additive -
 * existing callers read the flat fields and are untouched.
 * @returns {Array<{email:string, name:string|null, role:'from'|'to'|'cc'}>}
 */
function mailParties({ from = [], to = [], cc = [] } = {}) {
  const out = [];
  const seen = new Set();
  for (const [role, list] of [['from', from], ['to', to], ['cc', cc]]) {
    for (const p of list) {
      const email = String((p && p.email) || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      out.push({ email, name: (p && p.name) ? String(p.name).trim() : null, role });
    }
  }
  return out;
}

/**
 * Real attachment filenames from a provider message object (Nylas `filename`, Unipile `name`).
 * Inline parts (signature images, embedded logos) are excluded — "was anything attached" must mean
 * a file the human deliberately sent, and the dossier's email record reports it mechanically from
 * this list rather than trusting an LLM to guess.
 */
function attachmentNames(m) {
  return ((m && m.attachments) || [])
    .filter((a) => a && !a.is_inline && String(a.content_disposition || '').toLowerCase() !== 'inline')
    .map((a) => a.filename || a.name)
    .filter(Boolean);
}

/**
 * Create a draft (no send) in the coach's mailbox via their Nylas grant.
 * @param {object} coach   client record (needs nylasGrantId)
 * @param {object} details { subject, html, to, cc, bcc, replyTo, replyToMessageId }
 *   to/cc/bcc: array of "email" strings or {email,name} objects.
 *   replyToMessageId: Nylas message id being replied to — Nylas sets In-Reply-To/References and
 *   files the draft on that message's thread (a real threaded reply, not a standalone message).
 * @returns {Promise<{ok:boolean, draftId?:string, error?:string, provider:string}>}
 */
async function createDraft(coach, details = {}) {
  // A draft to an address that cannot receive mail just bounces when the coach hits send - refuse it
  // here, the one door every provider's draft goes through (same guard as the booking invite).
  const { undeliverableAddresses, describeUndeliverable } = require('../utils/emailDeliverable');
  const badRecipients = await undeliverableAddresses([].concat(details.to || [], details.cc || [], details.bcc || []));
  if (badRecipients.length) return { ok: false, error: describeUndeliverable(badRecipients), provider: activeMailProvider(coach) };
  if (activeMailProvider(coach) === 'unipile') return createDraftViaUnipile(coach, details);
  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach', provider: 'nylas' };

  const to = toParticipants(details.to);
  if (!to.length) return { ok: false, error: 'at least one "to" recipient is required', provider: 'nylas' };
  const subject = String(details.subject || '').trim();
  if (!subject) return { ok: false, error: 'subject is required', provider: 'nylas' };

  const body = {
    subject,
    body: details.html || '',
    to,
  };
  const cc = toParticipants(details.cc);
  const bcc = toParticipants(details.bcc);
  const replyTo = toParticipants(details.replyTo);
  if (cc.length) body.cc = cc;
  if (bcc.length) body.bcc = bcc;
  if (replyTo.length) body.reply_to = replyTo;
  if (details.replyToMessageId) body.reply_to_message_id = String(details.replyToMessageId).trim();

  const u = `${apiUri}/v3/grants/${grantId}/drafts`;
  let res;
  try {
    res = await fetch(u, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, error: `nylas request failed: ${e.message}`, provider: 'nylas' };
  }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] nylas draft create failed HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `nylas HTTP ${res.status}: ${text.slice(0, 200)}`, provider: 'nylas' };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const d = json.data || json;
  return { ok: true, draftId: d.id, threadId: d.thread_id, provider: 'nylas' };
}

/**
 * Find recent messages in the coach's mailbox — the lookup that feeds replyToMessageId. Works for
 * ANY Nylas grant (Gmail, Outlook, IMAP), so threading never depends on the Gmail connector's ids.
 * @param {object} coach   client record (needs nylasGrantId)
 * @param {object} query   { from, anyEmail, subject, threadId, receivedAfter, queryImap, limit }
 *   — all optional, newest first. anyEmail matches the address in ANY field (from/to/cc/bcc) —
 *   the "correspondence with this person, both directions" filter.
 *   receivedAfter = epoch SECONDS (Nylas `received_after`). queryImap
 *   makes Nylas query the IMAP server live instead of its 90-day rolling cache — IMAP grants
 *   (e.g. Zoho mail) only; pass it when the window reaches beyond ~90 days. Deliberately NO
 *   search_query_native: Google/Microsoft restrict which params combine with it and IMAP has
 *   no equivalent, so it does not abstract across providers — these typed filters do.
 * @returns {Promise<{ok:boolean, messages?:Array<{id,threadId,subject,from,date,snippet}>, error?:string}>}
 */
async function findMessages(coach, { from, anyEmail, subject, threadId, receivedAfter, queryImap, limit } = {}) {
  if (activeMailProvider(coach) === 'unipile') return findMessagesViaUnipile(coach, { from, anyEmail, subject, threadId, receivedAfter, limit });
  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach' };

  const params = new URLSearchParams();
  params.set('limit', String(Math.min(Math.max(parseInt(limit, 10) || 5, 1), 20)));
  if (from) params.set('from', String(from).trim());
  if (anyEmail) params.set('any_email', String(anyEmail).trim());
  if (subject) params.set('subject', String(subject).trim());
  if (threadId) params.set('thread_id', String(threadId).trim());
  if (receivedAfter) params.set('received_after', String(Math.floor(Number(receivedAfter))));
  if (queryImap) params.set('query_imap', 'true');

  const u = `${apiUri}/v3/grants/${grantId}/messages?${params.toString()}`;
  let res;
  try {
    res = await fetch(u, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
  } catch (e) {
    return { ok: false, error: `nylas request failed: ${e.message}` };
  }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] nylas message search failed HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `nylas HTTP ${res.status}: ${text.slice(0, 200)}` };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const messages = (json.data || []).map((m) => ({
    id: m.provider_id || m.id,
    threadId: m.thread_id,
    subject: m.subject,
    from: toParticipants(m.from).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email)).join(', '),
    fromEmail: (toParticipants(m.from)[0] || {}).email || null,
    to: toParticipants(m.to).map((p) => p.email).join(', '),
    date: m.date ? new Date(m.date * 1000).toISOString() : null,
    snippet: m.snippet,
    attachments: attachmentNames(m),
  }));
  return { ok: true, messages };
}

/**
 * Read ONE full message from the coach's mailbox by Nylas message id (the "now read it" step
 * after findMessages). Returns the whole message including the HTML body.
 * @returns {Promise<{ok:boolean, message?:object, error?:string}>}
 */
async function getMessage(coach, messageId) {
  if (activeMailProvider(coach) === 'unipile') return getMessageViaUnipile(coach, messageId);
  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach' };
  if (!messageId) return { ok: false, error: 'messageId required' };
  const u = `${apiUri}/v3/grants/${grantId}/messages/${encodeURIComponent(messageId)}`;
  let res;
  try {
    res = await fetch(u, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
  } catch (e) {
    return { ok: false, error: `nylas request failed: ${e.message}` };
  }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] nylas message read failed HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `nylas HTTP ${res.status}: ${text.slice(0, 200)}` };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const m = json.data || json;
  return {
    ok: true,
    message: {
      id: m.provider_id || m.id,
      threadId: m.thread_id,
      subject: m.subject,
      from: toParticipants(m.from).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email)).join(', '),
      to: toParticipants(m.to).map((p) => p.email).join(', '),
      cc: toParticipants(m.cc).map((p) => p.email).join(', '),
      date: m.date ? new Date(m.date * 1000).toISOString() : null,
      body: m.body || '',
      snippet: m.snippet,
      attachments: attachmentNames(m),
    },
  };
}

/**
 * List ALL messages in a recent window, walking Nylas's page cursor — the "pull the window once"
 * read behind the follow-up sweep. findMessages is single-page (≤20) and keyed on a participant;
 * this gathers the whole window so a sweep costs a handful of calls total instead of one-per-lead.
 * Newest first, read-only. Each message carries `toEmails` + `ccEmails` (lowercased) so the caller
 * can group by thread and count participants — a 2-party thread is a 1:1 (you + the lead), a 3+
 * party thread is an introduction/group. That participant count is how the sweep avoids counting an
 * intro-thread message as a "reply owed". Direction is inferred without the coach's own address.
 * @param {object} coach client record (needs nylasGrantId)
 * @param {object} opts  { after: epoch SECONDS, before: epoch SECONDS (optional upper bound), max: hard cap on messages (default 5000), pageSize }
 * @returns {Promise<{ok:boolean, messages?:Array, truncated?:boolean, error?:string}>}
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// metaOnly (11 Dec 2026): who / when / which thread, no message text - for callers that never read
// the snippet. On Unipile that is the provider's own "speed up the response" switch (meta_only), and
// it is what lets a page-load read ask for 250 at a time. The follow-up list's live read uses it: with
// full bodies, 50 at a time, Guy's week of mail took 3 to 9 minutes that day. Ignored on Nylas.
async function listRecent(coach, { after, before, max = 3000, pageSize = 50, metaOnly = false } = {}) {
  if (activeMailProvider(coach) === 'unipile') return listRecentViaUnipile(coach, { after, before, max, pageSize, metaOnly });
  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach' };

  const per = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 50);
  const out = [];
  let pageToken = null;
  let truncated = false;
  let partialError = null;

  for (let guard = 0; guard < 120; guard++) { // hard loop cap — never spin on a bad cursor
    const params = new URLSearchParams();
    params.set('limit', String(per));
    if (after) params.set('received_after', String(Math.floor(Number(after))));
    if (before) params.set('received_before', String(Math.floor(Number(before))));
    if (pageToken) params.set('page_token', pageToken);
    const u = `${apiUri}/v3/grants/${grantId}/messages?${params.toString()}`;

    // Fetch ONE page, retrying transient errors — deep Gmail pagination 504s intermittently.
    let json = null; let lastErr = null;
    for (let attempt = 0; attempt < 3 && json === null; attempt++) {
      if (attempt) await sleep(500 * attempt);
      let res;
      try {
        res = await fetch(u, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
      } catch (e) { lastErr = `request failed: ${e.message}`; continue; }
      const text = await res.text();
      if (res.ok) { try { json = JSON.parse(text); } catch (_) { json = {}; } break; }
      lastErr = `HTTP ${res.status}: ${text.slice(0, 150)}`;
      if (!(res.status >= 500 || res.status === 429)) break; // 4xx (non-429) won't improve on retry
    }

    if (json === null) {
      // Page failed after retries. Return what we HAVE (partial) rather than losing the whole sweep —
      // a partial window still beats none. Only a first-page failure is a hard error.
      if (!out.length) return { ok: false, error: `nylas ${lastErr}` };
      log.warn(`[mailProvider] listRecent partial after ${out.length} msgs: ${lastErr}`);
      partialError = lastErr; truncated = true; break;
    }

    for (const m of (json.data || [])) {
      out.push({
        id: m.provider_id || m.id,
        threadId: m.thread_id,
        subject: m.subject,
        fromEmail: (toParticipants(m.from)[0] || {}).email || null,
        toEmails: toParticipants(m.to).map((p) => p.email.toLowerCase()),
        ccEmails: toParticipants(m.cc).map((p) => p.email.toLowerCase()),
        parties: mailParties({ from: toParticipants(m.from), to: toParticipants(m.to), cc: toParticipants(m.cc) }),
        date: m.date ? new Date(m.date * 1000).toISOString() : null,
        snippet: m.snippet,
      });
    }
    pageToken = json.next_cursor || null;
    if (out.length >= max) { truncated = !!pageToken; break; }
    if (!pageToken || !(json.data || []).length) break;
  }
  return { ok: true, messages: out.slice(0, max), truncated, partialError };
}

/**
 * Read a draft back (used to VERIFY the stored HTML — the "are the links clean?" proof, and any
 * future read need). Returns the raw Nylas draft object.
 * @returns {Promise<{ok:boolean, draft?:object, error?:string}>}
 */
async function getDraft(coach, draftId) {
  if (activeMailProvider(coach) === 'unipile') return getDraftViaUnipile(coach, draftId);
  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach' };
  if (!draftId) return { ok: false, error: 'draftId required' };
  const u = `${apiUri}/v3/grants/${grantId}/drafts/${encodeURIComponent(draftId)}`;
  let res;
  try {
    res = await fetch(u, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
  } catch (e) {
    return { ok: false, error: `nylas request failed: ${e.message}` };
  }
  const textBody = await res.text();
  if (!res.ok) return { ok: false, error: `nylas HTTP ${res.status}: ${textBody.slice(0, 200)}` };
  let json = {}; try { json = JSON.parse(textBody); } catch (_) { /* leave empty */ }
  return { ok: true, draft: json.data || json };
}

/* ---- Unipile mail (the Nylas replacement — draft-create VALIDATED live 2026-07-22) --------------
 * Same clean-write rationale as Nylas: POST /api/v1/drafts writes the HTML straight to the provider.
 * ONE Unipile account_id covers a tenant's mail AND calendar (coach.unipileAccountId). Selected per
 * tenant by coach.emailProvider='unipile' (blank => nylas). Creds: UNIPILE_API_KEY + UNIPILE_DSN.
 * Shape differences from Nylas, all confirmed against the live API 2026-07-22:
 *   - participants are { identifier: <email>, display_name? } — NOT { email, name }.
 *   - create draft: POST /drafts { account_id, to:[{identifier}], subject, body(HTML), reply_to } ->
 *     { draft_id }. reply_to = the email id to thread on (Unipile or provider id).
 *   - a message's date is an ISO STRING (not epoch seconds); the list `after`/`before` filters want
 *     ISO 8601 WITH milliseconds (the OPPOSITE of the calendar endpoint, which wants NO ms).
 *   - list free-text is `search` (spans subject AND body — Nylas had a subject-only filter).
 *   - a message's usable id is `provider_id`, NOT the Unipile `id`: GET /emails/{unipile id} 404s,
 *     GET /emails/{provider_id} 200s (confirmed live). provider_id also works as the reply_to thread
 *     anchor, so the mappers return `provider_id || id`.
 *   - there is NO get-draft endpoint; a draft is a message in Drafts, so getDraft reads it back via
 *     GET /emails/{id} (best-effort). VERIFY-LIVE: that draft_id resolves as an email id, and the
 *     reply/thread behaviour on a real threaded reply. Dormant until emailProvider='unipile'. */

function unipileMailEnv(coach) {
  const dsn = String(process.env.UNIPILE_DSN || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return {
    apiKey: process.env.UNIPILE_API_KEY,
    base: dsn ? `https://${dsn}/api/v1` : '',
    accountId: (coach && coach.unipileAccountId) || process.env.UNIPILE_ACCOUNT_ID,
  };
}

function unipileMailHeaders(apiKey) {
  return { 'X-API-KEY': apiKey, Accept: 'application/json' };
}

// Unipile participant { identifier, display_name } -> { email, name } (the shape toParticipants emits).
function fromUnipileParty(p) {
  if (!p) return null;
  const email = p.identifier || p.email || '';
  if (!email) return null;
  return { email: String(email).trim(), ...(p.display_name ? { name: String(p.display_name).trim() } : {}) };
}
// our internal [{email,name}] -> Unipile's [{identifier, display_name}].
function toUnipileParties(list) {
  return toParticipants(list).map((r) => ({ identifier: r.email, ...(r.name ? { display_name: r.name } : {}) }));
}
function partiesToString(arr, withName) {
  return (arr || []).map(fromUnipileParty).filter(Boolean)
    .map((p) => (withName && p.name ? `${p.name} <${p.email}>` : p.email)).join(', ');
}

function unipileMailListURL(base, accountId, params) {
  const u = new URL(`${base}/emails`);
  u.searchParams.set('account_id', accountId);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  return u.toString();
}

async function createDraftViaUnipile(coach, details = {}) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured', provider: 'unipile' };
  const to = toUnipileParties(details.to);
  if (!to.length) return { ok: false, error: 'at least one "to" recipient is required', provider: 'unipile' };
  const subject = String(details.subject || '').trim();
  if (!subject) return { ok: false, error: 'subject is required', provider: 'unipile' };
  const body = { account_id: accountId, to, subject, body: details.html || '' };
  const cc = toUnipileParties(details.cc); if (cc.length) body.cc = cc;
  const bcc = toUnipileParties(details.bcc); if (bcc.length) body.bcc = bcc;
  if (details.replyToMessageId) body.reply_to = String(details.replyToMessageId).trim();
  let res;
  try {
    res = await fetch(`${base}/drafts`, {
      method: 'POST', headers: { ...unipileMailHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (e) { return { ok: false, error: `unipile request failed: ${e.message}`, provider: 'unipile' }; }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] unipile draft create HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `unipile HTTP ${res.status}: ${text.slice(0, 200)}`, provider: 'unipile' };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  return { ok: true, draftId: json.draft_id || (json.data && json.data.draft_id) || null, provider: 'unipile' };
}

async function findMessagesViaUnipile(coach, { from, anyEmail, subject, threadId, receivedAfter, limit } = {}) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured' };
  const params = {
    limit: Math.min(Math.max(parseInt(limit, 10) || 5, 1), 20),
    from: from ? String(from).trim() : undefined,
    any_email: anyEmail ? String(anyEmail).trim() : undefined,
    search: subject ? String(subject).trim() : undefined, // Unipile 'search' spans subject+body
    thread_id: threadId ? String(threadId).trim() : undefined,
    after: receivedAfter ? new Date(Number(receivedAfter) * 1000).toISOString() : undefined, // ISO WITH ms
  };
  let res;
  try { res = await fetch(unipileMailListURL(base, accountId, params), { headers: unipileMailHeaders(apiKey) }); }
  catch (e) { return { ok: false, error: `unipile request failed: ${e.message}` }; }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] unipile message search HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `unipile HTTP ${res.status}: ${text.slice(0, 200)}` };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const messages = (json.items || json.data || []).map((m) => {
    const fp = fromUnipileParty(m.from_attendee);
    return {
      id: m.provider_id || m.id,
      threadId: m.thread_id,
      subject: m.subject,
      from: fp ? (fp.name ? `${fp.name} <${fp.email}>` : fp.email) : '',
      fromEmail: (fp || {}).email || null,
      to: partiesToString(m.to_attendees, false),
      date: m.date || null, // already ISO
      snippet: String(m.body_plain || '').slice(0, 200),
      attachments: attachmentNames(m),
    };
  });
  return { ok: true, messages };
}

async function getMessageViaUnipile(coach, messageId) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured' };
  if (!messageId) return { ok: false, error: 'messageId required' };
  const u = new URL(`${base}/emails/${encodeURIComponent(messageId)}`);
  u.searchParams.set('account_id', accountId);
  let res;
  try { res = await fetch(u.toString(), { headers: unipileMailHeaders(apiKey) }); }
  catch (e) { return { ok: false, error: `unipile request failed: ${e.message}` }; }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] unipile message read HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `unipile HTTP ${res.status}: ${text.slice(0, 200)}` };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const m = json.data || json;
  const fp = fromUnipileParty(m.from_attendee);
  return {
    ok: true,
    message: {
      id: m.provider_id || m.id,
      threadId: m.thread_id,
      subject: m.subject,
      from: fp ? (fp.name ? `${fp.name} <${fp.email}>` : fp.email) : '',
      to: partiesToString(m.to_attendees, false),
      cc: partiesToString(m.cc_attendees, false),
      date: m.date || null,
      body: m.body || '',
      snippet: String(m.body_plain || '').slice(0, 200),
      attachments: attachmentNames(m),
    },
  };
}

async function listRecentViaUnipile(coach, { after, before, max = 3000, pageSize = 50, metaOnly = false } = {}) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured' };
  const per = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 250);
  const afterISO = after ? new Date(Number(after) * 1000).toISOString() : undefined;
  const beforeISO = before ? new Date(Number(before) * 1000).toISOString() : undefined;
  const out = [];
  let cursor = null; let truncated = false; let partialError = null;
  for (let guard = 0; guard < 120; guard++) {
    const params = { limit: per, after: afterISO, before: beforeISO, cursor: cursor || undefined, meta_only: metaOnly ? 'true' : undefined };
    let json = null; let lastErr = null;
    for (let attempt = 0; attempt < 3 && json === null; attempt++) {
      if (attempt) await sleep(500 * attempt);
      let res;
      try { res = await fetch(unipileMailListURL(base, accountId, params), { headers: unipileMailHeaders(apiKey) }); }
      catch (e) { lastErr = `request failed: ${e.message}`; continue; }
      const text = await res.text();
      if (res.ok) { try { json = JSON.parse(text); } catch (_) { json = {}; } break; }
      lastErr = `HTTP ${res.status}: ${text.slice(0, 150)}`;
      if (!(res.status >= 500 || res.status === 429)) break;
    }
    if (json === null) {
      if (!out.length) return { ok: false, error: `unipile ${lastErr}` };
      log.warn(`[mailProvider] listRecentViaUnipile partial after ${out.length}: ${lastErr}`);
      partialError = lastErr; truncated = true; break;
    }
    const items = json.items || json.data || [];
    for (const m of items) {
      out.push({
        id: m.provider_id || m.id,
        threadId: m.thread_id,
        subject: m.subject,
        fromEmail: (fromUnipileParty(m.from_attendee) || {}).email || null,
        toEmails: (m.to_attendees || []).map(fromUnipileParty).filter(Boolean).map((p) => p.email.toLowerCase()),
        ccEmails: (m.cc_attendees || []).map(fromUnipileParty).filter(Boolean).map((p) => p.email.toLowerCase()),
        parties: mailParties({
          from: [fromUnipileParty(m.from_attendee)].filter(Boolean),
          to: (m.to_attendees || []).map(fromUnipileParty).filter(Boolean),
          cc: (m.cc_attendees || []).map(fromUnipileParty).filter(Boolean),
        }),
        date: m.date || null,
        snippet: String(m.body_plain || '').slice(0, 200),
      });
    }
    cursor = json.cursor || json.next_cursor || null;
    if (out.length >= max) { truncated = !!cursor; break; }
    if (!cursor || !items.length) break;
  }
  return { ok: true, messages: out.slice(0, max), truncated, partialError };
}

// Unipile has no get-draft endpoint — a draft is a message in Drafts, so read it back via the email
// endpoint (best-effort; VERIFY-LIVE that the draft_id resolves as an email id).
async function getDraftViaUnipile(coach, draftId) {
  if (!draftId) return { ok: false, error: 'draftId required' };
  const r = await getMessageViaUnipile(coach, draftId);
  if (!r.ok) return { ok: false, error: `unipile has no get-draft endpoint; email-read fallback failed: ${r.error}` };
  return { ok: true, draft: r.message };
}

/**
 * SEND an email from the coach's own mailbox, now. Only the scheduled-send queue calls this
 * (services/scheduledEmails.js, Guy 24 Oct 2026: "schedule it" instead of "put it in my Drafts") -
 * every other door makes a draft and the human presses send. Same shape and same undeliverable
 * guard as createDraft.
 * @returns {Promise<{ok:boolean, messageId?:string, threadId?:string, error?:string, provider:string}>}
 */
async function sendMessage(coach, details = {}) {
  const { undeliverableAddresses, describeUndeliverable } = require('../utils/emailDeliverable');
  const badRecipients = await undeliverableAddresses([].concat(details.to || [], details.cc || [], details.bcc || []));
  if (badRecipients.length) return { ok: false, error: describeUndeliverable(badRecipients), provider: activeMailProvider(coach) };
  const to = toParticipants(details.to);
  if (!to.length) return { ok: false, error: 'at least one "to" recipient is required', provider: activeMailProvider(coach) };
  const subject = String(details.subject || '').trim();
  if (!subject) return { ok: false, error: 'subject is required', provider: activeMailProvider(coach) };
  if (activeMailProvider(coach) === 'unipile') return sendViaUnipile(coach, { ...details, subject });

  const { apiKey, grantId, apiUri } = nylasConfig(coach);
  if (!apiKey || !grantId) return { ok: false, error: 'NYLAS_API_KEY / grant not configured for this coach', provider: 'nylas' };
  const body = { subject, body: details.html || '', to };
  const cc = toParticipants(details.cc); if (cc.length) body.cc = cc;
  const bcc = toParticipants(details.bcc); if (bcc.length) body.bcc = bcc;
  if (details.replyToMessageId) body.reply_to_message_id = String(details.replyToMessageId).trim();
  let res;
  try {
    res = await fetch(`${apiUri}/v3/grants/${grantId}/messages/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) { return { ok: false, error: `nylas request failed: ${e.message}`, provider: 'nylas' }; }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] nylas send failed HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `nylas HTTP ${res.status}: ${text.slice(0, 200)}`, provider: 'nylas' };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  const d = json.data || json;
  return { ok: true, messageId: d.id || null, threadId: d.thread_id || null, provider: 'nylas' };
}

// Unipile's send endpoint takes multipart form fields; the recipient lists go as JSON text.
async function sendViaUnipile(coach, details = {}) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured', provider: 'unipile' };
  const form = new FormData();
  form.append('account_id', accountId);
  form.append('subject', details.subject);
  form.append('body', details.html || '');
  form.append('to', JSON.stringify(toUnipileParties(details.to)));
  const cc = toUnipileParties(details.cc); if (cc.length) form.append('cc', JSON.stringify(cc));
  const bcc = toUnipileParties(details.bcc); if (bcc.length) form.append('bcc', JSON.stringify(bcc));
  if (details.replyToMessageId) form.append('reply_to', String(details.replyToMessageId).trim());
  let res;
  try {
    res = await fetch(`${base}/emails`, { method: 'POST', headers: unipileMailHeaders(apiKey), body: form });
  } catch (e) { return { ok: false, error: `unipile request failed: ${e.message}`, provider: 'unipile' }; }
  const text = await res.text();
  if (!res.ok) {
    log.warn(`[mailProvider] unipile send HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { ok: false, error: `unipile HTTP ${res.status}: ${text.slice(0, 200)}`, provider: 'unipile' };
  }
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  return { ok: true, messageId: json.tracking_id || json.id || (json.data && json.data.id) || null, threadId: null, provider: 'unipile' };
}

/* ---------------------------------------------------------------------------------------------
 * The inbox itself (wingguy_inbox, 2 Nov 2026) - list what is IN the inbox, read a whole thread,
 * and take a thread out of the inbox (archive) or put it back. Unipile only: Nylas tenants are
 * legacy and get a plain "not supported".
 *
 * Archive on a Google mailbox = rewrite the message's folders without INBOX (Gmail folders are its
 * labels, so the others stay put) - proven live on Guy's account 2 Nov: PUT /emails/{id}
 * {folders:[...]} 200 EmailUpdated, Gmail showed it gone and back.
 *
 * Archive on an OUTLOOK mailbox is a different move (built 10 Nov 2026, NOT yet proven live): an
 * Outlook email sits in exactly ONE folder, so there is no INBOX label to take off. Unipile's own
 * reference for PUT /emails/{id}: "folders - the names of the folders to which the email should be
 * moved. Outlook and IMAP accounts accept only one folder", and the move may carry the whole
 * conversation. So: find the mailbox's Archive folder (GET /folders, role "archive"), move there by
 * NAME, and restore = move back to the folder with role "inbox". Every move is then READ BACK, and
 * a move that cannot be confirmed says so rather than claiming it worked.
 * SWITCHED OFF until a real Outlook mailbox has proven it: INBOX_FOLDER_ARCHIVE_CLIENTS (Render
 * env) = a comma list of client ids allowed to try it, or "all". Empty = refused, as before.
 * IMAP stays refused - nobody has looked at it.
 * Known gap: Unipile's folder list can lag Gmail - three of Guy's sent mails sat in his Gmail inbox
 * while Unipile still had them as SENT only. Guy's own inbox therefore runs on the direct Gmail
 * login instead (services/wingguyInboxMcp.js).
 * ------------------------------------------------------------------------------------------- */

async function unipileGet(coach, path, params = {}) {
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  if (!apiKey || !base || !accountId) return { ok: false, error: 'UNIPILE_API_KEY / UNIPILE_DSN / account not configured' };
  const u = new URL(`${base}${path}`);
  u.searchParams.set('account_id', accountId);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  let res;
  try { res = await fetch(u.toString(), { headers: unipileMailHeaders(apiKey) }); }
  catch (e) { return { ok: false, error: `unipile request failed: ${e.message}` }; }
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `unipile HTTP ${res.status}: ${text.slice(0, 200)}` };
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* leave empty */ }
  return { ok: true, json };
}

function fromUnipileInboxMessage(m) {
  const fp = fromUnipileParty(m.from_attendee);
  return {
    id: m.id,
    threadId: m.thread_id,
    subject: m.subject || '',
    from: fp ? (fp.name ? `${fp.name} <${fp.email}>` : fp.email) : '',
    to: partiesToString(m.to_attendees, true),
    cc: partiesToString(m.cc_attendees, true),
    date: m.date || null,
    text: m.body_plain || '',
    html: m.body || '',
    folders: m.folders || [],
    unread: !m.read_date || (m.folders || []).includes('UNREAD'),
    attachments: attachmentNames(m),
  };
}

/** Is this client on the list allowed to archive on a folder (Outlook) mailbox? Off unless named. */
function folderArchiveAllowed(coach) {
  const v = String(process.env.INBOX_FOLDER_ARCHIVE_CLIENTS || '').trim().toLowerCase();
  if (!v) return false;
  if (v === 'all') return true;
  const id = String((coach && coach.clientId) || '').trim().toLowerCase();
  return !!id && v.split(/[,;\s]+/).filter(Boolean).includes(id);
}

/**
 * The mailbox's kind - GOOGLE_OAUTH, OUTLOOK, MAIL (IMAP)... - which decides how archive works.
 * style 'label' = Gmail (take the INBOX label off); 'folder' = Outlook (move to the Archive folder).
 */
async function mailboxKind(coach) {
  if (activeMailProvider(coach) !== 'unipile') return { ok: false, error: 'not supported on this mail provider' };
  const { accountId } = unipileMailEnv(coach);
  const r = await unipileGet(coach, `/accounts/${encodeURIComponent(accountId)}`);
  if (!r.ok) return r;
  const type = String(r.json.type || '').toUpperCase();
  const style = type === 'GOOGLE_OAUTH' ? 'label' : (/OUTLOOK|MICROSOFT/.test(type) ? 'folder' : null);
  return { ok: true, type, style, archiveSupported: style === 'label' || (style === 'folder' && folderArchiveAllowed(coach)) };
}

/**
 * What the person is told when their mailbox has no Archive folder (Guy, 13 Nov 2026: "would the
 * user get explicit directions?" - before this they got a bare "couldn't find", once per email, and
 * Claude made up the rest). Making a folder called Archive is the sure fix, because the folder is
 * also found by NAME below; Outlook's own Archive button is the quicker one.
 */
const NO_ARCHIVE_FOLDER = "this mailbox has no Archive folder yet, so nothing was changed. To fix it: in Outlook, pick any email and press Archive once - Outlook makes the folder. Or make a new folder called exactly Archive. Then ask again.";

/**
 * The mailbox's inbox and archive folders. By the role Unipile gives them first; if no folder
 * carries the role, by NAME (a folder called exactly "Archive" / "Inbox") - so a mailbox whose
 * Archive folder is there but untagged is not told it has none.
 */
async function inboxAndArchiveFolders(coach) {
  const r = await unipileGet(coach, '/folders');
  if (!r.ok) return r;
  const items = r.json.items || [];
  const find = (role) => items.find((f) => String(f.role || '').toLowerCase() === role)
    || items.find((f) => String(f.name || '').trim().toLowerCase() === role) || null;
  return { ok: true, inbox: find('inbox'), archive: find('archive') };
}

/**
 * Can emails be cleared on this mailbox right now? Asked ONCE, before the person is offered a
 * clear - so they hear "not on your mailbox" or "you need an Archive folder" before they have sat
 * through the sort and said yes, not after. ready:false carries the words to pass on.
 */
async function archiveReadiness(coach) {
  const kind = await mailboxKind(coach);
  if (!kind.ok) return kind;
  if (!kind.archiveSupported) return { ok: true, ready: false, why: 'off', message: `archiving is not switched on for ${kind.type || 'this'} mailboxes yet` };
  if (kind.style !== 'folder') return { ok: true, ready: true };
  const fo = await inboxAndArchiveFolders(coach);
  if (!fo.ok) return fo;
  if (!fo.archive) return { ok: true, ready: false, why: 'no_archive_folder', message: NO_ARCHIVE_FOLDER };
  if (!fo.inbox) return { ok: true, ready: false, why: 'no_inbox_folder', message: "couldn't find this mailbox's Inbox folder, so nothing was changed" };
  return { ok: true, ready: true };
}

/** Does this message sit in that folder? A message may name its folder by name, id or role. */
function messageInFolder(m, folder) {
  if (!folder) return false;
  const names = [folder.name, folder.id, folder.provider_id, folder.role].filter(Boolean).map((x) => String(x).toLowerCase());
  return (m.folders || []).some((f) => names.includes(String(f).toLowerCase()));
}

/**
 * Archive / restore on a folder mailbox (Outlook). One PUT may move the whole conversation, and a
 * message's id can change when it moves, so: move one, read the thread again, move whatever is
 * still where it was. The last read is the proof - `unconfirmed: true` when the mailbox accepted
 * the move but the read-back does not show it (Unipile's copy can lag the real mailbox).
 */
async function moveThreadByFolder(coach, threadId, inInbox) {
  const fo = await inboxAndArchiveFolders(coach);
  if (!fo.ok) return fo;
  if (!fo.archive) return { ok: false, error: NO_ARCHIVE_FOLDER };
  if (!fo.inbox) return { ok: false, error: "couldn't find this mailbox's Inbox folder, so nothing was changed" };
  const t = await threadMessages(coach, threadId);
  if (!t.ok) return t;
  if (!t.messages.length) return { ok: false, error: 'no such thread' };
  const subject = t.messages[0].subject;
  const dest = inInbox ? fo.inbox : fo.archive;
  // Archive: every message in the inbox goes. Restore: the newest archived message comes back
  // (the same shape as Gmail, where the newest message gets its INBOX label back).
  const waiting = (messages) => {
    if (!inInbox) return messages.filter((m) => messageInFolder(m, fo.inbox));
    if (messages.some((m) => messageInFolder(m, fo.inbox))) return [];
    const archived = messages.filter((m) => messageInFolder(m, fo.archive));
    return archived.length ? [archived[archived.length - 1]] : [];
  };
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  let pending = waiting(t.messages);
  if (inInbox && !pending.length && !t.messages.some((m) => messageInFolder(m, fo.inbox))) {
    return { ok: false, error: 'that email is not in the Archive folder, so there is nothing to put back' };
  }
  const tried = new Set();
  let moved = 0;
  let readBack = true;
  while (pending.length && moved < 25) {
    const m = pending.find((x) => !tried.has(x.id));
    if (!m) break;
    tried.add(m.id);
    let res;
    try {
      res = await fetch(`${base}/emails/${encodeURIComponent(m.id)}?account_id=${encodeURIComponent(accountId)}`, {
        method: 'PUT', headers: { ...unipileMailHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify({ folders: [dest.name] }),
      });
    } catch (e) { return { ok: false, error: `unipile request failed: ${e.message}${moved ? ' (part of the conversation had already moved)' : ''}` }; }
    if (!res.ok) return { ok: false, error: `unipile HTTP ${res.status}: ${(await res.text()).slice(0, 200)}${moved ? ' (part of the conversation had already moved)' : ''}` };
    moved += 1;
    const again = await threadMessages(coach, threadId);
    if (!again.ok || !again.messages.length) { readBack = false; break; }
    pending = waiting(again.messages);
  }
  return { ok: true, subject, moved, folder: dest.name, ...(readBack && !pending.length ? {} : { unconfirmed: true }) };
}

/**
 * Messages currently in the inbox, newest first (one per message - the caller groups by thread).
 * after (ms) = only messages that arrived after then ("since I last looked").
 * The folder is asked for as INBOX, which is Gmail's own id for it. A mailbox that answers "no such
 * folder" (Outlook names its folders by its own ids) is asked again with its inbox folder's real id.
 */
async function listInbox(coach, { limit = 50, cursor, after } = {}) {
  if (activeMailProvider(coach) !== 'unipile') return { ok: false, error: 'not supported on this mail provider' };
  const params = { limit: Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100), cursor: cursor || undefined, after: after ? new Date(Number(after)).toISOString() : undefined };
  let r = await unipileGet(coach, '/emails', { folder: 'INBOX', ...params });
  if (!r.ok && /HTTP 4\d\d/.test(r.error || '') && /folder/i.test(r.error || '')) {
    const fo = await inboxAndArchiveFolders(coach);
    const id = fo.ok && fo.inbox && (fo.inbox.provider_id || fo.inbox.id);
    if (id) r = await unipileGet(coach, '/emails', { folder: id, ...params });
  }
  if (!r.ok) return r;
  return { ok: true, messages: (r.json.items || []).map(fromUnipileInboxMessage), more: !!r.json.cursor, cursor: r.json.cursor || null };
}

/** Every message in one thread, oldest first. */
async function threadMessages(coach, threadId) {
  if (activeMailProvider(coach) !== 'unipile') return { ok: false, error: 'not supported on this mail provider' };
  const r = await unipileGet(coach, '/emails', { thread_id: threadId, limit: 50 });
  if (!r.ok) return r;
  const messages = (r.json.items || []).map(fromUnipileInboxMessage).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return { ok: true, messages };
}

/**
 * Take a thread out of the inbox (inInbox=false) or put it back (true). Google mailboxes by label;
 * Outlook by folder, and only for clients named in INBOX_FOLDER_ARCHIVE_CLIENTS.
 */
async function setThreadInInbox(coach, threadId, inInbox) {
  const kind = await mailboxKind(coach);
  if (!kind.ok) return kind;
  if (!kind.archiveSupported) return { ok: false, error: `archiving is not switched on for ${kind.type || 'this'} mailboxes yet` };
  if (kind.style === 'folder') return moveThreadByFolder(coach, threadId, inInbox);
  const t = await threadMessages(coach, threadId);
  if (!t.ok) return t;
  if (!t.messages.length) return { ok: false, error: 'no such thread' };
  // Archive: every message carrying INBOX loses it. Restore: the newest message gets it back
  // (Gmail shows the whole thread in the inbox when any message has the label).
  const targets = inInbox ? [t.messages[t.messages.length - 1]] : t.messages.filter((m) => m.folders.includes('INBOX'));
  const { apiKey, base, accountId } = unipileMailEnv(coach);
  for (const m of targets) {
    const folders = inInbox ? [...new Set([...m.folders, 'INBOX'])] : m.folders.filter((f) => f !== 'INBOX');
    let res;
    try {
      res = await fetch(`${base}/emails/${encodeURIComponent(m.id)}?account_id=${encodeURIComponent(accountId)}`, {
        method: 'PUT', headers: { ...unipileMailHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify({ folders }),
      });
    } catch (e) { return { ok: false, error: `unipile request failed: ${e.message}` }; }
    if (!res.ok) return { ok: false, error: `unipile HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  }
  return { ok: true, subject: t.messages[0].subject, moved: targets.length };
}

module.exports = { createDraft, sendMessage, getDraft, findMessages, listRecent, getMessage, toParticipants, activeMailProvider, hasMailbox, mailParties, listInbox, threadMessages, setThreadInInbox, mailboxKind, archiveReadiness };
