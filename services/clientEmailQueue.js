/**
 * Client email queue - Guy's emails to all his clients, sent by themselves.
 *
 * Guy, 4 Dec 2026. He was writing an email after most morning walks, keeping them as Gmail drafts
 * and scheduling them by hand: Gmail cannot show an order, the BCC list was typed each time (wrong
 * twice in one week), and a client who joined in February would have had nothing sent before then.
 * What he agreed instead:
 *
 *   - Wednesday and Saturday, 2pm Brisbane: every active client gets ONE email - the most important
 *     approved one they have not had (services/clientEmailPicker.js decides; no AI at send time).
 *   - It goes FROM GUY'S OWN MAILBOX, each client their own copy, so replies come to
 *     him and it lands in the main inbox. Not Mailgun - the weekly list email is the newsletter.
 *   - The emails are the files in content/client-emails. A file is only ever there because Guy said
 *     yes to its wording; nothing else can be sent.
 *   - It runs without him. He can put one next, hold one, or pull one out, until it goes.
 *
 * OFF until Guy starts it (state 'start' - the chat tool's start/stop). Even when started, the
 * server's send switch (SCHEDULED_SEND_ENABLED / CLIENT_TOUCH_SEND_ENABLED, off on staging) holds
 * everything: staging reads the same clients and the same mailbox, so it must never send to one.
 * The one thing that works anywhere is testSend - the slot's emails to GUY HIMSELF, nobody else.
 * CLIENT_EMAIL_QUEUE_TICK=off stops the tick altogether.
 *
 * Who has had what is the client touch record (client_touches, kind 'client-email', key = slug).
 * An older 'one-pager' touch with the same slug counts too - "You don't make 'em" went to sixteen
 * clients on 14 Nov 2026 and they must not get it twice.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { pickFor, planSlot, slotsLeft, KINDS, IMPORTANCE } = require('./clientEmailPicker');

const OWNER = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();
const CONTENT_DIR = path.join(__dirname, '..', 'content', 'client-emails');
const TZ = 'Australia/Brisbane';
const SLOT_WEEKDAYS = [2, 5]; // scheduledEmails.localParts: 0 = Monday, so Wednesday and Saturday
const SLOT_HOUR = 14;
const TICK_MS = 5 * 60 * 1000;
const TOUCH_KIND = 'client-email';
const DAY = 24 * 60 * 60 * 1000;
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// ---------------------------------------------------------------------------------------------
// The emails on file

/** `key: value` frontmatter, CRLF-safe. Returns {meta, body}. */
function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i < 1) continue;
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return { meta, body: m[2].trim() };
}

function toEmail(file, raw) {
  const { meta, body } = parseFrontmatter(raw);
  const slug = meta.slug || path.basename(file, '.md');
  const order = Number(meta.essential_order);
  return {
    slug,
    subject: meta.subject || slug,
    kind: meta.kind,
    importance: meta.importance || 'any-time',
    essentialOrder: Number.isFinite(order) && meta.essential_order !== '' && meta.essential_order != null ? order : null,
    approved: !!meta.approved,
    approvedOn: meta.approved || null,
    body,
  };
}

/** Every email on file. Problems (a bad kind, a missing subject) are returned, never thrown at send time. */
function loadEmails({ dir = CONTENT_DIR } = {}) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(); } catch (_) { return { emails: [], problems: [] }; }
  const emails = []; const problems = [];
  for (const f of files) {
    const e = toEmail(f, fs.readFileSync(path.join(dir, f), 'utf8'));
    const bad = [];
    if (!KINDS.includes(e.kind)) bad.push(`kind must be ${KINDS.join(' or ')}`);
    if (!IMPORTANCE.includes(e.importance)) bad.push(`importance must be one of ${IMPORTANCE.join(', ')}`);
    if (!e.body) bad.push('no body');
    if (e.importance === 'essential' && e.essentialOrder == null) bad.push('an essential needs essential_order');
    if (bad.length) { problems.push({ file: f, problems: bad }); continue; }
    emails.push(e);
  }
  return { emails, problems };
}

const WRAP = 'max-width:620px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#222';
const QUOTE = 'margin:16px 0;padding:10px 16px;border-left:3px solid #c9d6e3;background:#f5f8fb;color:#333';

