/**
 * "Go through my inbox" - the caller's own inbox, sorted in chat and cleared on their yes.
 *
 * The problem it solves (Guy, 2 Nov 2026): he no longer writes emails - he starts them in Claude -
 * and wanted the other direction too. Twenty or thirty emails sit in the inbox; Claude should say
 * "there's one from your accountant asking for this", explain his own system's reports in plain
 * English, and offer to archive the rest. Same day, a memory tidy-up email told him Steve's call
 * was not on the calendar - true at 8:37am, done 24 minutes later - so a to-do read back from an
 * email is never passed on without checking it live first. That is written into the description.
 *
 * The tool fetches and acts; the chat's Claude does the judging (three piles: needs you / noted /
 * clear). Nothing is archived unless the person has said yes in the chat, and every archive can be
 * undone with restore. Archive = out of the inbox; nothing is ever deleted.
 *
 * ONE TOOL, TWO CONNECTIONS (Guy, 2 Nov: "make this work both for Gmail and for Wingguy, so there's
 * no friction"). Whoever asks, it is their own inbox:
 *   - Guy (the coach tenant): the server's direct Gmail login (GMAIL_REFRESH_TOKEN, gmail.modify).
 *     Not Unipile, because Unipile's copy of his folders lagged Gmail on 2 Nov - three sent mails
 *     sat in his Gmail inbox that Unipile still had as SENT only, so they could never be cleared.
 *   - Anyone else: their own mailbox through Wingguy's mail link (services/mailProvider.js,
 *     Unipile). Archive is proven on Google mailboxes. Outlook has its own folder move (10 Nov
 *     2026), switched on per client by INBOX_FOLDER_ARCHIVE_CLIENTS until a real mailbox proves it;
 *     every other mailbox lists and reads, and archive is refused.
 *
 * One definition, BOTH transports (same pattern as machineClipboardMcp):
 *   - the SDK server (services/mcpRecallServer.js -> /mcp2/:token, claude.ai)
 *   - the legacy hand-rolled endpoint (routes/recallWebhookRoutes.js -> /mcp/:token, Claude Code)
 */

const { z } = require('zod');
// NOTE: googleapis / clientService / mailProvider are required LAZILY - clientService's Airtable
// config crashes at module load when env vars are absent (local test runs).

const TENANT = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();
const MAX_LIST = 50;
const EXCERPT_CHARS = 600;
const READ_CHARS = 6000;

// Senders that are Guy's own system (Wingguy, knowaguy): their reports are snapshots.
const OWN_SYSTEM = [/@knowaguy\.com\.au$/i, /@mg\.knowaguy\.com\.au$/i, /@australiansidehustles\.com\.au$/i];
const GUY_GMAIL = 'guyralphwilson@gmail.com';

// ---------------------------------------------------------------------------
// Message text helpers (pure - tested in tests/wingguy-inbox.test.js)
// ---------------------------------------------------------------------------

function header(msg, name) {
  const h = ((msg.payload && msg.payload.headers) || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

function decode(data) {
  return Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function htmlToText(html) {
  return String(html)
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');
}

/** The readable body of one Gmail message: text/plain if there is one, else the HTML made plain. */
function bodyText(payload) {
  let plain = '';
  let html = '';
  const walk = (p) => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body && p.body.data && !plain) plain = decode(p.body.data);
    else if (p.mimeType === 'text/html' && p.body && p.body.data && !html) html = decode(p.body.data);
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return plain || (html ? htmlToText(html) : '');
}

/** Drop the quoted thread below a reply and the usual footer noise, then squash the whitespace. */
function cleanBody(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (/^On .{5,200} wrote:\s*$/.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From: .+/.test(line.trim()) && out.length > 3) break;
    if (/^>/.test(line.trim())) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\[cid:[^\]]*\]/g, '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function senderAddress(from) {
  const m = String(from || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(from || '')).trim().toLowerCase();
}

function attachmentNames(payload) {
  const names = [];
  const walk = (p) => {
    if (!p) return;
    if (p.filename && !/^image\d*\.(png|gif|jpe?g)$/i.test(p.filename)) names.push(p.filename);
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return names;
}

/**
 * What Claude should know about who sent it, before reading a word.
 * who = { coach: bool, own: Set of the caller's own addresses, clients: Map email -> name }
 */
function senderTags(from, to, who) {
  const addr = senderAddress(from);
  const own = (who && who.own) || new Set();
  const tags = [];
  const toSelf = [...own].some((a) => String(to || '').toLowerCase().includes(a));
  if (OWN_SYSTEM.some((re) => re.test(addr))) {
    tags.push(who && who.coach ? 'a report from your own system - a snapshot, check its to-dos live' : 'from Guy / Wingguy');
  } else if (own.has(addr) && toSelf) {
    tags.push('sent by you to yourself - a note or a system report; check its to-dos live');
  } else if (own.has(addr)) {
    tags.push(`your own email to ${to || 'someone'} - the latest word is yours, nobody has replied since`);
  }
  const client = who && who.clients && who.clients.get(addr);
  if (client) tags.push(`from your client ${client}`);
  return tags;
}

/**
 * One click to the real email in Gmail's web app. Pass the NEWEST message's id - a thread id is the
 * id of the thread's first message, so it opens an old email. Gmail ids are 16 hex digits, and the web
 * app opens them as they are: #all/<hex id>. NOT thread-f:<the id in decimal> - that is the form
 * Gmail's own connector hands back, and clicked in a browser it opens an empty Gmail (Guy, 4 Nov 2026).
 * An Outlook id is not hex, so it gets no link. `account` picks the right Google login when the
 * browser holds several; without it Gmail opens the first one.
 */
function gmailThreadLink(threadId, account) {
  const id = String(threadId || '');
  if (!/^[0-9a-f]{16}$/i.test(id)) return null;
  const who = account ? `?authuser=${encodeURIComponent(account)}` : '';
  return `https://mail.google.com/mail/${who}#all/${id.toLowerCase()}`;
}

function brisbaneTime(ms) {
  return new Date(Number(ms)).toLocaleString('en-AU', {
    timeZone: 'Australia/Brisbane', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });
}

function excerpt(text, max) {
  const t = String(text || '');
  return t.length > max ? `${t.slice(0, max)}... (more - read it with action=read)` : t;
}

// ---------------------------------------------------------------------------
// "You have written since" - the server's own look at sent mail.
//
// Guy, 13 Nov 2026: a Fathom recap of his morning call with Simon Steele was job 6 of 9. Claude said
// "Nothing has gone to him since" and offered to draft a follow-up - he had emailed Simon at 2:44pm.
// The description already told Claude to check the mailbox first (the Kay Ridge rule, 2 Nov); it was
// the second time that rule was not enough. So the check no longer depends on Claude remembering:
// the list itself reads recent sent mail and stamps the fact on the email it belongs to.
// ---------------------------------------------------------------------------

const SENT_LOOKBACK_MS = 14 * 24 * 3600 * 1000;
const SENT_MAX = 80;
const NAMED_SENT_MAX = 150;
const SENT_TEXT_CACHE = new Map();

/** "Simon Steele <s@x.com>, "Ng, Amy" <a@y.com>, bare@z.com" -> [{ name, email }] */
function parseAddressList(raw) {
  const out = [];
  const re = /(?:"([^"]*)"|([^",<]*))\s*<([^>]+)>|([^\s,<>"]+@[^\s,<>"]+)/g;
  let m;
  while ((m = re.exec(String(raw || '')))) {
    const email = String(m[3] || m[4] || '').trim().toLowerCase();
    if (!email.includes('@')) continue;
    let name = String(m[1] || m[2] || '').trim();
    const flipped = name.match(/^([^,]+),\s*(.+)$/);   // "Steele, Simon" -> "Simon Steele"
    if (flipped) name = `${flipped[2]} ${flipped[1]}`.trim();
    out.push({ name: name && !name.includes('@') ? name : '', email });
  }
  return out;
}

