/**
 * The follow-up sweep for a client with NO email connected (LinkedIn only, 3 Dec 2026).
 *
 * Why this exists: Courtney Ives and Paul Faix connect LinkedIn but, by choice, never their email
 * (their clients send them confidential mail). The sweep used to refuse them outright - "No mailbox
 * connection on file" - so the overnight brief failed and emailed Guy every night, and they got no
 * morning list at all. Now:
 *   - a lead who replied on LinkedIn still surfaces as a reply owed
 *   - the mailbox is NEVER called - not even a read that would fail (a fallback mailbox setting
 *     once pointed at the owner's own inbox, so "try and fail" is not good enough)
 *   - the live sweep's text says LinkedIn only
 *   - a client WITH email is untouched: the mailbox is still read
 *
 * Run: node tests/wingguy-followups-linkedin-only.test.js
 */
const assert = require('assert');
const path = require('path');

delete process.env.MAIL_PROVIDER;

// --- stand-ins for the record, the calendar and recent calls, loaded before the sweep ---
const svc = (name) => path.join(__dirname, '..', 'services', name);
const pad = (n) => String(n).padStart(2, '0');
const liDate = (daysAgo) => { const d = new Date(Date.now() - daysAgo * 86400000); return `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${String(d.getUTCFullYear()).slice(2)}`; };

const LEAD = {
  id: 'recSAM',
  fields: {
    'First Name': 'Sam', 'Last Name': 'Lead', Email: 'sam@example.com', 'Date Connected': '2026-11-01',
    'LinkedIn Profile URL': 'https://www.linkedin.com/in/samlead',
    Notes: `=== LINKEDIN MESSAGES ===\n${liDate(2)} 9:10 AM - Sam Lead - Yes, keen to talk next week.\n${liDate(4)} 3:00 PM - Courtney Ives - Hi Sam, would a chat be useful?`,
  },
};
let coachRecord;
const fakeBase = () => ({ select: () => ({ all: async () => [{ id: LEAD.id, fields: LEAD.fields, get: (k) => LEAD.fields[k] }] }) });
require.cache[svc('clientService.js')] = { id: svc('clientService.js'), filename: svc('clientService.js'), loaded: true, exports: {
  getClientById: async () => coachRecord,
  getClientBase: () => fakeBase,
} };
require.cache[svc('wingguyCalendar.js')] = { id: svc('wingguyCalendar.js'), filename: svc('wingguyCalendar.js'), loaded: true, exports: {
  listEventsForCoach: async () => ({ ok: false, error: 'no calendar in this test' }),
} };
require.cache[svc('recentCalls.js')] = { id: svc('recentCalls.js'), filename: svc('recentCalls.js'), loaded: true, exports: {
  aftercallOn: () => false, recentCallsByLead: async () => new Map(),
} };

// The real mail module, with every mailbox call counted. hasMailbox stays real.
const mp = require('../services/mailProvider');
let mailboxCalls = 0;
for (const fn of ['listRecent', 'findMessages', 'getMessage', 'listInbox', 'threadMessages']) {
  mp[fn] = async () => { mailboxCalls++; return { ok: true, messages: [] }; };
}

const { computeFollowupSweep, runFollowupSweep } = require('../services/wingguyMailMcp');

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};

(async () => {
  console.log('\nLinkedIn-only client (no email connected)');

  await check('the sweep runs instead of refusing, and a LinkedIn reply surfaces as owed', async () => {
    coachRecord = { clientId: 'Courtney-Ives', clientName: 'Courtney Ives', airtableBaseId: 'appX', timezone: 'Australia/Brisbane', emailProvider: null, unipileAccountId: null };
    mailboxCalls = 0;
    const r = await computeFollowupSweep({ accepted_check: true }, 'Courtney-Ives');
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.linkedinOnly, true);
    const sam = r.surfaced.find((s) => s.lead.first === 'Sam');
    assert.ok(sam, `Sam should surface; got ${JSON.stringify(r.surfaced.map((s) => s.lead.first))}`);
    assert.strictEqual(sam.tier, 'reply');
  });

  await check('the mailbox is never called - not the window read, not the said-yes pass', async () => {
    assert.strictEqual(mailboxCalls, 0);
  });

  await check('a calendar-only client (Unipile account, Email Provider blank) is LinkedIn only too', async () => {
    coachRecord = { clientId: 'Courtney-Ives', clientName: 'Courtney Ives', airtableBaseId: 'appX', timezone: 'Australia/Brisbane', emailProvider: null, calendarProvider: 'unipile', unipileAccountId: 'acc_cal' };
    mailboxCalls = 0;
    const r = await computeFollowupSweep({ accepted_check: true }, 'Courtney-Ives');
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.linkedinOnly, true);
    assert.strictEqual(mailboxCalls, 0);
  });

  await check('the live sweep says LinkedIn only', async () => {
    const r = await runFollowupSweep({}, 'Courtney-Ives');
    assert.ok(!r.isError, r.text);
    assert.ok(/LinkedIn only/.test(r.text), r.text);
  });

  console.log('\nA client WITH email is unchanged');

  await check('the mailbox is still read and linkedinOnly is false', async () => {
    coachRecord = { clientId: 'Pat-Client', clientName: 'Pat Client', airtableBaseId: 'appX', timezone: 'Australia/Brisbane', emailProvider: 'unipile', unipileAccountId: 'acc_full' };
    mailboxCalls = 0;
    const r = await computeFollowupSweep({}, 'Pat-Client');
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.linkedinOnly, false);
    assert.ok(mailboxCalls >= 1, 'the window read happened');
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