/** One client's copy. No unsubscribe link, no email - the same rule as every other client email. */
const GREETING = 'Hi Network Builders,';

async function render({ email, name, unsubUrl }, deps = {}) {
  const toHtml = deps.markdownToHtml || require('./onePagerContent').markdownToHtml;
  const { absolutizeLinks } = require('./onePagerEmail');
  // Guy, 4 Dec 2026: "Hi Network Builders", not the first name - it makes them part of a group, and a
  // client who does not need this one knows why it came ("someone in the network does").
  let body = String(await toHtml(email.body));
  body = body.replace(/<blockquote>/g, `<blockquote style="${QUOTE}">`);
  const base = (process.env.SERIES_PUBLIC_BASE_URL || 'https://knowaguy.com.au').trim();
  const html = [
    `<div style="${WRAP}">`,
    `<p>${GREETING}</p>`,
    body,
    '<p>Cheers,<br>(I know a) Guy</p>',
    unsubUrl ? `<p style="margin-top:28px;font-size:12px;color:#777">Rather not get these emails? <a href="${unsubUrl}">Unsubscribe</a></p>` : '',
    '</div>',
  ].join('\n');
  return { subject: email.subject, html: absolutizeLinks(html, base) };
}

// ---------------------------------------------------------------------------------------------
// Store: the queue's order, the per-slot sends, the on/off switch

let pool; let schemaEnsured = false;
function getPool() {
  if (pool) return pool;
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, max: 2 });
  return pool;
}
function __setTestPool(fake) { pool = fake; schemaEnsured = !!fake; }