/** A full name (two words or more) found whole in the text, any spacing or case. */
function nameInText(name, text) {
  const words = String(name || '').split(/\s+/).filter((w) => w.length > 1);
  if (words.length < 2) return false;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(^|[^\\p{L}])${esc.join('\\s+')}($|[^\\p{L}])`, 'iu').test(String(text || ''));
}

/**
 * The people this email is from or about that the caller has ALREADY emailed since it arrived.
 * email = { date(ms), from: [addresses], text: subject + body }; sent = [{ date, subject, people }].
 * A person matches when the email is from their address, or their address or full name is in it.
 * Returns one entry per person, their newest email first: [{ name, email, date, subject }].
 */
function writtenSince(email, sent, own) {
  const from = new Set((email.from || []).map((a) => String(a).toLowerCase()));
  const text = String(email.text || '');
  const lower = text.toLowerCase();
  const hits = new Map();
  for (const s of sent || []) {
    if (!(s.date > email.date)) continue;
    for (const p of s.people || []) {
      if ((own && own.has(p.email)) || OWN_SYSTEM.some((re) => re.test(p.email))) continue;
      if (!(from.has(p.email) || lower.includes(p.email) || nameInText(p.name, text))) continue;
      const had = hits.get(p.email);
      if (!had || s.date > had.date) hits.set(p.email, { name: p.name, email: p.email, date: s.date, subject: s.subject });
    }
  }
  return [...hits.values()].sort((a, b) => b.date - a.date).slice(0, 3);
}

function writtenSinceLine(hits) {
  if (!hits.length) return null;
  const each = hits.map((h) => `${h.name ? `${h.name} <${h.email}>` : h.email} on ${brisbaneTime(h.date)} - "${h.subject || '(no subject)'}"`);
  return `YOU HAVE WRITTEN SINCE THIS EMAIL ARRIVED: to ${each.join('; and to ')}. This is from the real sent mail. NEVER say nothing has gone to them. Before offering any email to them, read what was sent (wingguy_lead_correspondence, then wingguy_read_message) - if it already does the job, the job is DONE.`;
}

/**
 * Recent sent mail from this connection, or why it could not be read. Never throws.
 * -> { ok, sent, from(ms) } | { ok:false, why }
 */
async function recentSent(inbox, oldestMs) {
  if (typeof inbox.backend.sentSince !== 'function') return { ok: false, why: 'this mailbox connection cannot list sent mail here' };
  const since = Math.max(Number(oldestMs) || 0, Date.now() - SENT_LOOKBACK_MS);
  try {
    const r = await inbox.backend.sentSince(since);
    const sent = r.sent || [];
    return { ok: true, sent, from: r.truncated && sent.length ? Math.min(...sent.map((x) => x.date)) : since };
  } catch (e) {
    return { ok: false, why: e.message };
  }
}

function sentCheckLines(check) {
  if (check.ok) {
    return [
      `SENT MAIL CHECKED back to ${brisbaneTime(check.from)}: where an email below is from, or names, someone they have emailed since it arrived, it carries a "YOU HAVE WRITTEN SINCE THIS EMAIL ARRIVED" line - a fact, act on it. No such line is NOT proof that nothing was sent (a name can be spelt another way, and they may write to the person after this list was made): action=next reads the emails either way with the person when you reach their job - for a person with no email of their own in this list, call wingguy_lead_correspondence yourself.`,
      '',
    ];
  }
  return [
    `SENT MAIL NOT CHECKED (${check.why}): nothing below tells you whether they have already written to someone. Call wingguy_lead_correspondence for every person before a job about them - never say "nothing has gone to them" without it.`,
    '',
  ];
}

// ---------------------------------------------------------------------------
// The two connections. Each gives: list(max) -> { threads:[{id, subject, last, count, unread}], more },
// read(threadId) -> { subject, messages }, move(threadId, archive) -> { subject }.
// A message is { date(ms), from, to, cc, text, attachments }.
// ---------------------------------------------------------------------------

function gmailBackend() {
  const { google } = require('googleapis');
  const { getGmailOAuthClient } = require('./gmailApiService');
  const gmail = google.gmail({ version: 'v1', auth: getGmailOAuthClient() });
  const toMsg = (m) => ({
    id: m.id, date: Number(m.internalDate), from: header(m, 'From'), to: header(m, 'To'), cc: header(m, 'Cc'),
    text: cleanBody(bodyText(m.payload)) || m.snippet || '', attachments: attachmentNames(m.payload),
    // Sent by a machine to a list - its own headers say so. Nobody is waiting on a reply to these.
    auto: !!header(m, 'List-Unsubscribe') || /bulk|list|junk/i.test(header(m, 'Precedence')) || /^auto-/i.test(header(m, 'Auto-Submitted')),
  });
  return {
    // sinceMs = only threads with a message that arrived after then ("since I last looked").
    async list(max, page, { sinceMs } = {}) {
      const q = sinceMs ? `in:inbox after:${Math.floor(sinceMs / 1000)}` : 'in:inbox';
      const { data } = await gmail.users.threads.list({ userId: 'me', q, maxResults: max, ...(page ? { pageToken: page } : {}) });
      // The INBOX label's own thread count is exact (threads.list's resultSizeEstimate is not).
      const total = sinceMs ? null : await gmail.users.labels.get({ userId: 'me', id: 'INBOX' }).then((r) => r.data.threadsTotal).catch(() => null);
      const out = [];
      const ids = (data.threads || []).map((t) => t.id);
      // A few at a time - Gmail rate-limits a burst of thread reads.
      for (let i = 0; i < ids.length; i += 8) {
        const batch = await Promise.all(ids.slice(i, i + 8).map((id) =>
          gmail.users.threads.get({ userId: 'me', id, format: 'full' }).then((r) => r.data).catch(() => null)));
        for (const t of batch) {
          if (!t || !(t.messages || []).length) continue;
          const msgs = t.messages;
          out.push({
            id: t.id, subject: header(msgs[0], 'Subject'), last: toMsg(msgs[msgs.length - 1]), count: msgs.length,
            unread: msgs.some((m) => (m.labelIds || []).includes('UNREAD')),
          });
        }
      }
      return { threads: out, more: !!data.nextPageToken, next: data.nextPageToken || null, total: Number.isFinite(total) ? total : null };
    },
    // Mail the person sent after `sinceMs`, newest first: who it went to (To + Cc) and its subject.
    async sentSince(sinceMs) {
      const { data } = await gmail.users.messages.list({ userId: 'me', q: `in:sent after:${Math.floor(sinceMs / 1000)}`, maxResults: SENT_MAX });
      const ids = (data.messages || []).map((m) => m.id);
      const sent = [];
      for (let i = 0; i < ids.length; i += 10) {
        const batch = await Promise.all(ids.slice(i, i + 10).map((id) =>
          gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['To', 'Cc', 'Subject'] }).then((r) => r.data)));
        for (const m of batch) {
          sent.push({ date: Number(m.internalDate), subject: header(m, 'Subject'), people: [...parseAddressList(header(m, 'To')), ...parseAddressList(header(m, 'Cc'))] });
        }
      }
      return { sent, truncated: !!data.nextPageToken };
    },
    // The same mail WITH its words, for the "named a time, not booked" check. A sent email never
    // changes, so each is read once per server run.
    async sentTextSince(sinceMs, max = NAMED_SENT_MAX) {
      const { data } = await gmail.users.messages.list({ userId: 'me', q: `in:sent after:${Math.floor(sinceMs / 1000)}`, maxResults: max });
      const ids = (data.messages || []).map((m) => m.id);
      const out = [];
      for (let i = 0; i < ids.length; i += 10) {
        const batch = await Promise.all(ids.slice(i, i + 10).map(async (id) => {
          if (SENT_TEXT_CACHE.has(id)) return SENT_TEXT_CACHE.get(id);
          const m = await gmail.users.messages.get({ userId: 'me', id, format: 'full' }).then((r) => r.data).catch(() => null);
          if (!m) return null;
          const row = { id, date: Number(m.internalDate), subject: header(m, 'Subject'), to: parseAddressList(header(m, 'To')), text: cleanBody(bodyText(m.payload)) };
          if (SENT_TEXT_CACHE.size > 600) SENT_TEXT_CACHE.clear();
          SENT_TEXT_CACHE.set(id, row);
          return row;
        }));
        out.push(...batch.filter(Boolean));
      }
      return out;
    },
    async read(id) {
      const { data } = await gmail.users.threads.get({ userId: 'me', id, format: 'full' });
      const msgs = data.messages || [];
      return { subject: msgs.length ? header(msgs[0], 'Subject') : '', messages: msgs.map(toMsg), inInbox: msgs.some((m) => (m.labelIds || []).includes('INBOX')) };
    },
    async move(id, archive) {
      const { data } = await gmail.users.threads.modify({
        userId: 'me', id, requestBody: archive ? { removeLabelIds: ['INBOX'] } : { addLabelIds: ['INBOX'] },
      });
      let subject = header((data.messages || [])[0] || {}, 'Subject');
      if (!subject) {
        const meta = await gmail.users.threads.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Subject'] }).catch(() => null);
        subject = meta ? header((meta.data.messages || [])[0] || {}, 'Subject') : '';
      }
      return { subject };
    },
  };
}

function wingguyMailBackend(record, mail) {
  const toMsg = (m) => ({
    id: m.id, date: Date.parse(m.date) || 0, from: m.from, to: m.to, cc: m.cc,
    text: cleanBody(m.text || htmlToText(m.html)), attachments: m.attachments || [],
  });
  return {
    async list(max, page, { sinceMs } = {}) {
      const r = await mail.listInbox(record, { limit: max, cursor: page, after: sinceMs || undefined });
      if (!r.ok) throw new Error(r.error);
      // The inbox is a list of messages; show each thread once, by its newest message.
      const byThread = new Map();
      for (const m of r.messages) {
        const key = m.threadId || m.id;
        const t = byThread.get(key);
        if (!t) byThread.set(key, { id: key, subject: m.subject, last: m, count: 1, unread: m.unread });
        else {
          t.count += 1;
          t.unread = t.unread || m.unread;
          if (String(m.date) > String(t.last.date)) t.last = m;
        }
      }
      const threads = [...byThread.values()]
        .sort((a, b) => String(b.last.date).localeCompare(String(a.last.date)))
        .map((t) => ({ ...t, last: toMsg(t.last) }));
      // No exact count on this connection - only "there are more".
      return { threads, more: !!r.more, next: r.cursor || null, total: null };
    },
    async read(id) {
      const r = await mail.threadMessages(record, id);
      if (!r.ok) throw new Error(r.error);
      return { subject: (r.messages[0] || {}).subject || '', messages: r.messages.map(toMsg) };
    },
    async move(id, archive) {
      const r = await mail.setThreadInInbox(record, id, !archive);
      if (!r.ok) throw new Error(r.error);
      return { subject: r.subject, unconfirmed: !!r.unconfirmed, folder: r.folder || null };
    },
    // Why emails cannot be cleared on this mailbox right now, in words to pass on - or null when
    // they can. A check that itself fails says nothing: the move still has its own guards.
    async clearBlock() {
      if (typeof mail.archiveReadiness !== 'function') return null;
      const r = await mail.archiveReadiness(record).catch(() => null);
      return r && r.ok && r.ready === false ? r.message : null;
    },
  };
}

/**
 * Whose inbox, and through which connection. Guy -> direct Gmail; anyone else -> their own
 * mailbox through Wingguy's mail link, or a plain "not connected".
 */
async function resolveInbox(tenant, deps = {}) {
  const clientService = deps.clientService || require('./clientService');
  const mail = deps.mailProvider || require('./mailProvider');
  let record = null;
  try { record = await clientService.getClientById(tenant); } catch (_e) { /* handled below */ }
  const coach = tenant === TENANT;
  const own = new Set(String((record && record.clientEmailAddress) || '').toLowerCase().split(/[,;\s]+/).filter((e) => e.includes('@')));

  const clients = new Map();
  if (coach) {
    own.add(GUY_GMAIL);
    try {
      for (const c of (await clientService.getAllClients()) || []) {
        if (c.coach !== tenant || c.clientId === tenant) continue;
        for (const e of String(c.clientEmailAddress || '').split(/[,;\s]+/)) if (e.includes('@')) clients.set(e.toLowerCase(), c.clientName);
      }
    } catch (_e) { /* tags are a nicety - the list still works without them */ }
  }
  const who = { coach, own, clients };

  if (deps.backendOverride) return { backend: deps.backendOverride, who };   // tests only
  if (coach && process.env.GMAIL_REFRESH_TOKEN) return { backend: (deps.gmailBackend || gmailBackend)(), who };
  if (record && mail.hasMailbox(record) && mail.activeMailProvider(record) === 'unipile') {
    return { backend: wingguyMailBackend(record, mail), who };
  }
  return { error: "Your mailbox isn't connected to Wingguy yet, so I can't see your inbox. Guy can connect it for you." };
}

// ---------------------------------------------------------------------------
// Executors
// ---------------------------------------------------------------------------

async function instructionLines(tenant, deps) {
  let list = [];
  try { list = await (deps.inboxStore || require('./wingguyInboxStore')).listInstructions(tenant); } catch (_e) { /* the inbox works without them */ }
  if (!list.length) return [];
  return [
    'THEIR STANDING INBOX INSTRUCTIONS - follow these when sorting:',
    ...list.map((x) => `- [${x.id}] ${x.body}`),
    '',
  ];
}

// page_token = "<how many came before>~<the connection's own page token>", so the numbering of
// the next batch carries on from the last one ([51], [52]...) instead of starting at [1] again.
function readPageToken(raw) {
  const s = String(raw || '');
  const i = s.indexOf('~');
  if (i < 0) return { offset: 0, page: s || null };
  return { offset: Number(s.slice(0, i)) || 0, page: s.slice(i + 1) || null };
}

/**
 * What the batch covers. Guy, 2 Nov 2026: with 50 at a time, someone with 180 emails could think
 * all 180 had been gone through. When there is more than this batch, the first thing Claude says
 * has to be how much there is and how much this covers.
 */
function coverageLines({ shown, offset, more, total, next }) {
  const first = offset + 1;
  const last = offset + shown;
  if (!more && !offset) return [`All ${shown} email thread(s) in the inbox, newest first. Times are Brisbane.`];
  const of = total ? `${total}` : `more than ${last}`;
  const lines = [
    `NOT THE WHOLE INBOX: this is emails ${first}-${last} of ${of}, newest first. Times are Brisbane.`,
    `Say so in your FIRST line, before anything else - e.g. "You have ${total || `more than ${last}`} emails in your inbox - this covers ${offset ? `numbers ${first} to ${last}` : `the newest ${shown}`}." Never let them think the rest were looked at.`,
  ];
  if (more && next) lines.push(`When they want the next batch ("next 50", "keep going"): action=list with page_token=${last}~${next}`);
  else if (!more) lines.push('This is the last batch - there are no older emails in the inbox.');
  return lines;
}

/**
 * Guy only: his own emails that will not go until he says so - one-offs on the Scheduled page, the
 * weekly client emails. Unapproved weekly client emails lapse and never go, so a run of his inbox is
 * where he is reminded. The weekly email to his list is NOT here - since 9 Nov 2026 it goes unless he
 * holds it, so it needs no OK. Each source is read on its own; one failing never
 * hides the others or the inbox.
 */
async function waitingForOk(tenant) {
  const out = [];
  const add = async (what, fn) => {
    try { out.push(...(await fn())); } catch (e) { console.warn(`[wingguyInbox] waiting-for-ok ${what}: ${e.message}`); }
  };
  await add('scheduled', async () => {
    const q = require('./scheduledEmails');
    const rows = await q.listRows(tenant, { statuses: ['awaiting', 'held', 'failed'] });
    return rows.map((r) => {
      const who = [...r.to, ...r.cc].map((p) => p.name || p.email).join(' + ');
      const state = r.status === 'awaiting' ? 'needs your OK' : r.status === 'held' ? `HELD: ${r.holdReason}` : `FAILED: ${r.result}`;
      return `One-off #${r.id} "${r.subject}" to ${who} - ${q.whenLabel(r.sendAt)} - ${state} (wingguy_scheduled_emails id=${r.id}: show, approve, edit, cancel)`;
    });
  });
  await add('weekly', async () => {
    const actions = require('./clientTouchActions');
    const week = actions.weekOrDefault();
    const rows = (await require('./clientTouchPlanStore').plansFor(week)).filter((r) => r.pick && (r.status === 'proposed' || r.status === 'held'));
    return rows.map((r) => `Weekly client email to ${String(r.clientId).replace(/-/g, ' ')} for ${actions.dayLabel(week)} - ${r.status === 'held' ? 'HELD' : 'not approved yet; it never goes unless approved'} (wingguy_weekly_emails client=${r.clientId}: show, approve, edit, skip)`);
  });
  return out;
}

