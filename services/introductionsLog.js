// services/introductionsLog.js
// Every client's introductions, both ways, read from their own mailbox (Guy, 10 Dec 2026).
//
// Why: David Gould built his own introductions tracker in Claude and on its first morning it found
// four introductions he had made but never recorded. Wingguy only ever recorded the ones GUY drafted
// through wingguy_create_draft, and only when one side was one of Guy's clients
// (services/wingguyIntroductions.js -> the Referrals table). So when Guy asked his Claude "who has
// David introduced to me?" it said nobody - David had introduced four people that fortnight.
//
// What this keeps, per tenant (every client, Guy included), in Postgres `wingguy_introductions`:
//   made     - the client introduced A to B (one email to the two of them)
//   received - someone (the introducer) introduced a person TO the client
//   skip     - a suggested pair the client said no to, so it is never suggested again
//
// Where they come from:
//   1. DRAFT   - wingguy_create_draft calls logDrafted: a two-person introduction draft is a `made`
//                row at status `drafted` straight away ("not sent yet").
//   2. MAILBOX - sweepIntroductions reads the mailbox (overnight with the follow-up brief, and on
//                demand from the tool when the last read is stale). An introduction the client SENT
//                - through Wingguy or written by hand in Gmail - becomes `made`; a drafted row is
//                moved to `made` once its sent copy shows up. An introduction someone sent TO the
//                client becomes `received`.
//   3. BY HAND - wingguy_introductions action=log, for ones made on LinkedIn, by phone or in person.
//
// Like Guy's own Referrals (31 Oct 2026): this records THAT two people were introduced, so a pair
// is never introduced twice. It never chases whether they met.

require('dotenv').config();
const { Pool } = require('pg');
const { isFreemailEmail } = require('./pendingLeadFilter');

// The same test Guy's own introduction log uses - one list of words, not two.
const INTRO_WORDS = /introduc|\bintro\b|meet each other|should meet|you two|want you to meet|connect you|put you in touch/i;
// A reply or a forward is part of somebody's conversation, not the introduction itself - the reply
// "Thanks for connecting us" comes FROM one of the two people and would read as them introducing.
const REPLY_OR_FORWARD = /^\s*(re|fw|fwd|aw|sv)\s*:/i;
// A calendar invite for an "Introduction call" is a meeting, not an introduction - and it comes from
// a robot address with both people on it, which would otherwise read as the robot introducing them.
const CALENDAR_SUBJECT = /^\s*(invitation|updated invitation|new event|accepted|declined|tentatively accepted|cancel+ed( event)?|event canceled)\b/i;
const ROBOT_SENDER = /(^|[._+-])(no-?reply|do-?not-?reply|notifications?|calendar(-notification)?|mailer-daemon|bounces?)([._+-]|@)/i;
// "Thanks for the introduction, David" sent to the new person with the introducer on cc is the
// client ANSWERING an introduction, not making one. On Guy's first read (10 Dec 2026) his "Great to
// meet you, Ivan" was recorded as Guy introducing Ivan Ang to David Gould - David had introduced Ivan.
const THANKS_FOR_INTRO = /thank(s| you)( so much| very much| again)? for (the |your |that |this |making the |such a )?(kind |warm |lovely |great |generous )?(e-?intro|intro\b|introduc|connection|connecting)/i;
const FIRST_SWEEP_DAYS = 120;   // the first read of a mailbox looks back this far
const LIVE_SWEEP_DAYS = 45;     // a sweep run from the chat never reads further back than this
const STALE_HOURS = 24;         // the chat re-reads the mailbox when the last read is older than this (overnight keeps it fresh)
const DRAFT_WAIT_DAYS = 21;     // a drafted row still unsent after this long is dropped from "in progress"

const lower = (v) => String(v || '').trim().toLowerCase();
const day = (iso) => String(iso || '').slice(0, 10);
const domainOf = (e) => String(e || '').split('@')[1] || '';