// Two first calls at once (the 5-minute tick and Guy asking in chat) both ran CREATE TABLE and Postgres
// refused the second with "duplicate key ... pg_type_typname_nsp_index" (staging, 4 Dec 2026). So the
// first caller creates and everyone else waits on the same promise; a failure is not remembered.
let schemaPromise = null;
function ensureSchema(client) {
  if (schemaEnsured) return Promise.resolve();
  if (!schemaPromise) {
    schemaPromise = createSchema(client).then(
      () => { schemaEnsured = true; },
      (e) => { schemaPromise = null; throw e; });
  }
  return schemaPromise;
}
async function createSchema(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS client_email_queue (
      slug TEXT PRIMARY KEY,
      position INT,
      held BOOLEAN NOT NULL DEFAULT false,
      next_up INT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS client_email_sends (
      id BIGSERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      slot_date TEXT NOT NULL,
      client_id TEXT NOT NULL,
      name TEXT,
      email TEXT NOT NULL,
      slug TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      message_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_at TIMESTAMPTZ,
      UNIQUE (tenant_id, slot_date, client_id)
    );
    CREATE TABLE IF NOT EXISTS client_email_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

async function q(sql, params = []) {
  const p = getPool();
  if (!p) throw new Error('no database (DATABASE_URL is not set)');
  const client = await p.connect();
  try { await ensureSchema(client); return (await client.query(sql, params)).rows; }
  finally { client.release(); }
}

async function getState(key) { const r = await q('SELECT value FROM client_email_state WHERE key = $1', [key]); return r[0] ? r[0].value : null; }
async function setState(key, value) {
  await q(`INSERT INTO client_email_state (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value]);
}

/** {order: slugs Guy has placed, held: Set, nextUp: slugs in the order he wants them}. */
async function getQueue() {
  const rows = await q('SELECT slug, position, held, next_up FROM client_email_queue');
  return {
    order: rows.filter((r) => r.position != null).sort((a, b) => a.position - b.position).map((r) => r.slug),
    held: new Set(rows.filter((r) => r.held).map((r) => r.slug)),
    nextUp: rows.filter((r) => r.next_up != null).sort((a, b) => a.next_up - b.next_up).map((r) => r.slug),
  };
}
async function upsert(slug, set, params) {
  await q(`INSERT INTO client_email_queue (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING`, [slug]);
  await q(`UPDATE client_email_queue SET ${set}, updated_at = now() WHERE slug = $1`, [slug, ...params]);
}
async function putNext(slug) {
  const r = await q('SELECT COALESCE(MAX(next_up), 0)::int AS n FROM client_email_queue');
  await upsert(slug, 'next_up = $2, held = false', [(r[0] ? r[0].n : 0) + 1]);
}
async function clearNext(slug) { await upsert(slug, 'next_up = NULL', []); }
async function hold(slug) { await upsert(slug, 'held = true, next_up = NULL', []); }
async function release(slug) { await upsert(slug, 'held = false', []); }
/** Put `slug` at place `n` (1 = first) among the any-time emails; the others keep their order around it. */
async function moveTo(slug, n, allSlugs) {
  const { order } = await getQueue();
  const line = [...order.filter((s) => allSlugs.includes(s)), ...allSlugs.filter((s) => !order.includes(s))].filter((s) => s !== slug);
  line.splice(Math.max(0, Math.min(line.length, n - 1)), 0, slug);
  for (let i = 0; i < line.length; i++) await upsert(line[i], 'position = $2', [i + 1]);
  return line;
}

// ---------------------------------------------------------------------------------------------
// Slots

function parts(ms) { return require('./scheduledEmails').localParts(ms, TZ); }
function slotAtMs(dateStr) { return require('./scheduledEmails').zonedToUtc(dateStr, SLOT_HOUR, 0, TZ); }

/** The slot that is open right now (its date), or null. Open from 2pm until midnight on a slot day. */
function openSlot(nowMs) {
  const p = parts(nowMs);
  return SLOT_WEEKDAYS.includes(p.weekday) && p.hour >= SLOT_HOUR ? p.dateStr : null;
}
/** The next slot still to come (today's counts until 2pm). */
function nextSlot(nowMs) {
  for (let i = 0; i < 8; i++) {
    const p = parts(nowMs + i * DAY);
    if (!SLOT_WEEKDAYS.includes(p.weekday)) continue;
    const at = slotAtMs(p.dateStr);
    if (at > nowMs) return { dateStr: p.dateStr, atMs: at, day: DAY_NAMES[p.weekday] };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Who is on the list, and what each has had

async function clientsWithHistory(tenantId, emails, deps = {}) {
  const audience = deps.audience || ((t) => require('./clientEdition').audience(t));
  const touches = deps.touchStore || require('./clientTouchStore');
  const kindOf = new Map(emails.map((e) => [e.slug, e.kind]));
  const { go, off } = await audience(tenantId);
  const clients = [];
  for (const p of go) {
    const [mine, older] = await Promise.all([
      touches.touchesFor(p.clientId, { kinds: [TOUCH_KIND], limit: 500 }),
      touches.keysHad(p.clientId, 'one-pager'),
    ]);
    const last = (mine || []).find((t) => kindOf.has(t.key)); // newest first
    clients.push({
      id: p.clientId, name: p.name, email: p.email,
      had: [...new Set([...(mine || []).map((t) => t.key), ...(older || [])])],
      lastKind: last ? kindOf.get(last.key) : null,
    });
  }
  return { clients, off: off || [] };
}

/** What would go at the next slot if nothing changed. Reads only. */
async function plan(tenantId = OWNER, deps = {}) {
  const { emails, problems } = (deps.loadEmails || loadEmails)();
  const [queue, people] = await Promise.all([getQueue(), clientsWithHistory(tenantId, emails, deps)]);
  const slot = planSlot({ emails, order: queue.order, nextUp: queue.nextUp, held: queue.held, clients: people.clients });
  return {
    emails, problems, queue, ...people, ...slot,
    slotsLeft: slotsLeft({ emails, held: queue.held, clients: people.clients }),
  };
}

// ---------------------------------------------------------------------------------------------
// Sending

function sendSwitchOn() { return require('./scheduledEmails').sendSwitchOn(); }

async function queueSlot(tenantId, slotDate, deps = {}) {
  const p = await plan(tenantId, deps);
  for (const pick of p.picks) {
    await q(`INSERT INTO client_email_sends (tenant_id, slot_date, client_id, name, email, slug, reason)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id, slot_date, client_id) DO NOTHING`,
      [tenantId, slotDate, pick.client.id, pick.client.name, pick.client.email, pick.email.slug, pick.reason]);
  }
  await setState(`queued:${slotDate}`, JSON.stringify({ off: p.off, nothing: p.nothing.map((c) => c.name), nextUp: p.queue.nextUp }));
  return p;
}

async function sendQueued(tenantId, slotDate, deps = {}) {
  const rows = await q("SELECT * FROM client_email_sends WHERE tenant_id = $1 AND slot_date = $2 AND status = 'queued' ORDER BY id LIMIT 40", [tenantId, slotDate]);
  if (!rows.length) return 0;
  const cs = deps.clientService || require('./clientService');
  const mp = deps.mailProvider || require('./mailProvider');
  const touches = deps.touchStore || require('./clientTouchStore');
  const unsubUrlFor = deps.unsubUrlFor || ((c) => require('./clientUnsubscribe').unsubscribeUrlFor(c));
  const { emails } = (deps.loadEmails || loadEmails)();
  const bySlug = new Map(emails.map((e) => [e.slug, e]));
  const { held } = await getQueue();
  const coach = await cs.getClientById(tenantId);
  for (const r of rows) {
    const skip = (why) => q("UPDATE client_email_sends SET status = 'skipped', error = $2 WHERE id = $1", [r.id, why]);
    try {
      const email = bySlug.get(r.slug);
      // Re-checked at the moment of sending: Guy may have held it, or the client paused, since 2pm.
      if (!email || !email.approved) { await skip('the email is no longer on file as approved'); continue; }
      if (held.has(r.slug)) { await skip('you put this email on hold'); continue; }
      const client = await cs.getClientById(r.client_id);
      if (!client || String(client.status || '').toLowerCase() !== 'active') { await skip('no longer an active client'); continue; }
      if (client.emailUnsubscribed) { await skip('unsubscribed'); continue; }
      const unsubUrl = unsubUrlFor(client) || '';
      if (!unsubUrl) { await skip('no unsubscribe link on their record'); continue; }
      const { subject, html } = await render({ email, name: client.clientFirstName || r.name, unsubUrl }, deps);
      const res = await mp.sendMessage(coach, { to: [{ email: r.email, name: r.name || undefined }], subject, html });
      if (!res || !res.ok) throw new Error((res && res.error) || 'send failed');
      await q("UPDATE client_email_sends SET status = 'sent', message_id = $2, sent_at = now() WHERE id = $1", [r.id, res.messageId || null]);
      try {
        await touches.record({ clientId: r.client_id, kind: TOUCH_KIND, key: r.slug, form: 'short', source: 'wingguy', recipient: r.email,
          reason: r.reason || null, meta: { slot: slotDate, subject, messageId: res.messageId || null } });
      } catch (e) { console.error(`[clientEmailQueue] touch not recorded for ${r.client_id}: ${e.message}`); }
    } catch (e) {
      await q("UPDATE client_email_sends SET status = 'failed', error = $2 WHERE id = $1", [r.id, String(e.message).slice(0, 300)]);
    }
  }
  return rows.length;
}

async function finishIfDone(tenantId, slotDate, deps = {}) {
  if (await getState(`done:${slotDate}`)) return false;
  const rows = await q('SELECT slug, name, status, error FROM client_email_sends WHERE tenant_id = $1 AND slot_date = $2', [tenantId, slotDate]);
  if (rows.some((r) => r.status === 'queued')) return false;
  await setState(`done:${slotDate}`, '1');
  let info = {}; try { info = JSON.parse((await getState(`queued:${slotDate}`)) || '{}'); } catch (_) { info = {}; }
  // An email Guy put next has now had its slot: back to the normal order for whoever joins later.
  for (const slug of info.nextUp || []) await clearNext(slug);
  const { emails } = (deps.loadEmails || loadEmails)();
  const subjectOf = (slug) => (emails.find((e) => e.slug === slug) || { subject: slug }).subject;
  const sent = rows.filter((r) => r.status === 'sent');
  const groups = new Map();
  for (const r of sent) groups.set(r.slug, [...(groups.get(r.slug) || []), r.name]);
  const lines = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
    .map(([slug, names]) => `- "${subjectOf(slug)}" - ${names.length === 1 ? names[0] : `${names.length} clients`}${names.length > 1 && names.length <= 4 ? ` (${names.join(', ')})` : ''}`);
  const trouble = rows.filter((r) => r.status === 'failed' || r.status === 'skipped').map((r) => `- ${r.name}: ${r.error || r.status}`);
  const text = [
    sent.length ? ['Went out from your mailbox:', ...lines].join('\n') : 'Nothing went out.',
    trouble.length ? ['Did not go:', ...trouble].join('\n') : '',
    (info.nothing || []).length ? `Nothing left to send to: ${info.nothing.join(', ')}.` : '',
    (info.off || []).length ? ['Left off:', ...info.off.map((o) => `- ${o.name} (${o.reason})`)].join('\n') : '',
  ].filter(Boolean).join('\n\n');
  const notify = deps.notify || ((t, s, b) => require('./listEditions').internals.notifyGuy(t, s, b));
  try { await notify(tenantId, `Client emails went out - ${sent.length} sent`, text); }
  catch (e) { console.error(`[clientEmailQueue] summary not sent: ${e.message}`); }
  return true;
}

/** Every five minutes. Does nothing until Guy has started the queue and a slot is open. */
async function tick(nowMs = Date.now(), tenantId = OWNER, deps = {}) {
  const slotDate = openSlot(nowMs);
  if (!slotDate) return 'no-slot';
  const start = await getState('start');
  if (!start) return 'not-started';
  if (slotDate < start) return 'before-start';
  if (!(deps.sendSwitchOn || sendSwitchOn)()) return 'switch-off';
  if (await getState(`done:${slotDate}`)) return 'done';
  if (!(await getState(`queued:${slotDate}`))) await queueSlot(tenantId, slotDate, deps);
  await sendQueued(tenantId, slotDate, deps);
  await finishIfDone(tenantId, slotDate, deps);
  return 'ran';
}

/**
 * The next slot's emails to GUY HIMSELF - one copy of each different email, marked with who would
 * get it. Records nothing, changes nothing, and never reaches a client, so it runs on any server.
 */
async function testSend(tenantId = OWNER, deps = {}) {
  const cs = deps.clientService || require('./clientService');
  const mp = deps.mailProvider || require('./mailProvider');
  const coach = await cs.getClientById(tenantId);
  const to = coach && String(coach.clientEmailAddress || '').trim();
  if (!to) return { ok: false, text: 'Your own email address is not on your client record, so there is nowhere to send the test.' };
  const p = await plan(tenantId, deps);
  if (!p.byEmail.length) return { ok: false, text: 'Nothing would go at the next slot, so there is nothing to test.' };
  const out = [];
  for (const g of p.byEmail) {
    const names = g.clients.map((c) => c.name);
    const who = names.length <= 3 ? names.join(', ') : `${names.length} clients`;
    const { subject, html } = await render({ email: g.email, name: g.clients[0].name, unsubUrl: 'https://knowaguy.com.au/series/unsubscribe?t=test' }, deps);
    const res = await mp.sendMessage(coach, { to: [{ email: to }], subject: `[TEST - would go to ${who}] ${subject}`, html });
    out.push(`- "${subject}" (${who}): ${res && res.ok ? 'sent to you' : `failed - ${(res && res.error) || 'unknown'}`}`);
  }
  return { ok: true, text: [`Test copies sent to ${to} only:`, ...out].join('\n') };
}

/** The first slot on or after `dateStr` (never one already past). */
function firstSlotFrom(dateStr, nowMs = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw new Error(`"${dateStr}" is not a date (use YYYY-MM-DD)`);
  const dayStart = require('./scheduledEmails').zonedToUtc(dateStr, 0, 0, TZ);
  return nextSlot(Math.max(nowMs, dayStart - 1000));
}

/**
 * Switch the queue on. With `from` it stays quiet until the first slot on or after that date, then
 * runs by itself - Guy, 5 Dec 2026: "can I say start emails now so I don't have to think about it
 * again", while three of his own Gmail-scheduled emails were still to go (the last on 16 Dec).
 */
async function start(nowMs = Date.now(), { from } = {}) {
  const next = from ? firstSlotFrom(from, nowMs) : nextSlot(nowMs);
  // A plain "start" (the page's button, or said in chat) while a later start date is already set must
  // not pull it forward - that would send alongside the very emails the date was set to wait for.
  const already = await getState('start');
  if (!from && already && already > next.dateStr) return firstSlotFrom(already, nowMs);
  await setState('start', next.dateStr);
  return next;
}
async function stop() { await setState('start', ''); }

/**
 * Tell the queue that these people have ALREADY had an email, sent by hand before the queue ran -
 * otherwise it would send it to them again. Matched to clients by email address; an address that
 * is no client's (the tracking Bcc, someone who has left) is returned, never guessed at.
 */
async function recordHad({ slug, sentAt, addresses }, deps = {}) {
  const { emails } = (deps.loadEmails || loadEmails)();
  const email = emails.find((e) => e.slug === slug);
  if (!email) throw new Error(`no email on file with the slug "${slug}"`);
  const when = new Date(sentAt);
  if (Number.isNaN(when.getTime())) throw new Error(`"${sentAt}" is not a date and time`);
  const cs = deps.clientService || require('./clientService');
  const touches = deps.touchStore || require('./clientTouchStore');
  const lower = (s) => String(s || '').trim().toLowerCase();
  const byAddress = new Map();
  for (const c of (await cs.getAllClients()) || []) if (lower(c.clientEmailAddress)) byAddress.set(lower(c.clientEmailAddress), c);
  const out = { slug, subject: email.subject, recorded: [], already: [], unknown: [], failed: [] };
  for (const address of [...new Set((addresses || []).map(lower).filter(Boolean))]) {
    const c = byAddress.get(address);
    if (!c) { out.unknown.push(address); continue; }
    const name = c.clientName || c.clientId;
    if (await touches.hasHad(c.clientId, TOUCH_KIND, slug)) { out.already.push(name); continue; }
    const r = await touches.record({ clientId: c.clientId, kind: TOUCH_KIND, key: slug, form: 'short', source: 'gmail', recipient: address,
      sentAt: when, reason: 'sent by hand from Gmail before the queue started', meta: { subject: email.subject } });
    (r && r.ok ? out.recorded : out.failed).push(name);
  }
  return out;
}

/** Everything the chat tool and the page show. */
async function overview(tenantId = OWNER, nowMs = Date.now(), deps = {}) {
  const [p, startOn, recent] = await Promise.all([
    plan(tenantId, deps), getState('start'),
    q(`SELECT slot_date, slug, status, COUNT(*)::int AS n FROM client_email_sends WHERE tenant_id = $1
       GROUP BY slot_date, slug, status ORDER BY slot_date DESC LIMIT 60`, [tenantId]),
  ]);
  // Started with a date still ahead: the next slot that really sends is that one, not this week's.
  let next = nextSlot(nowMs);
  const waiting = !!(startOn && next && startOn > next.dateStr);
  if (waiting) next = firstSlotFrom(startOn, nowMs);
  return { ...p, started: startOn || null, waiting, sendSwitchOn: (deps.sendSwitchOn || sendSwitchOn)(), next, recent };
}

/**
 * The same facts shaped for the portal page (routes/clientEmailRoutes.js): the next slot, the few
 * slots after it worked out by running the same rules forward, every email on file with how many
 * clients have had it, and what has gone. Reads only.
 */
async function forPage(tenantId = OWNER, nowMs = Date.now(), deps = {}) {
  const o = await overview(tenantId, nowMs, deps);
  const held = o.queue.held;
  const total = o.clients.length;
  const hadCount = (slug) => o.clients.filter((c) => c.had.includes(slug)).length;
  const card = (e) => ({
    slug: e.slug, subject: e.subject, kind: e.kind, importance: e.importance, essentialOrder: e.essentialOrder,
    approved: !!e.approved, held: held.has(e.slug), nextUp: o.queue.nextUp.includes(e.slug), had: hadCount(e.slug), of: total,
  });
  const group = (g) => ({ slug: g.email.slug, subject: g.email.subject, kind: g.email.kind, clients: g.clients.map((c) => c.name) });
  const rank = new Map(o.queue.order.map((slug, i) => [slug, i]));
  const place = (e) => (rank.has(e.slug) ? rank.get(e.slug) : 1e9);
  const ready = o.emails.filter((e) => e.approved);

  // The slots after the next one: the same rules, as if each slot went exactly as planned.
  const later = [];
  let people = o.clients.map((c) => ({ ...c, had: [...c.had] }));
  let slot = { picks: o.picks };
  let at = o.next ? o.next.atMs : nowMs;
  for (let i = 0; i < 4; i++) {
    const got = new Map(slot.picks.map((p) => [p.client.id, p.email]));
    people = people.map((c) => (got.has(c.id) ? { ...c, had: [...c.had, got.get(c.id).slug], lastKind: got.get(c.id).kind } : c));
    const when = nextSlot(at + 60 * 1000);
    if (!when) break;
    at = when.atMs;
    slot = planSlot({ emails: o.emails, order: o.queue.order, nextUp: [], held, clients: people });
    later.push({ date: when.dateStr, day: when.day, emails: slot.byEmail.map(group), nothing: slot.nothing.map((c) => c.name) });
  }

  const sentBy = new Map();
  for (const r of o.recent) {
    if (!sentBy.has(r.slot_date)) sentBy.set(r.slot_date, new Map());
    const m = sentBy.get(r.slot_date);
    const e = m.get(r.slug) || { slug: r.slug, subject: (o.emails.find((x) => x.slug === r.slug) || { subject: r.slug }).subject, sent: 0, notSent: 0 };
    if (r.status === 'sent') e.sent += r.n; else if (r.status !== 'queued') e.notSent += r.n;
    m.set(r.slug, e);
  }

  return {
    started: o.started, waiting: o.waiting, sendSwitchOn: o.sendSwitchOn,
    next: o.next ? { date: o.next.dateStr, day: o.next.day } : null,
    nextSlot: { emails: o.byEmail.map(group), nothing: o.nothing.map((c) => c.name), off: o.off.map((x) => ({ name: x.name, reason: x.reason })) },
    later,
    essentials: ready.filter((e) => e.importance === 'essential').sort((a, b) => a.essentialOrder - b.essentialOrder).map(card),
    anyTime: ready.filter((e) => e.importance === 'any-time').sort((a, b) => place(a) - place(b) || a.slug.localeCompare(b.slug)).map(card),
    news: ready.filter((e) => e.importance === 'news').map(card),
    notReady: o.emails.filter((e) => !e.approved).map(card),
    sent: [...sentBy.entries()].map(([date, m]) => ({ date, emails: [...m.values()] })),
    clients: total, slotsLeft: o.slotsLeft, weeksLeft: Math.floor(o.slotsLeft / 2),
    problems: o.problems,
  };
}

/** One email as a client would see it, for the page. */
async function preview(slug, deps = {}) {
  const { emails } = (deps.loadEmails || loadEmails)();
  const email = emails.find((e) => e.slug === slug);
  if (!email) return null;
  const { subject, html } = await render({ email, name: '', unsubUrl: 'https://knowaguy.com.au/series/unsubscribe?t=preview' }, deps);
  return { slug, subject, kind: email.kind, importance: email.importance, html };
}

let intervalHandle = null; let ticking = false;
function startClientEmailQueue() {
  if (String(process.env.CLIENT_EMAIL_QUEUE_TICK || 'on').trim().toLowerCase() === 'off') return;
  if (intervalHandle) return;
  const run = async () => {
    if (ticking) return;
    ticking = true;
    try { await tick(); } catch (e) { console.error(`[clientEmailQueue] tick failed: ${e.message}`); }
    finally { ticking = false; }
  };
  intervalHandle = setInterval(run, TICK_MS);
  setTimeout(run, 3 * 60 * 1000);
}

module.exports = {
  loadEmails, parseFrontmatter, render, plan, overview, forPage, preview, tick, testSend, start, stop, recordHad, firstSlotFrom,
  getQueue, putNext, clearNext, hold, release, moveTo, openSlot, nextSlot, pickFor,
  startClientEmailQueue, __setTestPool,
  OWNER, TOUCH_KIND, CONTENT_DIR, SLOT_HOUR, TZ,
};