async function approvalLines(tenant, deps = {}) {
  if (tenant !== TENANT) return [];
  let items = [];
  try { items = await (deps.approvals || waitingForOk)(tenant); } catch (_) { items = []; }
  if (!items.length) return [];
  return [`YOUR OWN EMAILS WAITING FOR YOUR OK (${items.length}) - not inbox emails; ask about these at the end, see YOUR OWN EMAILS WAITING:`, ...items.map((i) => `  - ${i}`), ''];
}

/**
 * Guy only: every email he has scheduled to ONE person (wingguy_schedule_email) that has not gone
 * yet - soonest first. These need no OK; they send by themselves. Guy, 9 Dec 2026: he schedules
 * individual emails weeks ahead (a refresher before each January meeting) and wants the last look
 * to come to him in the inbox run, not on a page he has to remember to open - and ALL of them, not
 * only the next two days. Group emails and the prospect weekly live in their own tables and are
 * never here.
 */
async function scheduledAhead(tenant) {
  const q = require('./scheduledEmails');
  return (await q.listRows(tenant, { statuses: ['scheduled'] })).map((r) => ({
    id: r.id, sendAt: r.sendAt, subject: r.subject,
    who: [...(r.to || []), ...(r.cc || [])].map((p) => p.name || p.email).join(' + '),
  }));
}

/**
 * The last day that counts as "today and tomorrow" in Guy's zone. From Friday it runs to Monday -
 * he does not clear his inbox at the weekend, and Monday's 7:30am email would otherwise first show
 * after it had gone.
 */
function soonCutoff(nowMs, q) {
  const today = q.localParts(nowMs, q.COACH_TZ);
  const ahead = today.weekday === 4 ? 3 : today.weekday === 5 ? 2 : 1; // 0 = Monday
  return { today: today.dateStr, last: q.addDays(today.dateStr, ahead) };
}

async function goingOutLines(tenant, deps = {}) {
  if (tenant !== TENANT) return [];
  const q = require('./scheduledEmails');
  const now = deps.nowMs || Date.now();
  let rows = [];
  try { rows = await (deps.scheduledAhead || scheduledAhead)(tenant); } catch (_) { rows = []; }
  rows = rows.filter((r) => r.sendAt > now).sort((a, b) => a.sendAt - b.sendAt);
  if (!rows.length) return [];
  const { today, last } = soonCutoff(now, q);
  const day = (r) => q.localParts(r.sendAt, q.COACH_TZ).dateStr;
  const soon = rows.filter((r) => day(r) <= last);
  const later = rows.filter((r) => day(r) > last);
  const label = (r) => {
    const d = day(r);
    const w = q.whenLabel(r.sendAt);
    return d === today ? `TODAY ${w.split(', ').pop()}` : d === q.addDays(today, 1) ? `TOMORROW ${w.split(', ').pop()}` : w;
  };
  // One click to read it: the portal's Scheduled page opens with that email showing as it will
  // arrive (Guy, 9 Dec 2026: "a link so that I can click and see at a glance what the email says").
  // No token in the link - his browser already holds his portal login.
  const read = (r) => `${require('../utils/portalUrl').PORTAL_BASE_URL}/scheduled?open=${r.id}`;
  const lines = [`YOUR OWN EMAILS SCHEDULED TO SEND (${rows.length}) - not inbox emails; each goes by itself at the time shown (your time), no OK needed. Open the run with these, see YOUR OWN EMAILS SCHEDULED:`];
  lines.push(soon.length ? `  GOING OUT TODAY AND TOMORROW (${soon.length}):` : '  GOING OUT TODAY AND TOMORROW: none');
  for (const r of soon) lines.push(`    - ${label(r)} - to ${r.who} - "${r.subject}" (wingguy_scheduled_emails id=${r.id}: show, edit, move, cancel) - read it: ${read(r)}`);
  if (later.length) {
    lines.push(`  LATER (${later.length}):`);
    for (const r of later) lines.push(`    - ${q.whenLabel(r.sendAt)} - to ${r.who} - "${r.subject}" (id=${r.id}) - read it: ${read(r)}`);
  }
  lines.push('');
  return lines;
}

/**
 * Guy only: meetings in the next 7 days where a guest has not accepted the invite (or has declined).
 * Guy, 9 Dec 2026: Anthony Walker "accepted" two invites running and neither acceptance reached
 * the calendar, nor the entry his; nobody knew for four weeks. Other people's mail systems cannot
 * be fixed from here - but an invite still unanswered a week out can be put in front of him while
 * there is time to re-send it or drop them a line.
 */
const NOT_ACCEPTED_DAYS = 7;

async function upcomingMeetings(tenant, fromMs, toMs) {
  // The same reader wingguy_list_events uses - it knows which calendars the coach keeps.
  const q = require('./scheduledEmails');
  const day = (ms) => q.localParts(ms, q.COACH_TZ).dateStr;
  const r = await require('./wingguyCalendar').listEventsForCoach(tenant, { date: day(fromMs), endDate: day(toMs) });
  if (!r.ok) throw new Error(r.error || 'calendar not readable');
  return r.events || [];
}

function eventStartMs(ev) {
  const s = ev && ev.start;
  const v = s && typeof s === 'object' ? (s.dateTime || s.date) : s;
  const ms = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(ms) ? null : ms;
}

async function notAcceptedLines(tenant, deps = {}) {
  if (tenant !== TENANT) return [];
  const q = require('./scheduledEmails');
  const now = deps.nowMs || Date.now();
  // The live server passes no stand-ins. A run that brings any (the tests) never reads the real
  // calendar unless it brings its own meetings too.
  if (!deps.upcomingMeetings && Object.keys(deps).length) return [];
  let events = [];
  try { events = await (deps.upcomingMeetings || upcomingMeetings)(tenant, now, now + NOT_ACCEPTED_DAYS * 86400000); } catch (e) { console.warn(`[wingguyInbox] not-accepted check: ${e.message}`); events = []; }
  const rows = [];
  for (const ev of events || []) {
    const at = eventStartMs(ev);
    if (at === null || at <= now || at > now + NOT_ACCEPTED_DAYS * 86400000 || ev.allDay || String(ev.status || '').toLowerCase() === 'cancelled') continue;
    const guests = (ev.attendees || []).filter((a) => a && a.email && !a.self && !a.resource);
    const waiting = guests.filter((a) => ['needsaction', 'declined'].includes(String(a.responseStatus || '').toLowerCase()));
    if (!waiting.length) continue;
    const who = waiting.map((a) => `${a.displayName || a.email}${String(a.responseStatus).toLowerCase() === 'declined' ? ' (DECLINED)' : ''}`).join(' + ');
    rows.push({ at, text: `${q.whenLabel(at)} - "${ev.summary || 'Untitled meeting'}" - ${who}` });
  }
  if (!rows.length) return [];
  rows.sort((a, b) => a.at - b.at);
  return [
    `MEETINGS IN THE NEXT ${NOT_ACCEPTED_DAYS} DAYS WHERE THE GUEST HAS NOT ACCEPTED (${rows.length}) - read live from the calendar, your time. See NOT ACCEPTED YET:`,
    ...rows.map((r) => `  - ${r.text}`),
    '',
  ];
}

/**
 * Guy only: a day and time he named in one of his own emails that the calendar does not back up
 * (Guy, 9 Dec 2026). On 8 Dec his follow-up to Jessica Carroll said "Looking forward to Monday at
 * 2pm" - agreed out loud on the call, never booked. The reading rules are in wingguyNamedTimes; this
 * brings the last fortnight of sent mail and the live calendar to them.
 */
const NAMED_LOOKBACK_DAYS = 14;
const NAMED_AHEAD_DAYS = 60;

async function namedNotBookedLines(tenant, inbox, deps = {}) {
  if (tenant !== TENANT) return [];
  const live = !Object.keys(deps).length;
  if (!live && !(deps.sentWithText && deps.upcomingMeetings)) return [];   // tests bring both or get nothing
  const q = require('./scheduledEmails');
  const nt = require('./wingguyNamedTimes');
  const now = deps.nowMs || Date.now();
  const dayOf = (ms) => q.localParts(ms, q.COACH_TZ).dateStr;
  try {
    let sent;
    if (deps.sentWithText) sent = await deps.sentWithText();
    else if (inbox && inbox.backend && typeof inbox.backend.sentTextSince === 'function') sent = await inbox.backend.sentTextSince(now - NAMED_LOOKBACK_DAYS * 86400000);
    else return [];
    const own = new Set([...((inbox && inbox.who && inbox.who.own) || []), GUY_GMAIL]);
    const promises = nt.promisedDays(
      (sent || []).filter((s) => !(s.to || []).some((p) => OWN_SYSTEM.some((re) => re.test(p.email)))).map((s) => ({ ...s, day: dayOf(s.date) })),
      { own, todayIso: dayOf(now) },
    ).filter((p) => p.iso <= dayOf(now + NAMED_AHEAD_DAYS * 86400000));
    if (!promises.length) return [];
    const lastDay = promises[promises.length - 1].iso;
    const until = Math.max(now + 30 * 86400000, Date.parse(`${lastDay}T00:00:00Z`) + 31 * 86400000);
    const events = (await (deps.upcomingMeetings || upcomingMeetings)(tenant, now - 86400000, until))
      .map((ev) => ({ ev, ms: eventStartMs(ev) })).filter((e) => e.ms !== null).map((e) => ({ ...e, day: dayOf(e.ms) }));
    const missing = nt.notInCalendar(promises, events);
    if (!missing.length) return [];
    const dayLabel = (iso) => q.whenLabel(Date.parse(`${iso}T02:00:00Z`)).replace(/,\s*\d{1,2}:\d{2}\s*[ap]m$/i, '');
    return [
      `TIMES YOU NAMED IN AN EMAIL THAT ARE NOT IN YOUR CALENDAR (${missing.length}) - your sent mail of the last ${NAMED_LOOKBACK_DAYS} days checked against the live calendar. See NAMED BUT NOT BOOKED:`,
      ...missing.map((p) => `  - ${p.name ? `${p.name} <${p.email}>` : p.email} - on ${brisbaneTime(p.sentMs)} you wrote "${p.quote}" ("${p.subject || '(no subject)'}") - that is ${dayLabel(p.iso)}, ${p.time} - nothing with them is in your calendar that day${p.nextMs ? ` (the next thing with them is ${q.whenLabel(p.nextMs)})` : ''}`),
      '',
    ];
  } catch (e) {
    console.warn(`[wingguyInbox] named-not-booked check: ${e.message}`);
    return [];
  }
}