/** A readable name for a party: the display name, else the address's local part tidied. */
function displayName(p) {
  const n = String((p && p.name) || '').replace(/["']/g, '').trim();
  if (n && !n.includes('@')) return n;
  const local = String((p && p.email) || '').split('@')[0] || '';
  return local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim() || String((p && p.email) || '');
}

/** The key that makes one introduction one row: kind + who, order-free for a pair. */
function pairKey(kind, a, b) {
  const id = (p) => lower((p && p.email) || (p && p.name));
  if (kind === 'received') return `received:${id(a)}>${id(b)}`;
  return `${kind}:${[id(a), id(b)].sort().join('|')}`;
}

// ---------------------------------------------------------------------------------------------
// Pure parts (tests/introductions-log.test.js)

/**
 * Is this mailbox message an introduction? Returns null, or
 *   { kind: 'made', a: {email,name}, b: {email,name}, ... }       - the client introduced a to b
 *   { kind: 'received', introducer: {email,name}, person: {email,name}, ... } - introducer introduced person to the client
 * msg is a mailProvider.listRecent message (fromEmail, toEmails, ccEmails, parties, subject, snippet).
 */
function detectFromMessage(msg, selfEmails) {
  if (!msg) return null;
  const subject = String(msg.subject || '');
  if (REPLY_OR_FORWARD.test(subject) || CALENDAR_SUBJECT.test(subject)) return null;
  if (ROBOT_SENDER.test(String(msg.fromEmail || ''))) return null;
  if (!INTRO_WORDS.test(`${subject}\n${msg.snippet || ''}`)) return null;
  if (THANKS_FOR_INTRO.test(`${subject}\n${msg.snippet || ''}`)) return null;
  const self = selfEmails || new Set();
  const names = new Map((msg.parties || []).map((p) => [lower(p.email), p.name || null]));
  const person = (email) => {
    const given = String(names.get(lower(email)) || '').trim();
    return { email: lower(email), name: displayName({ email, name: given }), named: /\S\s+\S/.test(given) && !given.includes('@') };
  };
  const from = lower(msg.fromEmail);
  const recipients = [...new Set([...(msg.toEmails || []), ...(msg.ccEmails || [])].map(lower).filter(Boolean))];
  const sameCompany = (x, y) => domainOf(x) === domainOf(y) && !isFreemailEmail(x);

  if (self.has(from)) {
    // The client wrote it: exactly two other people on it, not two colleagues from one company.
    const others = recipients.filter((e) => !self.has(e));
    if (others.length !== 2) return null;
    if (sameCompany(others[0], others[1])) return null;
    return { kind: 'made', a: person(others[0]), b: person(others[1]), subject, threadId: msg.threadId || null, date: msg.date || null, messageId: msg.id || null };
  }

  // Someone else wrote it: the client is on it, and so is exactly ONE other person (not the sender).
  if (!from || !recipients.some((e) => self.has(e))) return null;
  const others = recipients.filter((e) => !self.has(e) && e !== from);
  if (others.length !== 1) return null;
  // A colleague copying in their own colleague is a handover, not an introduction.
  if (sameCompany(from, others[0])) return null;
  return { kind: 'received', introducer: person(from), person: person(others[0]), subject, threadId: msg.threadId || null, date: msg.date || null, messageId: msg.id || null };
}

/**
 * The introductions in a batch of messages, one per thread (the earliest message that reads as an
 * introduction - later ones in the thread are replies to it).
 */
function introductionsIn(messages, selfEmails) {
  const byThread = new Map();
  const sorted = [...(messages || [])].sort((x, y) => new Date(x.date || 0) - new Date(y.date || 0));
  for (const m of sorted) {
    const key = m.threadId || m.id;
    if (byThread.has(key)) continue;
    const found = detectFromMessage(m, selfEmails);
    if (found) byThread.set(key, found);
  }
  return [...byThread.values()];
}

/**
 * Strike the echoes of an introduction already known. Once two people have been introduced - by the
 * client, or one of them introducing the other TO the client - a later email among the same people
 * is the conversation carrying on, not a second introduction: the new person writing back with the
 * introducer on cc ("Dave Abbot introduced David Gould to you", when David had introduced Dave), or
 * the client's own first note to them. `found` is introductionsIn's output (oldest first);
 * `existingRows` is what the store already holds. The same introduction seen again passes through -
 * the store keeps one row for it.
 */
function strikeEchoes(found, existingRows) {
  const known = [...(existingRows || [])];
  const kept = [];
  for (const f of found || []) {
    const x = f.kind === 'made' ? f.a : f.introducer;
    const y = f.kind === 'made' ? f.b : f.person;
    const hit = pairCovered(known.filter((r) => r.kind !== 'skip'), x, y);
    const sameIntro = hit && hit.kind === f.kind
      && (f.kind === 'made' || samePerson({ email: hit.introducer_email, name: hit.introducer_name }, f.introducer.email, f.introducer.name));
    if (hit && !sameIntro) continue;
    kept.push(f);
    known.push(f.kind === 'made'
      ? { kind: 'made', status: 'made', a_name: f.a.name, a_email: f.a.email, b_name: f.b.name, b_email: f.b.email }
      : { kind: 'received', status: 'made', introducer_name: f.introducer.name, introducer_email: f.introducer.email, a_name: f.person.name, a_email: f.person.email });
  }
  return kept;
}

/**
 * Is a draft (To + Cc, with names) a two-person introduction? Same rules as Guy's own log, minus the
 * "one of them must be a client" part - for a client, anyone they introduce counts.
 * Returns null or { a, b }.
 */
function detectDraft({ recipients, subject, text, selfEmails, repliedTo }) {
  const self = selfEmails || new Set();
  const seen = new Set();
  const parties = [];
  for (const r of recipients || []) {
    const email = lower(r && r.email);
    if (!email || seen.has(email) || self.has(email)) continue;
    seen.add(email);
    parties.push({ email, name: displayName({ email, name: r && r.name }) });
  }
  if (parties.length !== 2) return null;
  if (repliedTo) {
    const onIt = new Set(String([repliedTo.from, repliedTo.to, repliedTo.cc].filter(Boolean).join(' '))
      .toLowerCase().match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || []);
    if (parties.every((p) => onIt.has(p.email))) return null;
  }
  if (domainOf(parties[0].email) === domainOf(parties[1].email) && !isFreemailEmail(parties[0].email)) return null;
  if (!INTRO_WORDS.test(`${subject || ''}\n${text || ''}`)) return null;
  return { a: parties[0], b: parties[1] };
}

/** Does a row involve this person (a name fragment or an email)? */
function rowMentions(row, who) {
  const q = lower(who);
  if (!q) return true;
  const hay = [row.a_name, row.a_email, row.b_name, row.b_email, row.introducer_name, row.introducer_email].map(lower);
  if (q.includes('@')) return hay.includes(q);
  return hay.some((h) => h && h.includes(q));
}

/**
 * One person on a row matches one side of a candidate pair: the same address, or the same full name
 * (or the same first two words - "Amanda Karpeles BA LLB" is "Amanda Karpeles"). A person has several
 * addresses, so two different addresses under one name are still one person. A first name alone
 * never matches a full name - David Gray is not David Gould.
 */
function samePerson(p, email, name) {
  const pe = lower(p.email); const e = lower(email);
  if (pe && e && pe === e) return true;
  const words = (v) => lower(v).replace(/[^\p{L}\p{M}' -]/gu, ' ').split(/\s+/).filter(Boolean);
  const pn = words(p.name); const n = words(name);
  if (!pn.length || !n.length) return false;
  if (pn.join(' ') === n.join(' ')) return true;
  return pn.length > 1 && n.length > 1 && pn[0] === n[0] && pn[1] === n[1];
}

/**
 * Have these two already been introduced (or turned down as a pair)? x and y are { email, name }.
 * A made row (drafted or sent) or a skip row covers the pair either way round; a received row
 * covers it when one of them introduced the other to the client.
 */
function pairCovered(rows, x, y) {
  for (const r of rows || []) {
    if (r.status === 'dropped') continue; // a draft never sent - the pair is open again
    if (r.kind === 'made' || r.kind === 'skip') {
      const A = { email: r.a_email, name: r.a_name }; const B = { email: r.b_email, name: r.b_name };
      if ((samePerson(A, x.email, x.name) && samePerson(B, y.email, y.name))
        || (samePerson(A, y.email, y.name) && samePerson(B, x.email, x.name))) return r;
    } else if (r.kind === 'received') {
      const I = { email: r.introducer_email, name: r.introducer_name }; const P = { email: r.a_email, name: r.a_name };
      if ((samePerson(I, x.email, x.name) && samePerson(P, y.email, y.name))
        || (samePerson(I, y.email, y.name) && samePerson(P, x.email, x.name))) return r;
    }
  }
  return null;
}

const rowDay = (r) => (r.introduced_on ? String(r.introduced_on instanceof Date ? r.introduced_on.toISOString() : r.introduced_on).slice(0, 10) : '?');

/**
 * Everything on record between the client and ONE person, for the dossier a meeting is prepped from
 * (Guy, 10 Dec 2026: "prep me for today's meetings" showed only the introductions in that person's
 * recent emails - it missed Neville and Ivan for David Gould because they were older than the emails
 * it reads). who = { name, emails: [] }. Returns
 *   { youIntroducedThemTo: [{name,date}], theyIntroducedToYou: [{name,date}], introducedToYouBy: [{name,date}], drafted: [{name,date}] }
 */
function forPerson(rows, who) {
  const emails = (who.emails || []).map(lower).filter(Boolean);
  const is = (name, email) => (email && emails.includes(lower(email))) || samePerson({ name, email: null }, null, who.name);
  const out = { youIntroducedThemTo: [], theyIntroducedToYou: [], introducedToYouBy: [], drafted: [] };
  for (const r of rows || []) {
    if (r.kind === 'skip' || r.status === 'dropped') continue;
    if (r.kind === 'made') {
      const other = is(r.a_name, r.a_email) ? r.b_name : is(r.b_name, r.b_email) ? r.a_name : null;
      if (!other) continue;
      (r.status === 'drafted' ? out.drafted : out.youIntroducedThemTo).push({ name: other, date: rowDay(r) });
    } else if (r.kind === 'received') {
      if (is(r.introducer_name, r.introducer_email)) out.theyIntroducedToYou.push({ name: r.a_name, date: rowDay(r) });
      else if (is(r.a_name, r.a_email)) out.introducedToYouBy.push({ name: r.introducer_name, date: rowDay(r) });
    }
  }
  return out;
}

/** The dossier block for forPerson's answer - [] when there is nothing, so nothing is printed. */
function personBlock(found, firstName) {
  const f = found || {};
  const n = (f.youIntroducedThemTo || []).length + (f.theyIntroducedToYou || []).length + (f.introducedToYouBy || []).length + (f.drafted || []).length;
  if (!n) return [];
  const who = firstName || 'them';
  const list = (arr) => arr.map((x) => `${x.name} (${x.date})`).join(', ');
  const lines = [`\nINTRODUCTIONS (the full record, from the human's own email and what they logged - not just recent messages. When prepping a meeting, relay this: who is owed a thank-you, who to ask after, and who NOT to introduce again):`];
  if (f.introducedToYouBy.length) lines.push(`- ${who} was introduced to you by: ${list(f.introducedToYouBy)}`);
  if (f.theyIntroducedToYou.length) lines.push(`- ${who} has introduced to you (${f.theyIntroducedToYou.length}): ${list(f.theyIntroducedToYou)}`);
  if (f.youIntroducedThemTo.length) lines.push(`- You have introduced ${who} to (${f.youIntroducedThemTo.length}): ${list(f.youIntroducedThemTo)}`);
  if (f.drafted.length) lines.push(`- Drafted, not sent yet - an introduction of ${who} to: ${list(f.drafted)}`);
  return lines;
}

/** One line per row, newest first, for the chat. */
function formatRow(r) {
  const when = r.introduced_on ? String(r.introduced_on instanceof Date ? r.introduced_on.toISOString() : r.introduced_on).slice(0, 10) : '?';
  const how = r.source === 'mailbox' ? 'found in your email' : r.source === 'draft' ? 'drafted through Wingguy' : 'logged by hand';
  if (r.kind === 'received') {
    return `- ${when}: ${r.introducer_name} introduced ${r.a_name} to you${r.subject ? ` ("${r.subject}")` : ''} - ${how}`;
  }
  if (r.kind === 'skip') return `- ${when}: you passed on introducing ${r.a_name} and ${r.b_name}${r.note ? ` (${r.note})` : ''}`;
  const state = r.status === 'drafted' ? ' - drafted, not sent yet' : '';
  return `- ${when}: you introduced ${r.a_name} and ${r.b_name}${r.subject ? ` ("${r.subject}")` : ''} - ${how}${state}`;
}

// ---------------------------------------------------------------------------------------------
// Store

let pool;
function getPool() {
  if (pool) return pool;
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
  return pool;
}
/** Test seam. */
function _setPool(fake) { pool = fake; schemaReady = false; }

let schemaReady = false;
async function query(sql, params) {
  const p = getPool();
  if (!p) throw new Error('DATABASE_URL not set');
  const c = await p.connect();
  try {
    if (!schemaReady) {
      await c.query(`
        CREATE TABLE IF NOT EXISTS wingguy_introductions (
          id BIGSERIAL PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('made','received','skip')),
          pair_key TEXT NOT NULL,
          a_name TEXT, a_email TEXT,
          b_name TEXT, b_email TEXT,
          introducer_name TEXT, introducer_email TEXT,
          subject TEXT,
          thread_id TEXT,
          introduced_on DATE NOT NULL DEFAULT CURRENT_DATE,
          status TEXT NOT NULL DEFAULT 'made' CHECK (status IN ('drafted','made','dropped')),
          source TEXT NOT NULL DEFAULT 'mailbox',
          note TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (tenant_id, pair_key)
        );
      `);
      await c.query(`
        CREATE TABLE IF NOT EXISTS wingguy_introductions_sweeps (
          tenant_id TEXT PRIMARY KEY,
          last_run_at TIMESTAMPTZ NOT NULL,
          last_result TEXT
        );
      `);
      // backfilled_at (10 Dec 2026): the first read from the CHAT is kept short (45 days), so it
      // must not count as the full first read - the overnight pass still owes the long look back.
      await c.query(`ALTER TABLE wingguy_introductions_sweeps ADD COLUMN IF NOT EXISTS backfilled_at TIMESTAMPTZ;`);
      schemaReady = true;
    }
    return await c.query(sql, params);
  } finally { c.release(); }
}

/**
 * Write one introduction. An existing row for the same pair is kept - except that a `drafted` row
 * becomes `made` when the sent email turns up, dated the day it went. Returns { row, created, promoted }.
 */
async function upsert(tenant, rec) {
  const key = rec.kind === 'received' ? pairKey('received', rec.introducer, rec.person) : pairKey(rec.kind, rec.a, rec.b);
  const existing = await query('SELECT * FROM wingguy_introductions WHERE tenant_id = $1 AND pair_key = $2', [tenant, key]);
  const row = existing.rows[0];
  if (row) {
    if (rec.kind === 'made' && rec.status === 'made' && row.status !== 'made') {
      const upd = await query(
        `UPDATE wingguy_introductions SET status = 'made', introduced_on = $2, thread_id = COALESCE(thread_id, $3), subject = COALESCE(subject, $4), updated_at = now() WHERE id = $1 RETURNING *`,
        [row.id, day(rec.date) || day(new Date().toISOString()), rec.threadId || null, rec.subject || null],
      );
      return { row: upd.rows[0], created: false, promoted: true };
    }
    if (rec.kind === 'made' && rec.status === 'drafted' && row.status === 'dropped') {
      const upd = await query(`UPDATE wingguy_introductions SET status = 'drafted', created_at = now(), updated_at = now() WHERE id = $1 RETURNING *`, [row.id]);
      return { row: upd.rows[0], created: true, promoted: false };
    }
    return { row, created: false, promoted: false };
  }
  const a = rec.kind === 'received' ? rec.person : rec.a;
  const b = rec.kind === 'received' ? null : rec.b;
  const ins = await query(
    `INSERT INTO wingguy_introductions
       (tenant_id, kind, pair_key, a_name, a_email, b_name, b_email, introducer_name, introducer_email, subject, thread_id, introduced_on, status, source, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (tenant_id, pair_key) DO NOTHING RETURNING *`,
    [tenant, rec.kind, key,
      a ? a.name : null, a && a.email ? lower(a.email) : null,
      b ? b.name : null, b && b.email ? lower(b.email) : null,
      rec.introducer ? rec.introducer.name : null, rec.introducer && rec.introducer.email ? lower(rec.introducer.email) : null,
      rec.subject || null, rec.threadId || null,
      day(rec.date) || day(new Date().toISOString()),
      rec.status || 'made', rec.source || 'mailbox', rec.note || null],
  );
  return { row: ins.rows[0] || null, created: !!ins.rows[0], promoted: false };
}

async function listRows(tenant) {
  const r = await query('SELECT * FROM wingguy_introductions WHERE tenant_id = $1 ORDER BY introduced_on DESC, id DESC', [tenant]);
  return r.rows;
}

async function lastSweep(tenant) {
  const r = await query('SELECT last_run_at FROM wingguy_introductions_sweeps WHERE tenant_id = $1', [tenant]);
  return r.rows[0] ? new Date(r.rows[0].last_run_at) : null;
}

async function isBackfilled(tenant) {
  const r = await query('SELECT backfilled_at FROM wingguy_introductions_sweeps WHERE tenant_id = $1', [tenant]);
  return !!(r.rows[0] && r.rows[0].backfilled_at);
}

/**
 * Forget what the mailbox reads found (never what was drafted, logged by hand or turned down) and
 * the read stamps, so the next sweep starts again from scratch. For re-reading after the rules for
 * what counts as an introduction change.
 */
async function resetMailboxRows(tenant) {
  const del = await query(`DELETE FROM wingguy_introductions WHERE tenant_id = $1 AND source = 'mailbox' RETURNING id`, [tenant]);
  await query('DELETE FROM wingguy_introductions_sweeps WHERE tenant_id = $1', [tenant]);
  return del.rowCount || 0;
}

/** The day an email went, on the client's own calendar - a 7am Brisbane email is not "yesterday". */
function localDay(iso, timeZone) {
  if (!iso) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  } catch (_) { return day(iso); }
}

/** Real names for people the email header did not name ("tomsmith0611@..." -> "Tom Smith"), from the contacts warehouse. */
async function fillNames(tenant, found) {
  const people = [];
  for (const f of found) for (const k of ['a', 'b', 'introducer', 'person']) if (f[k] && !f[k].named && f[k].email) people.push(f[k]);
  if (!people.length) return;
  try {
    const r = await query(
      `SELECT DISTINCT ON (lower(email)) lower(email) AS email, name FROM wingguy_contacts
        WHERE coach_client_id = $1 AND lower(email) = ANY($2) AND name ~ '\\S\\s+\\S'
        ORDER BY lower(email), ('lead' = ANY(sources)) DESC`,
      [tenant, [...new Set(people.map((x) => x.email))]],
    );
    const byEmail = new Map(r.rows.map((row) => [row.email, row.name]));
    for (const x of people) if (byEmail.has(x.email)) x.name = String(byEmail.get(x.email)).trim();
  } catch (e) { console.warn(`[introductionsLog] name lookup failed (names from the email kept): ${e.message}`); }
}

// ---------------------------------------------------------------------------------------------
// 1. DRAFT - called by wingguy_create_draft for every tenant. Returns a line for the tool's reply,
// or '' when the draft is not an introduction. Never throws.

async function logDrafted({ tenant, recipients, subject, text, selfEmails, repliedTo, threadId }) {
  try {
    const found = detectDraft({ recipients, subject, text, selfEmails, repliedTo });
    if (!found) return '';
    const res = await upsert(tenant, {
      kind: 'made', a: found.a, b: found.b, subject: String(subject || '').trim() || null, threadId,
      status: 'drafted', source: 'draft',
    });
    if (!res.row) return '';
    if (!res.created) {
      return res.row.status === 'made'
        ? `Note: you already introduced ${res.row.a_name} and ${res.row.b_name} on ${day(res.row.introduced_on instanceof Date ? res.row.introduced_on.toISOString() : res.row.introduced_on)}.\n`
        : '';
    }
    return `Introduction recorded: ${found.a.name} and ${found.b.name} (marked as made once it is sent).\n`;
  } catch (e) {
    console.warn(`[introductionsLog] draft log failed (non-fatal): ${e.message}`);
    return '';
  }
}

// ---------------------------------------------------------------------------------------------
// 2. MAILBOX - read the mailbox since the last read and record every introduction in it.

async function sweepIntroductions(tenant, { days, maxMessages = 3000, backfill = false } = {}) {
  const out = { read: 0, made: 0, received: 0, sentDrafts: 0, dropped: 0, skipped: null };
  const clientService = require('./clientService');
  const mailProvider = require('./mailProvider');
  const { coachOwnEmails } = require('../utils/coachOwnEmails');
  const coach = await clientService.getClientById(tenant);
  if (!coach || !mailProvider.hasMailbox(coach)) { out.skipped = 'no mailbox connected'; return out; }
  const self = coachOwnEmails(coach);

  const last = await lastSweep(tenant);
  // backfill = the overnight pass: it owes the long first look back until it has done one, even
  // when a short read from the chat got there first.
  const owesBackfill = backfill && !(await isBackfilled(tenant));
  const lookback = days || (owesBackfill || !last ? FIRST_SWEEP_DAYS : null);
  // Overlap the last read by a day: a message dated before the read can arrive after it.
  const afterMs = lookback ? Date.now() - lookback * 86400000 : last.getTime() - 86400000;
  const listed = await mailProvider.listRecent(coach, { after: Math.floor(afterMs / 1000), max: maxMessages });
  if (!listed.ok) throw new Error(`mailbox read failed: ${listed.error}`);
  out.read = listed.messages.length;

  const found = strikeEchoes(introductionsIn(listed.messages, self), await listRows(tenant));
  await fillNames(tenant, found);
  for (const f of found) {
    f.date = localDay(f.date, coach.timezone);
    const res = await upsert(tenant, f.kind === 'made'
      ? { kind: 'made', a: f.a, b: f.b, subject: f.subject, threadId: f.threadId, date: f.date, status: 'made', source: 'mailbox' }
      : { kind: 'received', introducer: f.introducer, person: f.person, subject: f.subject, threadId: f.threadId, date: f.date, status: 'made', source: 'mailbox' });
    if (res.promoted) out.sentDrafts++;
    else if (res.created) out[f.kind]++;
  }

  // A draft never sent stops counting as "in progress" - the pair can be suggested again.
  const dropped = await query(
    `UPDATE wingguy_introductions SET status = 'dropped', note = COALESCE(note || ' - ', '') || 'drafted but never sent', updated_at = now()
     WHERE tenant_id = $1 AND status = 'drafted' AND created_at < now() - ($2::int * interval '1 day') RETURNING id`,
    [tenant, DRAFT_WAIT_DAYS],
  );
  out.dropped = dropped.rowCount || 0;

  await query(
    `INSERT INTO wingguy_introductions_sweeps (tenant_id, last_run_at, last_result, backfilled_at) VALUES ($1, now(), $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET last_run_at = now(), last_result = EXCLUDED.last_result,
       backfilled_at = COALESCE(wingguy_introductions_sweeps.backfilled_at, EXCLUDED.backfilled_at)`,
    [tenant, JSON.stringify(out), lookback === FIRST_SWEEP_DAYS ? new Date() : null],
  );
  return out;
}

/** Re-read the mailbox when the last read is stale - the chat path, kept short. Never throws. */
async function sweepIfStale(tenant) {
  try {
    const last = await lastSweep(tenant);
    if (last && Date.now() - last.getTime() < STALE_HOURS * 3600000) return { fresh: true };
    return await sweepIntroductions(tenant, { days: last ? undefined : LIVE_SWEEP_DAYS, maxMessages: 1000 });
  } catch (e) {
    console.warn(`[introductionsLog] live sweep failed (non-fatal): ${e.message}`);
    return { error: e.message };
  }
}

// ---------------------------------------------------------------------------------------------
// 3. BY HAND, and the reads the tool serves

async function logByHand(tenant, { kind = 'made', a, b, introducer, person, date, note, how }) {
  if (kind === 'received') {
    if (!introducer || !person) throw new Error('a received introduction needs introducer and person');
    return upsert(tenant, { kind, introducer, person, date, source: 'by hand', note: how ? `${how}${note ? ` - ${note}` : ''}` : note });
  }
  if (!a || !b) throw new Error('an introduction needs both people');
  return upsert(tenant, { kind, a, b, date, status: 'made', source: 'by hand', note: how ? `${how}${note ? ` - ${note}` : ''}` : note });
}

module.exports = {
  INTRO_WORDS,
  FIRST_SWEEP_DAYS,
  STALE_HOURS,
  displayName,
  pairKey,
  detectFromMessage,
  introductionsIn,
  strikeEchoes,
  forPerson,
  personBlock,
  localDay,
  resetMailboxRows,
  detectDraft,
  rowMentions,
  samePerson,
  pairCovered,
  formatRow,
  upsert,
  listRows,
  lastSweep,
  logDrafted,
  sweepIntroductions,
  sweepIfStale,
  logByHand,
  _setPool,
};