/** Why this mailbox cannot clear emails right now (words to pass on), or null. Never throws. */
async function clearBlock(inbox) {
  if (typeof inbox.backend.clearBlock !== 'function') return null;
  try { return (await inbox.backend.clearBlock()) || null; } catch (_e) { return null; }
}

/**
 * Said at the TOP of the first list, so the person hears it before the sort - not after they have
 * said yes to a clear that then fails (Guy, 13 Nov 2026).
 */
function clearBlockLines(block) {
  if (!block) return [];
  return [
    `CLEARING WILL NOT WORK ON THIS MAILBOX RIGHT NOW: ${block}`,
    'Tell them this in your FIRST message, in plain words, with the fix if one is given above. Still sort the inbox and do the jobs with them, but do NOT offer to clear or archive anything - say they can clear those emails themselves in their mailbox.',
    '',
  ];
}

// ---------------------------------------------------------------------------
// "Since I last looked" (Guy, 13 Nov 2026). He empties his inbox, so listing what is IN it shows
// him only new mail. Someone who lives with thousands in theirs was shown the same newest 50 every
// run and never reached an end. For them the list is what has ARRIVED since their last finished
// run, plus anything they said "later" to - and the old pile underneath is left alone.
//
// Which one a person gets is not a setting: an inbox that fits in one list (50) is gone through
// whole; a fuller one is gone through by what is new. scope=new / scope=all asks for one outright.
//
// THE RULE: when in doubt, show it again (the store explains how the flag moves).
// ---------------------------------------------------------------------------

const FIRST_RUN_MS = 2 * 24 * 3600 * 1000;   // no flag yet: the last two days

async function lookedState(tenant, deps) {
  try { return await (deps.inboxStore || require('./wingguyInboxStore')).getLooked(tenant); } catch (_e) { return null; }
}

/** The emails they said "later" to last time, read fresh. One that has left the inbox is dropped. */
async function laterThreads(inbox, ids, skip) {
  const out = [];
  for (const id of ids || []) {
    if (skip.has(id)) continue;
    try {
      const { subject, messages, inInbox } = await inbox.backend.read(id);
      if (!messages.length || inInbox === false) continue;
      out.push({ id, subject, last: messages[messages.length - 1], count: messages.length, unread: false, later: true });
    } catch (_e) { /* one unreadable email never hides the rest */ }
  }
  return out;
}

function newSinceLines({ shown, laterCount, flagAt, sinceMs, more, next, offset }) {
  const lines = [];
  const fresh = shown - laterCount;
  if (!flagAt) {
    lines.push(`NEW SINCE YOU LAST LOOKED - FIRST TIME: this inbox is too full to go through whole, so this covers the last 2 days (since ${brisbaneTime(sinceMs)}): ${fresh} email thread(s), newest first. Times are Brisbane.`);
    lines.push('Say so in your FIRST line, plainly - e.g. "Your inbox has a lot in it, so I\'ll start with the last two days: 8 emails. From now on I\'ll only show you what has arrived since we last did this." This FIRST time only, also tell them the older ones are there if they want them ("Say \'go through all of it\' if you want the older ones too") - someone who normally empties their inbox and has come back to a full one needs to know nothing was skipped silently.');
  } else {
    lines.push(`NEW SINCE YOU LAST LOOKED (${brisbaneTime(flagAt)}): ${fresh} email thread(s) have arrived since, newest first. Times are Brisbane.`);
    lines.push(`Your FIRST line says it that way - e.g. "${fresh} new emails since ${brisbaneTime(flagAt)} - 3 need you, the rest can go."`);
  }
  if (laterCount) lines.push(`PLUS ${laterCount} they said "later" to last time - marked LATER FROM LAST TIME below. Add "plus ${laterCount} you said later to" to your first line; each is a job again.`);
  lines.push('The OLDER emails still sitting in their inbox are deliberately NOT here. Never mention, count or offer them. Only if they ask for them ("show me the older ones", "go through all of it"): action=list with scope=all.');
  if (more && next) lines.push(`NOT ALL OF THE NEW ONES: there are more than these. Say so, and when this batch is done get the rest: action=list with page_token=${offset + shown}~new:${next}`);
  lines.push('WHEN YOU FINISH: action=done (see WHEN YOU FINISH in the description) - that is what moves their marker.');
  return lines;
}

async function runList(args, inbox, tenant, deps) {
  const max = Math.min(Number(args.max) || MAX_LIST, MAX_LIST);
  const token = readPageToken(args.page_token);
  const { offset } = token;
  const newPage = !!token.page && token.page.startsWith('new:');
  const page = newPage ? token.page.slice(4) || null : token.page;
  const startedAt = Date.now();
  const store = deps.inboxStore || require('./wingguyInboxStore');
  const scope = ['new', 'all'].includes(args.scope) ? args.scope : 'auto';

  // Which way: whole inbox, or only what is new. Without a place to keep the flag it is always whole.
  const looked = await lookedState(tenant, deps);
  let listed = null;
  let since = false;
  if (looked && (newPage || scope === 'new')) since = true;
  else if (looked && scope === 'auto' && !token.page) {
    listed = await inbox.backend.list(max, page);
    if (listed.more) { since = true; listed = null; }
  }
  const lookback = store.LOOKBACK_MS || 3600 * 1000;
  const sinceMs = since ? (looked.flagAt ? looked.flagAt - lookback : startedAt - FIRST_RUN_MS) : null;
  if (!listed) listed = await inbox.backend.list(max, page, since ? { sinceMs } : {});
  let { threads } = listed;
  let { more, next } = listed;
  const { total } = listed;

  let laterCount = 0;
  if (since) {
    // The look-back hour overlaps the last run on purpose (the mail link can be behind). What that
    // run already showed is left out - unless something newer has arrived in the thread since.
    const unseen = (list) => list.filter((t) => !(Number(looked.shown[t.id]) >= (t.last.date || 0)));
    threads = unseen(threads);
    // A batch made up of emails already shown must not hide the unseen ones behind it: keep reading
    // until there is something to show or nothing left (a few batches at most).
    for (let i = 0; i < 6 && !threads.length && more && next; i++) {
      const again = await inbox.backend.list(max, next, { sinceMs });
      threads = unseen(again.threads);
      more = again.more; next = again.next;
    }
    if (!newPage) {
      threads = threads.map((t) => (looked.later.includes(t.id) ? { ...t, later: true } : t));
      threads.push(...await laterThreads(inbox, looked.later, new Set(threads.map((t) => t.id))));
      laterCount = threads.filter((t) => t.later).length;
    }
  }
  // Remember what this run showed and when it started. The flag itself only moves on action=done.
  // A whole-inbox run with more pages still to come is not "everything", so it never moves the flag.
  if (looked) {
    try {
      await store.notePending(tenant, {
        at: startedAt, first: !token.page, complete: !more,
        shown: Object.fromEntries(threads.map((t) => [t.id, t.last.date || startedAt])),
      });
    } catch (_e) { /* the list still works; next time simply shows these again */ }
  }

  // Guy, 2 Nov 2026: an empty inbox must not hide them, so they come first and on every first page.
  const head = [...await instructionLines(tenant, deps), ...(offset ? [] : [...await goingOutLines(tenant, deps), ...await notAcceptedLines(tenant, deps), ...await namedNotBookedLines(tenant, inbox, deps), ...await approvalLines(tenant, deps)])];
  if (!offset && threads.length) head.push(...clearBlockLines(await clearBlock(inbox)));
  if (!threads.length) {
    let empty = offset ? 'No more emails - that was the end of the inbox.' : 'Your inbox is empty.';
    if (since) {
      empty = offset
        ? 'No more new emails - that was the last of them. WHEN YOU FINISH: action=done.'
        : `NOTHING NEW since ${brisbaneTime(looked.flagAt || sinceMs)}. Say exactly that in one line ("Nothing new since ...") and call action=done. The older emails in their inbox are left alone - do not mention them unless they ask (action=list with scope=all).`;
    }
    return { text: [...head, empty].join('\n') };
  }
  const lines = [...head, ...(since
    ? newSinceLines({ shown: threads.length, laterCount, flagAt: looked.flagAt, sinceMs, more, next, offset })
    : coverageLines({ shown: threads.length, offset, more, total, next })), ''];
  const check = await recentSent(inbox, Math.min(...threads.map((t) => t.last.date || Date.now())));
  lines.push(...sentCheckLines(check));
  threads.forEach((t, n) => lines.push(...threadBlock(t, offset + n + 1, inbox, check)));

  // The run in progress: what was shown and when it started (for "what has arrived since"), and a
  // reply already being written for each email a person is waiting on (Guy, 10 Dec 2026).
  const run = token.page ? (RUNS.get(tenant) || newRun(tenant, startedAt)) : newRun(tenant, startedAt);
  for (const t of threads) run.shown.set(t.id, t.last.date || startedAt);
  run.count = offset + threads.length;
  startPrep(run, threads, inbox, tenant, deps);
  if (run.drafting) lines.push(`REPLIES BEING PREPARED: Wingguy is already writing a reply for ${run.drafting} of these (emails from a person who may be waiting on one). Each arrives with its email when you call action=next - do not write those replies yourself first.`, '');
  return { text: lines.join('\n') };
}

/** One email as the list shows it. n = its number in the run. */
function threadBlock(t, n, inbox, check) {
  const lines = [];
  const m = t.last;
  const tags = senderTags(m.from, m.to, inbox.who);
  lines.push(`[${n}] thread_id=${t.id} | ${brisbaneTime(m.date)} | ${m.from}${t.unread ? ' | UNREAD' : ''}${t.count > 1 ? ` | ${t.count} messages` : ''}`);
  if (t.later) lines.push('LATER FROM LAST TIME: they said "later" to this one - it is a job again, not new mail.');
  lines.push(`Subject: ${t.subject || '(no subject)'}`);
  // The newest message's id - a quick-thanks reply drafts into this thread with it.
  if (m.id) lines.push(`To reply: reply_to_message_id=${m.id}`);
  // Link the NEWEST message, not the thread: a thread id is its FIRST message's id, so on a thread
  // with several messages Gmail opened the oldest one (Laura's Wilfreed thread, Guy, 4 Nov 2026).
  const account = inbox.who.coach ? GUY_GMAIL : null;
  const link = gmailThreadLink(m.id, account) || gmailThreadLink(t.id, account);
  if (link) lines.push(`Open in Gmail: ${link}`);
  if (tags.length) lines.push(`About the sender: ${tags.join('; ')}`);
  if ((m.attachments || []).length) lines.push(`Attachments: ${m.attachments.join(', ')}`);
  lines.push(`Text: ${excerpt(m.text, EXCERPT_CHARS).replace(/\n/g, ' / ')}`);
  if (check && check.ok) {
    const wrote = writtenSinceLine(writtenSince({ date: m.date, from: [senderAddress(m.from)], text: `${t.subject || ''}\n${m.text}` }, check.sent, inbox.who.own));
    if (wrote) lines.push(wrote);
  }
  lines.push('');
  return lines;
}

// ---------------------------------------------------------------------------
// The run in progress, and the work done ahead of the person (Guy, 10 Dec 2026).
//
// He found the run slow BETWEEN emails. The server log showed why: each lookup took a second or
// two, but the chat's Claude made them one after another - check, look the person up, read what
// has gone either way, read the thread, archive the last one - and then wrote a reply from
// nothing. So the server now does that part itself:
//   - action=next: ONE call clears the email just decided and brings the next one fully prepared.
//   - a reply is written in the background, from the moment the list is made, for each email a
//     person is likely waiting on - it is ready by the time he reaches it.
//   - the list is a picture of one moment (Ken replied "this time is okay" while he was working
//     through it): every next says what has arrived since, and action=catchup lists it at the end.
// Kept in memory only: a restart loses the prepared replies and nothing else - next still works,
// and the chat writes the reply itself.
// ---------------------------------------------------------------------------

const RUNS = new Map();                 // tenant -> { at, shown: Map(threadId -> ms), prep: Map(threadId -> Promise), drafting, count }
const RUN_KEEP_MS = 6 * 3600 * 1000;
const MAX_PREP_DRAFTS = 8;              // per run - a reply nobody asked for still costs a little
const PREP_AT_ONCE = 2;
const DRAFT_WAIT_MS = 25000;            // how long next waits for a reply still being written
const DRAFT_THREAD_MSGS = 6;
const DRAFT_MSG_CHARS = 1500;
const INBOX_DRAFT_INSTRUCTION = 'Reply to their latest email in this thread. Answer what they asked, or acknowledge what they told you. If nothing is being asked, keep it to a line or two of thanks. Promise nothing the exchange does not already promise.';

function newRun(tenant, at) {
  for (const [k, r] of RUNS) if (Date.now() - r.at > RUN_KEEP_MS) RUNS.delete(k);
  const run = { at, shown: new Map(), prep: new Map(), drafting: 0, count: 0 };
  RUNS.set(tenant, run);
  return run;
}

/** The run to measure "since" against: the one in memory, else the one the store remembers. */
async function currentRun(tenant, deps) {
  const have = RUNS.get(tenant);
  if (have) return have;
  const looked = await lookedState(tenant, deps);
  if (!looked || !looked.pending) return null;
  const run = newRun(tenant, looked.pending.at);
  for (const [id, ms] of Object.entries(looked.pending.shown || {})) run.shown.set(id, Number(ms) || 0);
  run.count = run.shown.size;
  return run;
}

const AUTO_SENDER = /(^|[._+-])(no-?reply|do-?not-?reply|donotreply|notifications?|mailer(-daemon)?|postmaster|bounces?|newsletters?|news|updates?|alerts?|digest|receipts?|invoices?|billing|accounts?|support|help|info|hello|team|marketing|noreply)([._+-]|@)/i;
const CALENDAR_SUBJECT = /^(accepted|declined|tentative(ly accepted)?|invitation|updated invitation|cancel(l)?ed( event)?|new event|reminder)\s*:/i;

/** Is a person likely waiting on a reply to this email? Only these get one written ahead. */
function wantsReply(t, who) {
  const m = t.last || {};
  const addr = senderAddress(m.from);
  if (!addr.includes('@') || m.auto) return false;
  if (((who && who.own) || new Set()).has(addr) || OWN_SYSTEM.some((re) => re.test(addr))) return false;
  if (AUTO_SENDER.test(addr) || CALENDAR_SUBJECT.test(String(t.subject || '').trim())) return false;
  return String(m.text || '').trim().length > 0;
}

/**
 * Who writes the reply. Live: the follow-up brief's own writer (services/wingguyFollowupBrief.js
 * writeDraft) on the person's own Claude key with their reply instructions - one writer, not two.
 * A run that brings stand-ins (the tests) never reaches the real model unless it brings a drafter.
 * -> async ({ name, transcript }) => html, or null when nothing can write (no key, switched off).
 */
function drafterFor(tenant, deps) {
  if (deps.drafter) return deps.drafter;
  if (Object.keys(deps).length) return null;
  if (/^(off|0|false)$/i.test(String(process.env.INBOX_PREPARED_DRAFTS || '').trim())) return null;
  let ready = null;
  const setUp = async () => {
    const record = await require('./clientService').getClientById(tenant);
    const lane = require('../config/anthropicClient').resolveClientAnthropic(record);
    if (!lane.llm) return null;
    let rulesText = '';
    try { rulesText = (await require('./wingguyRulesStore').renderRulesBlock({ tenantId: tenant, contexts: ['reply'] })).text || ''; } catch (e) { console.warn(`[wingguyInbox] reply instructions not loaded (plain voice): ${e.message}`); }
    return { llm: lane.llm, rulesText, tz: (record && record.timezone) || 'Australia/Brisbane' };
  };
  return async ({ name, transcript }) => {
    if (!ready) ready = setUp().catch((e) => { console.warn(`[wingguyInbox] drafter not available: ${e.message}`); return null; });
    const kit = await ready;
    if (!kit) return null;
    const [first, ...rest] = String(name || 'them').split(/\s+/);
    return require('./wingguyFollowupBrief').writeDraft(kit.llm, kit.rulesText, { lead: { first, last: rest.join(' ') } }, { transcript }, INBOX_DRAFT_INSTRUCTION, kit.tz);
  };
}

function senderName(from) {
  const p = parseAddressList(from)[0];
  return (p && p.name) || String(from || '').replace(/<[^>]*>/, '').replace(/"/g, '').trim() || (p && p.email) || 'them';
}

/** The thread as the writer reads it: oldest first, whose words each message is. */
function draftTranscript(subject, messages, own) {
  return messages.slice(-DRAFT_THREAD_MSGS).map((m) => {
    const day = m.date ? new Date(m.date).toISOString().slice(0, 10) : '';
    const text = String(m.text || '');
    return `${day} ${own.has(senderAddress(m.from)) ? 'YOU' : 'THEM'}: [${subject || ''}] ${text.length > DRAFT_MSG_CHARS ? `${text.slice(0, DRAFT_MSG_CHARS)} ...[cut]` : text}`;
  });
}

/**
 * Start writing replies in the background - newest emails first, a couple at a time, capped.
 * Each promise settles to { html, basis } (basis = the time of the email it answers) or { why }.
 * Never throws, never holds the list up.
 */
function startPrep(run, threads, inbox, tenant, deps) {
  const draft = drafterFor(tenant, deps);
  if (!draft) return;
  const queue = [];
  for (const t of threads) {
    if (run.prep.has(t.id) || !wantsReply(t, inbox.who) || run.drafting >= MAX_PREP_DRAFTS) continue;
    run.drafting += 1;
    let settle;
    run.prep.set(t.id, new Promise((resolve) => { settle = resolve; }));
    queue.push({ t, settle });
  }
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { t, settle } = job;
      try {
        const { subject, messages } = await inbox.backend.read(t.id);
        const newest = messages[messages.length - 1];
        if (!newest || inbox.who.own.has(senderAddress(newest.from))) { settle({ why: 'they have the latest word in the thread' }); continue; }
        const html = await draft({ name: senderName(newest.from), transcript: draftTranscript(subject, messages, inbox.who.own) });
        settle(html ? { html: String(html), basis: newest.date || 0 } : { why: 'no reply could be written here' });
      } catch (e) {
        // The writer has no calendar, so it withholds any reply that names a clock time. Here that
        // means the email is about WHEN to meet (Ken Armstrong, 10 Dec 2026: "13 Jan is ok at 11 am")
        // - the step is a booking made live, not a reply written blind.
        settle({ why: /specific meeting times/i.test(e.message)
          ? 'this email is about a meeting time, which needs the live calendar - check the time (wingguy_check_time), book it on their word (wingguy_book_meeting), and write the confirmation yourself'
          : String(e.message).replace(/\s*[—–]\s*/g, ' - ') });
      }
    }
  };
  for (let i = 0; i < PREP_AT_ONCE; i++) worker();
}

/** The prepared reply for this email, if there is one that still answers its newest message. */
async function preparedReply(run, id, newestTheirsDate, replyTo) {
  const p = run && run.prep.get(id);
  if (!p) return [];
  let timer;
  const r = await Promise.race([p, new Promise((resolve) => { timer = setTimeout(() => resolve({ why: 'still being written' }), DRAFT_WAIT_MS); })]);
  clearTimeout(timer);
  if (!r.html) return [`NO PREPARED REPLY (${r.why}). If a reply is the right step, write it yourself.`, ''];
  if (Number(r.basis) !== Number(newestTheirsDate)) return ['NO PREPARED REPLY: one was written, but a newer message has arrived in the thread since - it is thrown away. If a reply is the right step, write it yourself from the thread above.', ''];
  return [
    'PREPARED REPLY - written ahead by Wingguy in their voice, with their current writing instructions already applied. It is NOT in their Drafts and nobody has seen it.',
    'If a reply is the right step for this email, SHOW IT in the job (as plain paragraphs, no HTML) with the choices 1 Put it in my Drafts / 2 Change it / 3 No reply needed / 4 Later - do not make them ask for a draft and wait. On 1: wingguy_create_draft with this html_body exactly' + (replyTo ? ` and reply_to_message_id=${replyTo}` : '') + '. On 2: rewrite it the way they say. If the email plainly needs no reply, or what it needs is a meeting time, a booking or a fact this reply does not have, leave it out and say nothing about it.',
    'html_body:',
    r.html,
    '',
  ];
}

/** Threads with something that arrived after the run's list was made. Never throws. */
async function arrivedSince(inbox, run) {
  try {
    const r = await inbox.backend.list(MAX_LIST, null, { sinceMs: run.at - 60000 });
    return (r.threads || []).filter((t) => (t.last.date || 0) > (run.shown.has(t.id) ? run.shown.get(t.id) : run.at - 60000) && !inbox.who.own.has(senderAddress(t.last.from)));
  } catch (_e) {
    return null;
  }
}

function arrivedLines(inbox, run, fresh) {
  if (fresh === null) return ['ARRIVED SINCE THE LIST: could not look just now.'];
  if (!fresh.length) return ['ARRIVED SINCE THE LIST: nothing new.'];
  return [
    `ARRIVED SINCE THE LIST WAS MADE (${fresh.length}) - not part of the count you gave them:`,
    ...fresh.slice(0, 10).map((t) => `  - thread_id=${t.id} | ${brisbaneTime(t.last.date)} | ${t.last.from} | "${t.subject || '(no subject)'}"${run.shown.has(t.id) ? ' | A NEW MESSAGE IN AN EMAIL YOU LISTED' : ''} | ${excerpt(t.last.text, 160).replace(/\n/g, ' / ')}`),
    'If one of these is from, or about, the person in the job you are about to show or a job still ahead, it changes that job: say so there ("Ken has just replied - the time is fine") and deal with them together. Leave the others until the end - action=catchup. Never stop the run to announce them.',
  ];
}

/** The emails either way with this person, and who they are on the record. Never throws. */
async function personLines(tenant, deps, from) {
  const p = parseAddressList(from)[0];
  if (!p) return [];
  const live = !Object.keys(deps).length;
  const look = deps.lookups || (live ? {
    findPerson: (q, name) => require('./wingguyContactsMcp').runFindPerson({ query: q, name, limit: 2 }, tenant),
    correspondence: (email) => require('./wingguyMailMcp').TOOL_DEFS.find((d) => d.name === 'wingguy_lead_correspondence').run({ lead_email: email, limit: 8 }, tenant),
  } : null);
  if (!look) return [];
  const safe = (fn) => fn().then((r) => (r && r.text) || '').catch((e) => `(could not look: ${e.message})`);
  const [who, mail] = await Promise.all([safe(() => look.findPerson(p.email, p.name)), safe(() => look.correspondence(p.email))]);
  return [
    `WHO THIS IS - their record, looked up for you (no need to call wingguy_find_person):`, who || '(nothing found)', '',
    `EMAILS EITHER WAY WITH ${p.email} - read from the mailbox just now (no need to call wingguy_lead_correspondence):`, mail || '(nothing found)', '',
  ];
}

function threadLines(subject, messages) {
  const out = [`Subject: ${subject || '(no subject)'}`, ''];
  for (const m of messages) {
    const text = m.text.length > READ_CHARS ? `${m.text.slice(0, READ_CHARS)}... (cut)` : m.text;
    out.push(`--- ${brisbaneTime(m.date)} | From: ${m.from} | To: ${m.to}${m.cc ? ` | Cc: ${m.cc}` : ''}`);
    if ((m.attachments || []).length) out.push(`Attachments: ${m.attachments.join(', ')}`);
    out.push(text, '');
  }
  return out;
}

/**
 * ONE call between emails (Guy, 10 Dec 2026): clear the email just decided, and bring the next one
 * with everything the job needs - looked at again right now, the whole thread, who the person is,
 * what has gone either way, a reply already written, and what has arrived since the list.
 */
async function runNext(args, inbox, tenant, deps) {
  const out = [];
  const clear = [...new Set((Array.isArray(args.archive_thread_ids) ? args.archive_thread_ids : [args.archive_thread_ids]).map((x) => String(x || '').trim()).filter(Boolean))];
  const id = String(args.thread_id || '').trim();
  if (!clear.length && !id) return { text: 'Which email? Pass thread_id (the next job\'s email), archive_thread_ids (the one just decided), or both.', isError: true };

  // The move and the reads do not depend on each other - all at once.
  const run = await currentRun(tenant, deps);
  const [moved, data, fresh] = await Promise.all([
    clear.length ? runMove({ thread_ids: clear }, inbox, true).catch((e) => ({ text: `Couldn't archive: ${e.message}`, isError: true })) : null,
    id ? inbox.backend.read(id).catch((e) => ({ error: e.message })) : null,
    run ? arrivedSince(inbox, run) : null,
  ]);
  if (moved) out.push(`THE EMAIL JUST DECIDED: ${moved.text}`, '');

  if (id && data.error) out.push(`NEXT EMAIL (thread_id=${id}): could not be read - ${data.error}. Say so in one line and go on.`, '');
  else if (id && !data.messages.length) out.push(`NEXT EMAIL: CHECKED NOW - that email is no longer in the mailbox (thread_id=${id}). Say so in one line and move to the next job.`, '');
  else if (id) {
    const c = await checkThread(inbox, data);
    const person = !inbox.who.own.has(senderAddress(c.theirs.from)) && wantsReply({ subject: data.subject, last: c.theirs }, inbox.who);
    const [who, reply] = await Promise.all([
      person ? personLines(tenant, deps, c.theirs.from) : [],
      c.dealt ? [] : preparedReply(run, id, c.theirs.date, c.theirs.id),
    ]);
    out.push(`NEXT EMAIL - thread_id=${id}`, ...c.out, '', 'THE WHOLE THREAD (no need for action=read):', ...threadLines(data.subject, data.messages), ...who, ...reply);
  }
  if (run) out.push(...arrivedLines(inbox, run, fresh));
  return { text: out.join('\n'), ...(moved && moved.isError && !id ? { isError: true } : {}) };
}

/**
 * The end of the run: what arrived while they were going through the list, in the list's own form,
 * so the run finishes on the inbox as it is NOW. What it shows joins the run (done then covers it).
 */
async function runCatchup(inbox, tenant, deps) {
  const run = await currentRun(tenant, deps);
  if (!run) return { text: 'No inbox run is in progress, so there is nothing to catch up on. Start with action=list.' };
  const fresh = await arrivedSince(inbox, run);
  if (fresh === null) return { text: 'Could not look for new mail just now. Close the run as it is - anything new comes up next time.' };
  if (!fresh.length) return { text: 'NOTHING HAS ARRIVED since the list was made. Close the run now (your closing line, then action=done).' };
  const check = await recentSent(inbox, Math.min(...fresh.map((t) => t.last.date || Date.now())));
  const lines = [
    `ARRIVED WHILE THEY WERE GOING THROUGH THE LIST (${fresh.length}), newest first. Times are Brisbane.`,
    `Say it in one line - "${fresh.length} more came in while we were going" - then handle these exactly as the list: what can go in one go on their yes, then each job one at a time with action=next. Then close. Do not call catchup a second time in this run unless they ask.`,
    '',
  ];
  fresh.forEach((t, n) => lines.push(...threadBlock(t, run.count + n + 1, inbox, check)));
  run.count += fresh.length;
  for (const t of fresh) run.shown.set(t.id, t.last.date || Date.now());
  startPrep(run, fresh, inbox, tenant, deps);
  try {
    const store = deps.inboxStore || require('./wingguyInboxStore');
    const looked = await lookedState(tenant, deps);
    if (looked && looked.pending) {
      await store.notePending(tenant, { at: looked.pending.at, first: false, complete: looked.pending.complete, shown: Object.fromEntries(fresh.map((t) => [t.id, t.last.date || Date.now()])) });
    }
  } catch (_e) { /* next time simply shows these again */ }
  return { text: lines.join('\n') };
}

/**
 * The run is finished: move the flag, and keep the ones they said "later" to for next time.
 * Needs no mailbox. Calling it with no run in progress changes nothing.
 */
async function runDone(args, tenant, deps) {
  const store = deps.inboxStore || require('./wingguyInboxStore');
  const later = Array.isArray(args.later_thread_ids) ? args.later_thread_ids : (args.later_thread_ids ? [args.later_thread_ids] : []);
  let r = null;
  try { r = await store.markDone(tenant, later); } catch (e) {
    return { text: `Couldn't mark the inbox as done (${e.message}). Nothing is lost - next time simply starts from where this run started.`, isError: true };
  }
  if (!r) return { text: 'Nothing to mark - no inbox run was in progress. Nothing changed.' };
  const kept = r.later.length ? ` ${r.later.length} kept for next time as "later".` : '';
  return { text: r.moved
    ? `Marked done. Next time starts from ${brisbaneTime(r.flagAt)}.${kept} Do not tell them this unless they ask - just close with your one line.`
    : `Noted what was covered, but NOT everything was listed in this run, so the marker has not moved - next time carries on with the rest.${kept}` };
}

async function runRead(args, inbox) {
  const id = String(args.thread_id || '').trim();
  if (!id) return { text: 'Which email? Pass its thread_id from the list.', isError: true };
  const { subject, messages } = await inbox.backend.read(id);
  const out = [`Subject: ${subject || '(no subject)'}`, ''];
  for (const m of messages) {
    const text = m.text.length > READ_CHARS ? `${m.text.slice(0, READ_CHARS)}... (cut)` : m.text;
    out.push(`--- ${brisbaneTime(m.date)} | From: ${m.from} | To: ${m.to}${m.cc ? ` | Cc: ${m.cc}` : ''}`);
    if (m.attachments.length) out.push(`Attachments: ${m.attachments.join(', ')}`);
    out.push(text, '');
  }
  if (messages.length) {
    const lastDate = Math.max(...messages.map((m) => m.date || 0));
    const check = await recentSent(inbox, lastDate);
    if (check.ok) {
      const since = writtenSinceLine(writtenSince({
        date: lastDate, from: messages.map((m) => senderAddress(m.from)), text: `${subject || ''}\n${messages.map((m) => m.text).join('\n')}`,
      }, check.sent, inbox.who.own));
      if (since) out.push(since);
    } else out.push(...sentCheckLines(check));
  }
  return { text: out.join('\n') };
}

/**
 * One email, looked at again RIGHT NOW - called just before its job is shown (Guy, 13 Nov 2026: a run
 * of nine takes twenty minutes, and he deals with things in other chats while it is open, so what
 * the list said at the start is stale by item 6). Says: is it still in the inbox, who has the latest
 * word in its thread, and has he written since to anyone it is from or names.
 */
async function runCheck(args, inbox) {
  const id = String(args.thread_id || '').trim();
  if (!id) return { text: 'Which email? Pass its thread_id from the list.', isError: true };
  const data = await inbox.backend.read(id);
  if (!data.messages.length) return { text: `CHECKED NOW: that email is no longer in the mailbox (thread_id=${id}). Say so in one line and move to the next job.` };
  return { text: (await checkThread(inbox, data)).out.join('\n') };
}

/** The check itself, on a thread already read. -> { out: lines, dealt, theirs } */
async function checkThread(inbox, { subject, messages, inInbox }) {
  const own = inbox.who.own;
  const isOwn = (m) => own.has(senderAddress(m.from));
  const newest = messages[messages.length - 1];
  // The email the job came from = the newest one that is not their own.
  const theirs = [...messages].reverse().find((m) => !isOwn(m)) || newest;
  const out = [`CHECKED NOW (${brisbaneTime(Date.now())}) - "${subject || '(no subject)'}"`];
  let dealt = false;

  if (inInbox === false) {
    dealt = true;
    out.push('- NO LONGER IN THE INBOX: it has been archived since the list was made - they cleared it themselves. Do not archive it again.');
  } else if (inInbox === true) out.push('- Still in the inbox.');

  if (isOwn(newest) && newest !== theirs) {
    dealt = true;
    out.push(`- THEY HAVE REPLIED IN THIS THREAD: their own message on ${brisbaneTime(newest.date)} is the latest word. "${excerpt(newest.text, 200).replace(/\n/g, ' / ')}"`);
  } else {
    out.push(`- Latest message in the thread: ${brisbaneTime(newest.date)} from ${newest.from}${messages.length > 1 ? ` (${messages.length} messages - if that is newer than the one you listed, the other side has written again: read it with action=read)` : ''}.`);
  }

  const check = await recentSent(inbox, theirs.date);
  if (check.ok) {
    const since = writtenSinceLine(writtenSince({
      date: theirs.date, from: messages.filter((m) => !isOwn(m)).map((m) => senderAddress(m.from)), text: `${subject || ''}\n${messages.map((m) => m.text).join('\n')}`,
    }, check.sent, own));
    if (since) { dealt = true; out.push(`- ${since}`); }
    else out.push('- Sent mail: nothing since this email arrived to anyone it is from or names by full name or address. If the job is about a person it only calls by first name, this is NOT proof - call wingguy_lead_correspondence for them.');
  } else out.push(`- ${sentCheckLines(check)[0]}`);

  out.push('', dealt
    ? 'LOOKS ALREADY DEALT WITH. Do not present this as a job or offer a draft. Say it in ONE line with the fact and the time ("6 of 9 - Simon Steele: you emailed him at 2:44pm - \'Something to share with the Squad team\'. Clearing this one.") and, if it is still in the inbox, archive it - unless what they sent plainly did not cover the job, in which case say what is still open. Then go straight on to the next job, checking that one first.'
    : 'NOT DEALT WITH as far as the mailbox shows. Present the job now.');
  return { out, dealt, theirs };
}

/** archive = out of the inbox; restore = put it back. Reports each by subject so they see what moved. */
async function runMove(args, inbox, archive) {
  const ids = [...new Set((Array.isArray(args.thread_ids) ? args.thread_ids : [args.thread_ids]).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) return { text: 'Which emails? Pass thread_ids from the list.', isError: true };
  // One answer, not the same refusal once per email - and nothing is attempted.
  const block = await clearBlock(inbox);
  if (block) return { text: `Couldn't ${archive ? 'archive' : 'restore'} - nothing was moved: ${block}\nTell them exactly that, including the fix if one is given.`, isError: true };
  const done = [];
  const unsure = [];
  const failed = [];
  for (const id of ids) {
    try {
      const { subject, unconfirmed } = await inbox.backend.move(id, archive);
      if (unconfirmed) unsure.push(`- ${subject || '(no subject)'} (thread_id=${id})`);
      else done.push(`- ${subject || '(no subject)'} (thread_id=${id})`);
    } catch (e) {
      failed.push(`- thread_id=${id}: ${e.message}`);
    }
  }
  const lines = [];
  if (done.length) lines.push(`${archive ? 'Archived' : 'Put back in the inbox'} ${done.length}:`, ...done);
  // The mailbox took the move but reading it back did not show it. Never reported as done.
  if (unsure.length) lines.push(`NOT CONFIRMED - ${unsure.length} ${archive ? 'sent to the Archive folder' : 'sent back to the inbox'}, but when I looked again I could not see that it had moved. Tell them plainly: ask them to look in their mailbox for ${unsure.length === 1 ? 'this one' : 'these'} before trusting it, and do not count ${unsure.length === 1 ? 'it' : 'them'} as cleared:`, ...unsure);
  if (failed.length) lines.push(`Couldn't ${archive ? 'archive' : 'restore'} ${failed.length}:`, ...failed);
  if (archive && (done.length || unsure.length)) lines.push('', 'Nothing was deleted. To undo, action=restore with the same thread_ids.');
  return { text: lines.join('\n'), ...(done.length || unsure.length ? {} : { isError: true }) };
}

/** remember / forget a standing inbox instruction - no mailbox needed, just the person's own list. */
async function runInstruction(args, tenant, deps, remember) {
  const store = deps.inboxStore || require('./wingguyInboxStore');
  try {
    if (remember) {
      const saved = await store.addInstruction(tenant, args.text);
      return { text: saved.duplicate
        ? `Already one of your inbox instructions: [${saved.id}] ${saved.body}`
        : `Saved as inbox instruction [${saved.id}]: ${saved.body}\nIt applies from the next time you go through your inbox.` };
    }
    const id = Number(args.instruction_id);
    if (!id) return { text: 'Which instruction? Pass its number from the list at the top of your inbox.', isError: true };
    const body = await store.retireInstruction(tenant, id);
    return body
      ? { text: `Forgotten: [${id}] ${body}` }
      : { text: `There is no inbox instruction [${id}] of yours to forget.`, isError: true };
  } catch (e) {
    return { text: `Couldn't ${remember ? 'save' : 'forget'} that: ${e.message}`, isError: true };
  }
}

async function runInbox(args = {}, tenant = TENANT, deps = {}) {
  const action = args.action || 'list';
  if (!['list', 'next', 'catchup', 'read', 'check', 'archive', 'restore', 'done', 'remember', 'forget'].includes(action)) {
    return { text: `Unknown action "${action}". Use list, next, catchup, read, check, archive, restore, done, remember or forget.`, isError: true };
  }
  if (action === 'remember' || action === 'forget') return runInstruction(args, tenant, deps, action === 'remember');
  if (action === 'done') return runDone(args, tenant, deps);
  const inbox = await resolveInbox(tenant, deps);
  if (inbox.error) return { text: inbox.error, isError: true };
  try {
    if (action === 'list') {
      const out = await runList(args, inbox, tenant, deps);
      // Waiting Claude Code jobs (Guy only) - one line, so the hand-off list is in front of him.
      const jobs = await require('./wingguyCodeJobsMcp').nudgeFor(tenant, deps.codeJobs || {});
      return jobs && !out.isError ? { ...out, text: `${out.text}\n\n${jobs}` } : out;
    }
    if (action === 'next') return await runNext(args, inbox, tenant, deps);
    if (action === 'catchup') return await runCatchup(inbox, tenant, deps);
    if (action === 'read') return await runRead(args, inbox);
    if (action === 'check') return await runCheck(args, inbox);
    return await runMove(args, inbox, action === 'archive');
  } catch (e) {
    return { text: `Couldn't reach your mailbox: ${e.message}`, isError: true };
  }
}

const TOOL_DEFS = [
  {
    name: 'wingguy_inbox',
    description:
      "The person's own email inbox, gone through in chat - \"go through my inbox\", \"what's in my inbox?\", \"clear my inbox\", \"anything I need to deal with?\", \"check my email\". Use THIS for their inbox, not any other email connector: it is their own mailbox (Gmail or Outlook) and knows who their clients and contacts are. You read it for them, tell them in plain English what matters, and clear the rest on their yes.\n\n" +
      'ONE THING AT A TIME - THIS IS THE WHOLE POINT. A full inbox is overwhelming; never answer with a wall of numbered items, nested lists or every email at once (2 Nov 2026: a 13-item answer was "still a bit overwhelming - it should be one at a time"). Keep every message short.\n\n' +
      'FIRST, SILENTLY: action=list, then work out two things before you say a word.\n' +
      '(a) THE JOBS - each thing they actually need to do or decide, most important first. One email can hold several jobs (a report from their own system - Monday campaign numbers, Wingguy Learning, memory tidy-up, the morning brief - is usually several, in system language: turn each into a plain job and drop the rest) or none; several emails can be one job. A QUICK THANKS (below) is a job. A job is something they can act on from this chat, or with one click on a link you give them. NEVER make a job of Claude\'s own housekeeping - note merges, memory contradictions, test results in a memory tidy-up report are handled by Claude Code, not here: leave them out.\n' +
      '(b) THE EASY CLEAR - emails with no job: information, calendar acceptances, automatic notices, newsletters, receipts, copies of mail they sent.\n' +
      'CHECK EVERY JOB LIVE before it goes in the queue (wingguy_list_events for the calendar; wingguy_campaigns for campaigns; wingguy_scheduled_emails for what is queued). An email is a snapshot - on 2 Nov a tidy-up email said Steve\'s call was not on the calendar and the invite had gone 24 minutes after it was sent. A job already done is not a job: fold it into the easy clear ("Steve\'s call - already on your calendar"). Never pass on a job with "I haven\'t checked" - check it, or if nothing can check it, say plainly what to look at.\n' +
      'ANY JOB ABOUT A PERSON - writing to them, chasing them, "re-contact due", "no reply yet", and a RECAP OR NOTES OF A CALL with them (Fathom, Wispr, Zoom - the follow-up may already have gone) - needs the real mailbox read first, both directions. For an email in the list, action=next does that for you when you reach its job: it brings the person\'s record and the emails either way, read just then. So do NOT look people up one by one while you sort - that made the person wait through dozens of lookups before a word was said (Guy, 10 Dec 2026). Sort on the list and its "YOU HAVE WRITTEN SINCE" lines. Only for a person with no email of their own in the list (a name inside a report) get their address (wingguy_find_person) and call wingguy_lead_correspondence yourself: it reads the real mailbox, both directions, including what they sent today from their own email outside Wingguy. Look at everything newer than the email or report the job came from. If they have already written to that person, the job is DONE - fold it into the easy clear ("Kay - you wrote to her at 10:15 this morning"). NEVER say "nothing has gone to them", "no reply" or "you haven\'t written" from wingguy_dossier, wingguy_lead_history, a report or your own memory - none of those sees the mailbox. Guy, 2 Nov 2026: a report said Kay was due a welcome-back, Claude said "nothing has gone to her since" and offered to draft one - he had written to her that morning; one more number and she would have had two. The list now does part of this for you: an email carrying "YOU HAVE WRITTEN SINCE THIS EMAIL ARRIVED" names an email they have already sent that person - a fact from their sent mail. Say it ("you emailed Simon at 2:44pm - \'Something to share with the Squad team\'"), read that email, and only offer another if it plainly did not cover the job. Guy, 13 Nov 2026: a recap of his call with Simon Steele was presented with "Nothing has gone to him since" and an offer to draft a follow-up, 1 hour 43 minutes after he had sent one.\n\n' +
      'THEN TALK, IN THIS ORDER:\n' +
      '1. ONE LINE: "12 emails - 5 things for you, 7 can go." Count EMAILS (threads in the list), each once: the two numbers must add up to the total - an email with a job counts under "things for you" only, even when its job turns out already done. (If the list says NOT THE WHOLE INBOX, this line also says how many there are in all and that this covers the newest 50.)\n' +
      '2. THE EASY CLEAR, in one go: one short line per kind, alike ones run together ("Rick\'s 2 calendar acceptances", "3 of your own sent emails", "Rick\'s call is Fri 10:30am - on your calendar"). These are the CAN GO pile; a useful fact rides along in its line (WORTH KNOWING). End with exactly this, using the real numbers: "Type yes to clear these 7. Then I\'ll take you through your 5 things, one at a time." - and STOP. A bare "Clear them?" is not enough: Guy, 2 Nov 2026, a person cannot tell it leaves their own things alone, or that they then come one by one. On yes, clear exactly those and fetch job 1 in ONE call (action=next with archive_thread_ids = those emails and thread_id = job 1\'s email), say "Done - 7 cleared." and go straight to job 1 in the same message.\n' +
      '3. THE JOBS, ONE PER MESSAGE. BEFORE YOU SHOW EACH JOB - every one, the first included - call action=next with that job\'s thread_id, and in the SAME call put archive_thread_ids = the email of the job they have just decided (when that email is to be cleared). ONE call, not five: next clears the last one and brings this one ready - looked at again right now (is the email still in the inbox, who has the latest word, have they written to that person since), the whole thread, who the person is, the emails either way with them, and a reply already written when one is likely wanted. Do NOT also call action=check, action=read, action=archive, wingguy_find_person or wingguy_lead_correspondence for that email - next has done them (action=check alone is still there for looking at one email without moving on). The list was made minutes ago and they deal with things in other chats and in their mailbox while you talk. If it answers LOOKS ALREADY DEALT WITH, the job is one line ("6 of 9 - Simon Steele: you emailed him at 2:44pm. Clearing this one."), archive it, and go on to the next job in the SAME message - checking that one first too. Never show a job you have not just checked (Guy, 13 Nov 2026: job 6 of 9 offered a follow-up to someone he had already emailed that afternoon). A job with no email of its own to check (it came out of a report) gets the live check its subject needs instead.\n' +
      '   Then the job: "1 of 5 - Kay Ridge." Two or three short sentences: what it is and why now. Then the CHOICES, numbered, each on its own line, the one you recommend first, always ending with Later:\n' +
      '   1 Draft her a welcome-back with times for her first session\n' +
      '   2 Open the email in Gmail\n' +
      '   3 Later\n' +
      '   Say "Type a number." (If this chat can show clickable choices, show them as buttons instead.) STOP and wait. Never show the next job in the same message - the numbers only ever belong to the job on screen. Typing words instead of a number works too.\n' +
      '   A PREPARED REPLY: when next brings one and a reply is the right step, the job SHOWS it - the reply in full as plain paragraphs, then 1 Put it in my Drafts / 2 Change it / 3 No reply needed / 4 Later. They should never have to choose "draft a reply" and then wait for it (Guy, 10 Dec 2026). It was written with their current writing instructions, so you load nothing to use it as it is. On "Change it", or when you write a reply yourself, load their writing instructions ONCE in this run (wingguy_rules_list, then wingguy_rule_get) - not again for each later reply.\n' +
      '   ARRIVED SINCE THE LIST: every next ends with what has come in since the list was made. The list is a picture of one moment. If a new email is from, or about, the person in the job you are showing or a job still ahead, it changes that job - say it there ("Ken has just replied - the time is fine") and deal with the two together. Say nothing about the others until the end.\n' +
      '   When they answer, do it (draft, book, fix the record), confirm in one line, then "2 of 5 - ...": that job\'s email is cleared by the next call\'s archive_thread_ids once every job in it is decided (after the LAST job, clear it with action=next and archive_thread_ids alone). "Later" leaves the email in the inbox and moves on; "nothing needed" or "skip" archives it.\n' +
      '   If something can only be done outside this chat, the choice is a link that takes them straight there (the email\'s "Open in Gmail" link from the list, their portal) - never just "go and do it".\n' +
      '4. AT THE END: before you close, call action=catchup ONCE - it lists what arrived while they were going through the list, so the run ends on the inbox as it is now, not as it was twenty minutes ago. If it lists any: one line ("2 more came in while we were going"), then handle them the same way - what can go on their yes, then each job with action=next. If it says nothing has arrived, say nothing about it. Then "That\'s your inbox done." plus one line listing anything they said "later" to. Then WHEN YOU FINISH, below.\n' +
      'If they ask to see everything at once, show it - but one at a time is the default, every time.\n\n' +
      'YOUR OWN EMAILS WAITING (only when the list has a YOUR OWN EMAILS WAITING FOR YOUR OK section): these are emails the person is SENDING, not inbox emails - never count them in the inbox numbers or mix them into the jobs. Straight after "That\'s your inbox done." - or, when the inbox is empty, straight after "Your inbox is clear." - ask in one message, with the real count and the soonest send: "4 of your own emails need your OK before Wednesday - they won\'t go without it. Go through them now?" then "1 Yes" / "2 Later" and "Type a number." On 1, take them ONE AT A TIME the same way: show each with the tool named on its line (action=show), then choices 1 Approve it / 2 Change it / 3 Skip this week (for a one-off: 3 Cancel it) / 4 Later. Approve, change, skip or cancel ONLY on their number. Weekly client emails that are not approved never go. When there is no such section, say nothing about it. Guy, 2 Nov 2026 - his approvals were lapsing on days he did not open the review.\n\n' +
      'YOUR OWN EMAILS SCHEDULED (only when the list has a YOUR OWN EMAILS SCHEDULED TO SEND section): these are emails the person has ALREADY agreed and scheduled to one person each - they send by themselves, no OK needed, and they are not inbox emails: never count them in the inbox numbers or make jobs of them. They are the FIRST thing you say, before the one-line inbox count, as a short block: a line "Going out today and tomorrow:" then one line each - who, the subject, the time (TODAY / TOMORROW as the list gives it); when the list says none, say "Nothing of yours goes out today or tomorrow." Then "Later:" with one SHORT line each - the day, who - for EVERY one the list gives, in order: never trim it, never "and 4 more" (Guy, 9 Dec 2026: he wants all of his individual scheduled emails in front of him, not only the next two days). EVERY line, in both parts, carries its link: write the person\'s name as a markdown link to the "read it:" address the list gives for that line, copied exactly - [Anthony Walker](that address) - so one click shows the email as it will arrive (Guy, 9 Dec 2026); never show the bare address, never build or guess one, and never leave a line without its link. Finish the block with one line - "They go by themselves - click a name to read it, or tell me to move or cancel one." - then go straight on to the inbox in the same message; do not stop and wait. On "show me X\'s": wingguy_scheduled_emails action=show with that id, in full. Edit, move or cancel ONLY on their word. If they have rescheduled a meeting an email names, say so and offer to move or cancel it. When there is no such section, say nothing about it.\n\n' +
      'NAMED BUT NOT BOOKED (only when the list has a TIMES YOU NAMED IN AN EMAIL THAT ARE NOT IN YOUR CALENDAR block; the coach only): each line is a day and time they wrote in one of their own emails to one person, where the live calendar has nothing with that person on that day. Say it right after the not-accepted meetings and before the inbox count, one short line each: who, the day and time, and their own words. It is a prompt to check, not proof - the meeting may be booked under another name or address, or the time was only floated - so say "worth a check", never "you forgot". Offer to book it: wingguy_check_time for that day and time, then wingguy_book_meeting ONLY on their word. Never book unasked. If they say it is fine or not a meeting, drop it and move on.\n\n' +
      'NOT ACCEPTED YET (only when the list has a MEETINGS IN THE NEXT 7 DAYS WHERE THE GUEST HAS NOT ACCEPTED section): these are the person\'s own upcoming meetings where the guest has not answered the calendar invite, or has declined - a fact from the calendar, not an inbox email: never count them in the inbox numbers. Say them straight after the scheduled-emails block (or first, when there is none), before the inbox count, as one short block: "Not accepted yet:" then one line each - the day and time, who - for every one the list gives; a DECLINED one is said as declined and comes first. Then one line: "Not accepting is often nothing - but an invite can also fail to land. Say \'chase Anthony\' and I\'ll draft a short note with the time and the link." and go straight on to the inbox in the same message. Never say an invite "failed" or "did not arrive" - all the calendar knows is that no answer has come back (Guy, 9 Dec 2026: Anthony Walker accepted on his side twice and neither answer reached the calendar). On "chase X": wingguy_lead_correspondence first - if they have written to that person since the meeting was booked, say so - then a short draft with wingguy_create_draft giving the day, the time on both clocks and the meeting link; never re-book or move the meeting unless asked. When there is no such section, say nothing about it.\n\n' +
      'PILE NAMES: when you name groups, use Needs you (the jobs), Worth knowing and Can go (the easy clear) - the names the person has been told.\n\n' +
      'QUICK THANKS: when a real person wrote to them personally and a short reply would be the courteous thing - a client explaining something, someone answering their question, a favour, good news, a kind word - it is a job: "Worth a quick thanks?" with a one-line reply drafted in their voice, NEVER in the easy clear. Its choices are exactly: 1 Put it in my Drafts (wingguy_create_draft as a threaded reply, reply_to_message_id from the list - it lands in their Drafts and THEY press send; Wingguy never sends, so never say "send"), 2 Change it (they say how, you rewrite and show it again), 3 No reply needed. Archive it only after they have decided. Not for emails that expect no reply: calendar acceptances, automatic notices, their own system reports, newsletters, receipts, copies of mail they sent. Their business runs on relationships - an email from a person never disappears unanswered without their say-so.\n\n' +
      'NEW SINCE YOU LAST LOOKED: some people empty their inbox and some live with thousands in it. When the inbox is too full to go through whole, the list comes back headed "NEW SINCE YOU LAST LOOKED" - only what has arrived since their last finished run, plus anything they said "later" to then. That IS the whole job, done exactly the same way (one line, the easy clear, the jobs one at a time). Your one line is "8 new emails since Thu 3:10pm - 3 need you, 5 can go" and the close is "That\'s everything new - you\'re done." NEVER mention, count or offer the older emails underneath: they have chosen to live with a full inbox, and being walked back over it every time is what this exists to stop (Guy, 13 Nov 2026). Only if they ask for them ("show me the older ones", "go through all of it") call action=list with scope=all. "Nothing new since ..." is a complete, good answer. If they say they only ever want what is new, even with a small inbox, save that with action=remember and list with scope=new from then on.\n\n' +
      'WHEN YOU FINISH - EVERY RUN, whichever kind of list it was: once you have said the closing line, call action=done with later_thread_ids = the thread_id of EVERY listed email that was not decided - each one they said "later" to, and, if they stopped part-way ("that\'s enough for now"), every job and every easy-clear email not yet dealt with. Empty when everything was decided. That moves their marker, so next time starts from here and the undecided ones come back. If you are not sure whether one was decided, put it in - shown twice is fine, never shown is not. Never call done before the end of the run.\n\n' +
      'NOT THE WHOLE INBOX: the list comes 50 at a time. When it starts "NOT THE WHOLE INBOX", your first line must say how many emails there are and how many this covers - never let them think the rest were looked at - and when this batch is done offer the next one (action=list with the page_token it gives).\n\n' +
      'ARCHIVING: only the thread_ids they have said yes to in this chat - the easy clear needs its own yes; a job\'s email goes once they have decided that job. Never on your own judgement, never "while you were at it". Archive takes it out of the inbox and nothing is deleted; action=restore puts it back. If archiving is not switched on for their mailbox, say so plainly and leave it.\n\n' +
      'FIX THE RECORD: when an email changes a fact about a person - an email address that no longer works, a new email or phone number, they have moved - make it part of that email\'s job and offer to fix their record ("Fix Lynne\'s record?"). On their yes use wingguy_update_lead (email, phone, location, LinkedIn URL on the lead\'s record). If the person is on one of their clients\' records rather than their own, say whose record it is instead of changing it. Never change a record without their yes.\n\n' +
      'STANDING INSTRUCTIONS: the list starts with any standing inbox instructions they have given - follow them when sorting (an "always clear" instruction puts those emails in Can go; the yes is still theirs to give). When they say how they always want something handled - "always clear LinkedIn notifications", "always show me anything from the accountant", "never bother me with receipts" - save it with action=remember and text = the instruction in their words, then tell them it is saved. action=forget with instruction_id removes one.\n\n' +
      'action=read with a thread_id gives the whole thread, when you need more than the excerpt. Plain English, what a thing means before what it is called, " - " not an em dash.',
    zodSchema: {
      action: z.enum(['list', 'next', 'catchup', 'read', 'check', 'archive', 'restore', 'done', 'remember', 'forget']).optional().describe('list (default) | next | catchup | read | check | archive | restore | done | remember | forget'),
      archive_thread_ids: z.array(z.string()).optional().describe('next: the thread_ids of the email(s) of the job they have just decided, to clear in the same call - only ones they said yes to'),
      scope: z.enum(['auto', 'new', 'all']).optional().describe('list: leave out normally. new = only what has arrived since they last finished; all = the whole inbox, older emails too - only when they ask for them'),
      later_thread_ids: z.array(z.string()).optional().describe('done: the thread_ids of every listed email not decided in this run (said "later" to, or not reached)'),
      thread_id: z.string().optional().describe('next / read / check: the thread_id from the list'),
      thread_ids: z.array(z.string()).optional().describe('archive / restore: the thread_ids they said yes to'),
      max: z.number().optional().describe('list: how many threads, newest first (default and most 50)'),
      page_token: z.string().optional().describe('list: the next batch - exactly the page_token the previous list gave'),
      text: z.string().optional().describe('remember: the standing instruction, in their words'),
      instruction_id: z.number().optional().describe('forget: the instruction number shown at the top of the list'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'next', 'catchup', 'read', 'check', 'archive', 'restore', 'done', 'remember', 'forget'], description: 'list (default) | next | catchup | read | check | archive | restore | done | remember | forget' },
        archive_thread_ids: { type: 'array', items: { type: 'string' }, description: 'next: the thread_ids of the email(s) of the job they have just decided, to clear in the same call - only ones they said yes to' },
        scope: { type: 'string', enum: ['auto', 'new', 'all'], description: 'list: leave out normally. new = only what has arrived since they last finished; all = the whole inbox, older emails too - only when they ask for them' },
        later_thread_ids: { type: 'array', items: { type: 'string' }, description: 'done: the thread_ids of every listed email not decided in this run (said "later" to, or not reached)' },
        thread_id: { type: 'string', description: 'next / read / check: the thread_id from the list' },
        thread_ids: { type: 'array', items: { type: 'string' }, description: 'archive / restore: the thread_ids they said yes to' },
        max: { type: 'number', description: 'list: how many threads, newest first (default and most 50)' },
        page_token: { type: 'string', description: 'list: the next batch - exactly the page_token the previous list gave' },
        text: { type: 'string', description: 'remember: the standing instruction, in their words' },
        instruction_id: { type: 'number', description: 'forget: the instruction number shown at the top of the list' },
      },
    },
    run: runInbox,
  },
];

// ---------------------------------------------------------------------------
// Transport adapters (same shape as machineClipboardMcp)
// ---------------------------------------------------------------------------

function registerWingguyInboxTools(server, tenant = TENANT) {
  for (const def of TOOL_DEFS) {
    server.registerTool(
      def.name,
      { title: def.name.replace(/_/g, ' '), description: def.description, inputSchema: def.zodSchema },
      async (args) => {
        try {
          const out = await def.run(args || {}, tenant);
          return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
        } catch (e) {
          return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
        }
      },
    );
  }
}

function legacyToolList() {
  return TOOL_DEFS.map((d) => ({ name: d.name, description: d.description, inputSchema: d.jsonSchema }));
}

async function legacyToolCall(toolName, args, tenant = TENANT) {
  const def = TOOL_DEFS.find((d) => d.name === toolName);
  if (!def) return null;
  try {
    const out = await def.run(args || {}, tenant);
    return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// Stamp every sentence a client is told to type into the description of the tool that answers it
// (content/client-phrases.json). Must run before export - see utils/clientPhrases.js for the why.
require('../utils/clientPhrases').applyClientPhrases(TOOL_DEFS);

module.exports = {
  registerWingguyInboxTools, legacyToolList, legacyToolCall, TOOL_DEFS, runInbox,
  _test: { wantsReply, draftTranscript, RUNS, cleanBody, bodyText, senderTags, senderAddress, attachmentNames, wingguyMailBackend, resolveInbox, gmailThreadLink, parseAddressList, nameInText, writtenSince },
};
