/**
 * Tests for the contacts warehouse - step 1 of the lookup (2026-09-13).
 *
 * Covers the pure pieces (normalise, rank, lead -> contacts, ingest shaping) and the two MCP
 * runners against a stubbed store. No network, no database.
 *
 * Run: node tests/wingguy-contacts.test.js
 */
const assert = require('assert');
const { normaliseContact, rankMatches, cleanEmail, mergeContacts } = require('../services/contactsStore');
const { leadToContacts, messageToContacts, nameFromEmail, withTimeout, sweepMailbox, mailTimeoutFor, isWeeklyRetryNight, backfillSlices } = require('../services/contactsSweep');
const { mailParties } = require('../services/mailProvider');
const { shapeContact, firstPhone } = require('../routes/contactsIngestRoutes');
const { runFindPerson, runContactsStatus, TOOL_DEFS, groupByPerson } = require('../services/wingguyContactsMcp');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };
const acheck = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

(async () => {
  console.log('normaliseContact():');
  check('lowercases + keys on the email', () => {
    const c = normaliseContact({ email: ' Bob.Carter@Acme.com ', first_name: 'Bob', last_name: 'Carter', source: 'lead' });
    assert.strictEqual(c.email, 'bob.carter@acme.com');
    assert.strictEqual(c.contactKey, 'bob.carter@acme.com');
    assert.strictEqual(c.name, 'Bob Carter');
    assert.deepStrictEqual(c.sources, ['lead']);
  });
  check('a lead with no email keys on the record id', () => {
    const c = normaliseContact({ lead_record_id: 'rec123', name: 'No Mail' });
    assert.strictEqual(c.email, null);
    assert.strictEqual(c.contactKey, 'lead:rec123');
  });
  check('a name alone is not a contact', () => assert.strictEqual(normaliseContact({ name: 'Nobody' }), null));
  check('a junk email with no lead id is not a contact', () => assert.strictEqual(normaliseContact({ email: 'not an email' }), null));
  check('linkedin url becomes the canonical slug', () => {
    const c = normaliseContact({ email: 'a@b.co', linkedin_url: 'https://www.linkedin.com/in/Bob-Carter-123/' });
    assert.strictEqual(c.linkedinSlug, 'bob-carter-123');
  });
  check('source slugs are cleaned, deduped, keep the ingest: prefix', () => {
    const c = normaliseContact({ email: 'a@b.co', sources: ['ingest:Google Contacts', 'lead', 'lead'] });
    assert.deepStrictEqual(c.sources, ['ingest:googlecontacts', 'lead']);
  });
  check('phone kept verbatim (it is for a human to dial, not a match key)', () => {
    assert.strictEqual(normaliseContact({ email: 'a@b.co', phone: '  +61 412 345 678 ' }).phone, '+61 412 345 678');
    assert.strictEqual(normaliseContact({ email: 'a@b.co' }).phone, null);
  });
  check('bad last_seen_at is dropped, good one parsed', () => {
    assert.strictEqual(normaliseContact({ email: 'a@b.co', last_seen_at: 'nope' }).lastSeenAt, null);
    assert.ok(normaliseContact({ email: 'a@b.co', last_seen_at: '2026-09-01T00:00:00Z' }).lastSeenAt instanceof Date);
  });

  console.log('\nmergeContacts() - Postgres refuses the same conflict key twice in one batch:');
  const N = (o) => normaliseContact(o);
  check('one key appears exactly once', () => {
    const m = mergeContacts([N({ email: 'a@b.co', source: 'comms-log' }), N({ email: 'A@B.co', source: 'comms-log-people' })]);
    assert.strictEqual(m.length, 1);
    assert.deepStrictEqual(m[0].sources, ['comms-log', 'comms-log-people']);
  });
  check('later non-null values win, earlier ones survive a null', () => {
    const m = mergeContacts([
      N({ email: 'a@b.co', name: 'A Person', company: 'Acme', source: 'lead' }),
      N({ email: 'a@b.co', phone: '0412 000 111', source: 'comms-log' }),
    ]);
    assert.strictEqual(m[0].company, 'Acme');
    assert.strictEqual(m[0].name, 'A Person');
    assert.strictEqual(m[0].phone, '0412 000 111');
  });
  check('freshest sighting carries the evidence', () => {
    const m = mergeContacts([
      N({ email: 'a@b.co', last_seen_at: '2026-08-01', evidence: 'older', source: 'x' }),
      N({ email: 'a@b.co', last_seen_at: '2026-09-01', evidence: 'newer', source: 'y' }),
      N({ email: 'a@b.co', last_seen_at: '2026-07-01', evidence: 'oldest', source: 'z' }),
    ]);
    assert.strictEqual(m[0].evidence, 'newer');
    assert.strictEqual(m[0].lastSeenAt.toISOString().slice(0, 10), '2026-09-01');
  });
  check('an undated row never displaces a dated one, but fills an empty evidence', () => {
    const m = mergeContacts([
      N({ email: 'a@b.co', last_seen_at: '2026-09-01', evidence: 'dated', source: 'x' }),
      N({ email: 'a@b.co', evidence: 'undated', source: 'y' }),
    ]);
    assert.strictEqual(m[0].evidence, 'dated');
    const m2 = mergeContacts([N({ email: 'a@b.co', source: 'x' }), N({ email: 'a@b.co', evidence: 'undated', source: 'y' })]);
    assert.strictEqual(m2[0].evidence, 'undated');
  });
  check('two leads sharing one address collapse to a single row', () => {
    const m = mergeContacts([
      N({ email: 'shared@co.com', lead_record_id: 'rec1', name: 'First Person', source: 'lead' }),
      N({ email: 'shared@co.com', lead_record_id: 'rec2', name: 'Second Person', source: 'lead' }),
    ]);
    assert.strictEqual(m.length, 1);
    assert.strictEqual(m[0].leadRecordId, 'rec2');
  });
  check('distinct people are left alone', () => {
    assert.strictEqual(mergeContacts([N({ email: 'a@b.co' }), N({ email: 'c@d.co' }), N({ lead_record_id: 'recX' })]).length, 3);
  });

  console.log('\nrankMatches():');
  const rows = [
    { email: 'robert@x.com', name: 'Robert Bobbins', last_seen_at: '2026-09-01' },
    { email: 'bob.carter@acme.com', name: 'Bob Carter', last_seen_at: '2026-08-01' },
    { email: 'bob@old.com', name: 'Bob Carter', last_seen_at: '2026-09-10' },
    { email: null, name: 'Bobby Tables', last_seen_at: null },
  ];
  check('exact email wins outright', () => {
    assert.strictEqual(rankMatches(rows, 'bob.carter@acme.com')[0].email, 'bob.carter@acme.com');
  });
  check('exact name ties broken by freshest evidence', () => {
    const r = rankMatches(rows, 'bob carter');
    assert.strictEqual(r[0].email, 'bob@old.com');
    assert.strictEqual(r[1].email, 'bob.carter@acme.com');
  });
  check('name-starts-with beats a mid-name hit', () => {
    const r = rankMatches(rows, 'bob');
    assert.ok(['bob@old.com', 'bob.carter@acme.com', null].includes(r[0].email));
    assert.strictEqual(r[r.length - 1].email, 'robert@x.com');
  });

  console.log('\nleadToContacts():');
  check('primary + each alt, shared identity, alt tagged', () => {
    const cs = leadToContacts({ id: 'recA', fields: {
      'First Name': 'Alix', 'Last Name': 'Simpson', Email: 'alix@gmail.com', 'Alt Emails': 'alix.simpson@absorb.com\nALIX@GMAIL.COM',
      'Company Name': 'Absorb', 'LinkedIn Profile URL': 'https://linkedin.com/in/alix-simpson', 'Date Connected': '2026-08-20',
    } });
    assert.strictEqual(cs.length, 2);
    assert.strictEqual(cs[0].email, 'alix@gmail.com'); assert.strictEqual(cs[0].source, 'lead');
    assert.strictEqual(cs[1].email, 'alix.simpson@absorb.com'); assert.strictEqual(cs[1].source, 'lead-alt');
    assert.strictEqual(cs[1].company, 'Absorb'); assert.strictEqual(cs[1].lead_record_id, 'recA');
    assert.strictEqual(cs[0].linkedin_slug, 'alix-simpson');
    assert.strictEqual(cs[0].evidence, 'connected 20 Aug 2026');
  });
  check('no connection date = no evidence text (the source label already says "lead record")', () => {
    assert.strictEqual(leadToContacts({ id: 'recC', fields: { Email: 'c@d.co' } })[0].evidence, '');
  });
  check('the lead Phone field is carried onto every address of that lead', () => {
    const cs = leadToContacts({ id: 'recP', fields: { Email: 'p@q.co', 'Alt Emails': 'p2@q.co', Phone: '0412 999 888' } });
    assert.deepStrictEqual(cs.map((c) => c.phone), ['0412 999 888', '0412 999 888']);
  });

  console.log('\ngroupByPerson():');
  check('primary + alt rows of one lead fold into one person, primary first', () => {
    const g = groupByPerson([
      { email: 'alix.n@gmail.com', name: 'Alix Simpson', lead_record_id: 'recA', sources: ['lead-alt'] },
      { email: 'alix@absorb.com', name: 'Alix Simpson', lead_record_id: 'recA', sources: ['lead'] },
      { email: 'other@x.com', name: 'Other Person', lead_record_id: 'recB', sources: ['lead'] },
    ]);
    assert.strictEqual(g.length, 2);
    assert.deepStrictEqual(g[0].emails, ['alix@absorb.com', 'alix.n@gmail.com']);
    assert.deepStrictEqual(g[0].sources.sort(), ['lead', 'lead-alt']);
  });
  check('rows without a lead id never fold together', () => {
    const g = groupByPerson([
      { email: 'a@x.com', name: 'Same Name', sources: ['comms-log'] },
      { email: 'b@x.com', name: 'Same Name', sources: ['comms-log'] },
    ]);
    assert.strictEqual(g.length, 2);
  });
  check('no email at all still yields one lead-keyed row', () => {
    const cs = leadToContacts({ id: 'recB', fields: { 'First Name': 'No', 'Last Name': 'Mail' } });
    assert.strictEqual(cs.length, 1);
    assert.strictEqual(normaliseContact(cs[0]).contactKey, 'lead:recB');
  });

  console.log('\nmailParties() - names the flat fields throw away:');
  check('from/to/cc keep their name and role, deduped', () => {
    const p = mailParties({
      from: [{ email: 'Bob@Acme.com', name: 'Bob Carter' }],
      to: [{ email: 'guy@x.com' }, { email: 'bob@acme.com', name: 'dupe' }],
      cc: [{ email: 'sue@y.com', name: 'Sue Lee' }],
    });
    assert.deepStrictEqual(p, [
      { email: 'bob@acme.com', name: 'Bob Carter', role: 'from' },
      { email: 'guy@x.com', name: null, role: 'to' },
      { email: 'sue@y.com', name: 'Sue Lee', role: 'cc' },
    ]);
  });

  console.log('\nnameFromEmail() - a readable name when the provider gave none:');
  check('two or three dotted tokens become a name', () => {
    assert.strictEqual(nameFromEmail('bob.carter@acme.com'), 'Bob Carter');
    assert.strictEqual(nameFromEmail('mary_jane_watson@x.com'), 'Mary Jane Watson');
  });
  check('a single handle is NOT a name', () => {
    assert.strictEqual(nameFromEmail('bcarter@acme.com'), '');
    assert.strictEqual(nameFromEmail('info@acme.com'), '');
  });
  check('machine-ish locals are refused', () => {
    assert.strictEqual(nameFromEmail('a.b.c.d.e@x.com'), '');
    // digits are dropped, leaving one token - and a lone token is a handle, not a name
    assert.strictEqual(nameFromEmail('bob.1234@x.com'), '');
  });

  console.log('\nmessageToContacts() - direction is the useful part:');
  const SELF = new Set(['guy@wingguy.com']);
  const ctx = { isSelf: (e) => SELF.has(e), isJunk: () => false };
  check('outbound: everyone else is someone the coach wrote to', () => {
    const cs = messageToContacts({
      fromEmail: 'guy@wingguy.com', date: '2026-09-03T00:00:00Z',
      parties: mailParties({ from: [{ email: 'guy@wingguy.com' }], to: [{ email: 'bob@acme.com', name: 'Bob Carter' }], cc: [{ email: 'sue@y.com' }] }),
    }, ctx);
    assert.strictEqual(cs.length, 2);
    assert.ok(cs.every((c) => c.source === 'mail-to'), JSON.stringify(cs));
    assert.strictEqual(cs[0].name, 'Bob Carter');
    // en-AU renders September as "Sept", so match the stem rather than the exact abbreviation
    assert.ok(/you emailed them 3 Sept? 2026/.test(cs[0].evidence), cs[0].evidence);
  });
  check('inbound: the sender wrote to them, others merely shared the thread', () => {
    const cs = messageToContacts({
      fromEmail: 'bob@acme.com', date: '2026-09-04T00:00:00Z',
      parties: mailParties({ from: [{ email: 'bob@acme.com' }], to: [{ email: 'guy@wingguy.com' }, { email: 'sue@y.com' }] }),
    }, ctx);
    assert.deepStrictEqual(cs.map((c) => c.source), ['mail-from', 'mail-thread']);
    assert.ok(/they emailed you/.test(cs[0].evidence));
    assert.ok(/on a thread with you/.test(cs[1].evidence));
  });
  check('the coach is never filed as their own contact', () => {
    const cs = messageToContacts({
      fromEmail: 'bob@acme.com', date: '2026-09-04T00:00:00Z',
      parties: mailParties({ from: [{ email: 'bob@acme.com' }], to: [{ email: 'guy@wingguy.com' }] }),
    }, ctx);
    assert.deepStrictEqual(cs.map((c) => c.email), ['bob@acme.com']);
  });
  check('junk addresses are dropped', () => {
    const cs = messageToContacts({
      fromEmail: 'noreply@service.com', date: '2026-09-04T00:00:00Z',
      parties: mailParties({ from: [{ email: 'noreply@service.com' }], to: [{ email: 'guy@wingguy.com' }] }),
    }, { isSelf: (e) => SELF.has(e), isJunk: (e) => e.startsWith('noreply@') });
    assert.strictEqual(cs.length, 0);
  });
  check('a message with no parties yields nothing', () => {
    assert.deepStrictEqual(messageToContacts({ fromEmail: 'a@b.co' }, ctx), []);
  });

  console.log('\nsweepMailbox() guards:');
  await acheck('no mailbox = skipped, not an error', async () => {
    const r = await sweepMailbox({ clientId: 'T1' }, { mailProvider: { hasMailbox: () => false } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, 'no mailbox connected');
  });
  await acheck('a hung provider is bounded, not fatal', async () => {
    const r = await sweepMailbox({ clientId: 'T1' }, {
      timeoutMs: 40,
      mailProvider: { hasMailbox: () => true, listRecent: () => new Promise(() => {}) },
    });
    assert.strictEqual(r.ok, false);
    assert.ok(/timed out/.test(r.error), r.error);
  });
  check('the FIRST read of a year of mail gets the long fuse', () => {
    assert.strictEqual(mailTimeoutFor({ backfill: true }), 600000);
    assert.strictEqual(mailTimeoutFor({ full: true }), 600000);
  });
  check('JULIAN: already failed and never worked = fail fast, not ten minutes every night', () => {
    assert.strictEqual(mailTimeoutFor({ backfill: true, triedAndFailed: true }), 120000);
  });
  check('ALEX: once a week a never-worked backfill gets the long fuse back, or it can never succeed', () => {
    assert.strictEqual(mailTimeoutFor({ backfill: true, triedAndFailed: true, weeklyRetry: true }), 600000);
    // the weekly night changes nothing for a healthy nightly read
    assert.strictEqual(mailTimeoutFor({ weeklyRetry: true }), 120000);
  });
  check('the weekly retry night is Sunday in Brisbane, not UTC', () => {
    // 2026-10-25 is a Sunday. 14:00 UTC Saturday is already Sunday 00:00 in Brisbane (UTC+10).
    assert.strictEqual(isWeeklyRetryNight(new Date('2026-10-24T14:00:00Z')), true);
    assert.strictEqual(isWeeklyRetryNight(new Date('2026-10-25T13:59:00Z')), true);
    assert.strictEqual(isWeeklyRetryNight(new Date('2026-10-25T14:00:00Z')), false); // Monday in Brisbane
    assert.strictEqual(isWeeklyRetryNight(new Date('2026-10-21T12:00:00Z')), false);
  });
  check('a nightly incremental keeps the tight bound', () => {
    assert.strictEqual(mailTimeoutFor({}), 120000);
  });
  check('an explicit override always wins', () => {
    assert.strictEqual(mailTimeoutFor({ backfill: true, override: 50 }), 50);
  });
  await acheck('a backfill gets minutes, not the nightly seconds - it must not be thrown away', async () => {
    // No prior sweep => backfill. A read that takes longer than the NIGHTLY bound must survive.
    let askedAfter = null;
    const r = await sweepMailbox({ clientId: 'T1' }, {
      mailProvider: {
        hasMailbox: () => true,
        listRecent: async (_c, o) => { if (askedAfter === null) askedAfter = o.after; await new Promise((res) => setTimeout(res, 60)); return { ok: true, messages: [] }; },
      },
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.mode, 'backfill');
    // and its first (oldest) slice starts a year back, not a day
    const daysBack = (Date.now() / 1000 - askedAfter) / 86400;
    assert.ok(daysBack > 360 && daysBack < 370, `asked for ${Math.round(daysBack)} days`);
  });
  check('a backfill is cut into slices, oldest first, the last one open-ended', () => {
    const from = new Date('2025-10-27T00:00:00Z'); const until = new Date('2026-10-27T00:00:00Z');
    const sl = backfillSlices(from, until, 30);
    assert.strictEqual(sl.length, 13);
    assert.strictEqual(sl[0].from.toISOString(), from.toISOString());
    for (let i = 1; i < sl.length; i++) assert.strictEqual(sl[i].from.getTime(), sl[i - 1].to.getTime());
    assert.strictEqual(sl[sl.length - 1].to, null);
    assert.strictEqual(backfillSlices(until, until, 30).length, 1); // empty window still reads once
  });

  // An in-memory sweeps row + warehouse, so the save-as-you-go behaviour is visible.
  const fakeStore = (state = {}) => {
    const st = { stamps: [], filed: 0, state: { lastRunAt: null, lastErrorAt: null, lastError: null, resumeFrom: null, ...state } };
    st.sweepState = async () => st.state;
    st.upsertContacts = async (_t, c) => { st.filed += c.length; return { ok: true }; };
    st.recordSweep = async (_t, _s, o) => { st.stamps.push(o); return { ok: true }; };
    return st;
  };
  const oneMsg = { ok: true, messages: [{ fromEmail: 'them@x.co', parties: [{ email: 'them@x.co', role: 'from' }], date: '2026-01-01T00:00:00Z' }] };

  await acheck('ALEX: a backfill that runs out of time KEEPS what it filed and bookmarks where to resume', async () => {
    const store = fakeStore();
    let calls = 0;
    const r = await sweepMailbox({ clientId: 'T1' }, {
      store, timeoutMs: 150,
      mailProvider: {
        hasMailbox: () => true,
        // three slices come back, the fourth hangs past tonight's budget
        listRecent: async () => { calls++; if (calls > 3) return new Promise(() => {}); return oneMsg; },
      },
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(/^3\/\d+$/.test(r.slices), r.slices);
    assert.ok(/timed out/.test(r.partialError), r.partialError);
    assert.strictEqual(store.filed, 3);
    assert.strictEqual(store.stamps.length, 3);
    const last = store.stamps[2];
    assert.ok(last.resumeFrom instanceof Date, 'bookmark set');
    // last_run_at is a real success time, so the staleness alert sees a working feed
    assert.ok(Date.now() - last.at.getTime() < 5000);
  });

  await acheck('the next night carries on from the bookmark, as a backfill, and clears it when done', async () => {
    const bookmark = new Date(Date.now() - 45 * 24 * 3600 * 1000);
    const store = fakeStore({ lastRunAt: new Date(), resumeFrom: bookmark });
    const asked = [];
    const r = await sweepMailbox({ clientId: 'T1' }, {
      store,
      mailProvider: { hasMailbox: () => true, listRecent: async (_c, o) => { asked.push(o); return oneMsg; } },
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.mode, 'backfill');
    // starts a day before the bookmark (the usual slack), not a year back and not from last_run_at
    assert.strictEqual(asked[0].after, Math.floor((bookmark.getTime() - 24 * 3600 * 1000) / 1000));
    assert.strictEqual(asked[asked.length - 1].before, undefined);
    assert.strictEqual(store.stamps[store.stamps.length - 1].resumeFrom, null);
  });

  await acheck('a nightly incremental is still ONE read and leaves no bookmark', async () => {
    const store = fakeStore({ lastRunAt: new Date(Date.now() - 24 * 3600 * 1000) });
    const asked = [];
    const r = await sweepMailbox({ clientId: 'T1' }, {
      store,
      mailProvider: { hasMailbox: () => true, listRecent: async (_c, o) => { asked.push(o); return oneMsg; } },
    });
    assert.strictEqual(r.mode, 'incremental');
    assert.strictEqual(asked.length, 1);
    assert.strictEqual(asked[0].before, undefined);
    assert.strictEqual(store.stamps[0].resumeFrom, null);
  });

  await acheck('withTimeout passes a fast result straight through', async () => {
    assert.strictEqual(await withTimeout(Promise.resolve('done'), 1000, 'x'), 'done');
  });

  console.log('\nshapeContact() (ingest door) - the plain dialect:');
  check('plain keys map across and the source is tagged', () => {
    const [c] = shapeContact({ email: 'X@Y.com', given_name: 'Guy', surname: 'Wilson', company_name: 'IKAG', job_title: 'Founder', source: 'Google Contacts' }, 'feed');
    assert.strictEqual(c.first_name, 'Guy'); assert.strictEqual(c.last_name, 'Wilson');
    assert.strictEqual(c.company, 'IKAG'); assert.strictEqual(c.headline, 'Founder');
    assert.strictEqual(c.email, 'x@y.com');
    assert.strictEqual(c.source, 'ingest:googlecontacts');
  });
  check('missing source falls back to the batch default', () => {
    assert.strictEqual(shapeContact({ email: 'a@b.co' }, 'zapier')[0].source, 'ingest:zapier');
  });
  check('non-object yields nothing', () => assert.deepStrictEqual(shapeContact('junk', 'feed'), []));
  check('no email yields nothing - there is nothing to file it under', () => {
    assert.deepStrictEqual(shapeContact({ names: [{ givenName: 'Phone', familyName: 'Only' }], phoneNumbers: [{ value: '0412 1' }] }, 'feed'), []);
  });

  console.log('\nshapeContact() - the Google People dialect Make actually sends:');
  const GOOGLE = {
    resourceName: 'people/c123',
    names: [{ givenName: 'Bob', familyName: 'Carter', displayName: 'Bob Carter' }],
    emailAddresses: [{ value: 'Bob@Acme.com', type: 'work' }, { value: 'bob.personal@gmail.com', type: 'home' }],
    phoneNumbers: [{ value: '+61 412 345 678', type: 'mobile' }],
    organizations: [{ name: 'Acme Pty Ltd', title: 'Head of Sales' }],
    addresses: [{ formattedValue: 'Sydney NSW', city: 'Sydney' }],
    urls: [{ value: 'https://acme.com' }, { value: 'https://www.linkedin.com/in/bob-carter' }],
  };
  check('nested names, organisation, address and phone all come across', () => {
    const [c] = shapeContact(GOOGLE, 'googlecontacts');
    assert.strictEqual(c.first_name, 'Bob');
    assert.strictEqual(c.last_name, 'Carter');
    assert.strictEqual(c.name, 'Bob Carter');
    assert.strictEqual(c.company, 'Acme Pty Ltd');
    assert.strictEqual(c.headline, 'Head of Sales');
    assert.strictEqual(c.location, 'Sydney NSW');
    assert.strictEqual(c.phone, '+61 412 345 678');
  });
  check('LinkedIn is found among the other urls, not the first one', () => {
    assert.strictEqual(shapeContact(GOOGLE, 'g')[0].linkedin_url, 'https://www.linkedin.com/in/bob-carter');
  });
  check('two addresses become two rows sharing one identity', () => {
    const rows = shapeContact(GOOGLE, 'g');
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows.map((r) => r.email), ['bob@acme.com', 'bob.personal@gmail.com']);
    assert.ok(rows.every((r) => r.name === 'Bob Carter' && r.company === 'Acme Pty Ltd'));
  });
  check('a duplicate address is not filed twice', () => {
    const rows = shapeContact({ email: 'a@b.co', emailAddresses: [{ value: 'A@B.co' }] }, 'g');
    assert.strictEqual(rows.length, 1);
  });

  console.log('\nfirstPhone() - every array shape Google, Make and Unipile use:');
  check('plain string phone', () => assert.strictEqual(firstPhone({ phone: ' 0412 345 678 ' }), '0412 345 678'));
  check("Google's phoneNumbers[{value}]", () => assert.strictEqual(firstPhone({ phoneNumbers: [{ value: '07 1111 2222' }] }), '07 1111 2222'));
  check('array of {number} - first usable wins', () => {
    assert.strictEqual(firstPhone({ phone_numbers: [{ number: '', type: 'work' }, { number: '+61 412 345 678', type: 'mobile' }] }), '+61 412 345 678');
  });
  check('array of bare strings', () => assert.strictEqual(firstPhone({ phones: ['07 5555 1234'] }), '07 5555 1234'));
  check('nothing usable = empty', () => assert.strictEqual(firstPhone({ phone_numbers: [] }), ''));

  console.log('\nrunFindPerson() against a stubbed store:');
  const stub = (rowsOut, status) => ({
    findPeople: async (tenant, q) => { stub.lastTenant = tenant; stub.lastQuery = q; return rowsOut; },
    tenantStatus: async () => status,
  });
  await acheck('empty query is an error', async () => {
    const r = await runFindPerson({ query: '  ' }, 'T1', { store: stub([]) });
    assert.ok(r.isError);
  });
  await acheck('tenant is passed through untouched (never from args)', async () => {
    const s = stub([]);
    await runFindPerson({ query: 'bob', tenant: 'Evil' }, 'Rick-Wong', { store: s });
    assert.strictEqual(stub.lastTenant, 'Rick-Wong');
  });
  await acheck('one match reads as "use this address"', async () => {
    const r = await runFindPerson({ query: 'bob' }, 'T1', { store: stub([
      { email: 'bob@acme.com', name: 'Bob Carter', company: 'Acme', sources: ['lead'], evidence: 'lead record - connected 3 Sep 2026', lead_record_id: 'rec1' },
    ]) });
    assert.ok(/Found one match/.test(r.text), r.text);
    assert.ok(/Use bob@acme.com/.test(r.text), r.text);
    assert.ok(/lead record/.test(r.text) && /rec1/.test(r.text), r.text);
  });
  await acheck('one person with two addresses is ONE match, primary used, alt shown as "also"', async () => {
    const r = await runFindPerson({ query: 'alix' }, 'T1', { store: stub([
      { email: 'alix@absorb.com', name: 'Alix Simpson', lead_record_id: 'recA', sources: ['lead'] },
      { email: 'alix.n@gmail.com', name: 'Alix Simpson', lead_record_id: 'recA', sources: ['lead-alt'] },
    ]) });
    assert.ok(/Found one match/.test(r.text), r.text);
    assert.ok(/<alix@absorb.com> \(also alix.n@gmail.com\)/.test(r.text), r.text);
    assert.ok(/Use alix@absorb.com\./.test(r.text), r.text);
  });
  await acheck('several matches ask the human to pick', async () => {
    const r = await runFindPerson({ query: 'bob' }, 'T1', { store: stub([
      { email: 'bob@acme.com', name: 'Bob Carter', sources: ['lead'] },
      { email: 'bob@zed.com', name: 'Bob Zed', sources: ['comms-log'] },
    ]) });
    assert.ok(/2 people match/.test(r.text), r.text);
    assert.ok(/Confirm which/.test(r.text), r.text);
  });
  await acheck('a lead with no email says so instead of inventing one', async () => {
    const r = await runFindPerson({ query: 'no mail' }, 'T1', { store: stub([
      { email: null, name: 'No Mail', sources: ['lead'], lead_record_id: 'recB' },
    ]) });
    assert.ok(/NO EMAIL on file/.test(r.text), r.text);
    assert.ok(/wingguy_update_lead/.test(r.text), r.text);
  });
  await acheck('phone and LinkedIn are shown alongside the email', async () => {
    const r = await runFindPerson({ query: 'bob' }, 'T1', { store: stub([
      { email: 'bob@acme.com', name: 'Bob Carter', phone: '0412 345 678', linkedin_slug: 'bob-carter', sources: ['lead'] },
    ]) });
    assert.ok(/ph 0412 345 678/.test(r.text), r.text);
    assert.ok(/linkedin.com\/in\/bob-carter/.test(r.text), r.text);
  });
  await acheck('no email but a phone offers the phone rather than nothing', async () => {
    const r = await runFindPerson({ query: 'no mail' }, 'T1', { store: stub([
      { email: null, name: 'No Mail', phone: '07 5555 1234', sources: ['lead'], lead_record_id: 'recB' },
    ]) });
    assert.ok(/only the phone number 07 5555 1234/.test(r.text), r.text);
  });
  await acheck('folding keeps a phone found on the alt-email row', async () => {
    const r = await runFindPerson({ query: 'alix' }, 'T1', { store: stub([
      { email: 'alix@absorb.com', name: 'Alix Simpson', lead_record_id: 'recA', sources: ['lead'] },
      { email: 'alix.n@gmail.com', name: 'Alix Simpson', phone: '0400 111 222', lead_record_id: 'recA', sources: ['lead-alt'] },
    ]) });
    assert.ok(/ph 0400 111 222/.test(r.text), r.text);
  });
  await acheck('no match points at create_lead and status', async () => {
    const r = await runFindPerson({ query: 'ghost' }, 'T1', { store: stub([]) });
    assert.ok(/wingguy_create_lead/.test(r.text) && /wingguy_contacts_status/.test(r.text), r.text);
  });

  console.log('\nrunContactsStatus():');
  await acheck('empty warehouse is explained, not an error', async () => {
    const r = await runContactsStatus({}, 'T1', { store: stub([], { total: 0, withEmail: 0, bySource: {}, sweeps: [] }) });
    assert.ok(!r.isError && /empty/.test(r.text), r.text);
  });
  await acheck('stocked warehouse lists counts + sweeps', async () => {
    const r = await runContactsStatus({}, 'T1', { store: stub([], {
      total: 120, withEmail: 100, bySource: { lead: 90, 'comms-log': 30 },
      sweeps: [{ source: 'lead', last_run_at: '2026-09-13T02:00:00Z', rows_seen: 90, note: 'full' }],
    }) });
    assert.ok(/120 people/.test(r.text) && /100 with an email/.test(r.text), r.text);
    assert.ok(/lead record: 90/.test(r.text), r.text);
    assert.ok(/2026-09-13 02:00Z/.test(r.text), r.text);
  });

  // Guy, 10 Dec 2026: Anthony wrote from a second address, and Claude did not know he was in Melbourne.
  console.log('\nrunFindPerson() - a lead writing from an address not on their record:');
  const book = (rows) => ({ findPeople: async (_t, q) => rows.filter((r) => q.toLowerCase().split(/\s+/).every((w) => `${r.name} ${r.email}`.toLowerCase().includes(w))) });
  const bare = { email: 'tony@newco.com', name: 'Tony Example', sources: ['mail-from'] };
  const lead = { email: 'hello@tony.com', name: 'Tony Example', location: 'Greater Melbourne Area', lead_record_id: 'rec1', linkedin_slug: 'tonyexample', sources: ['lead'] };
  await acheck('the one lead with that name is brought, with where they are based, as probable', async () => {
    const r = await runFindPerson({ query: 'tony@newco.com' }, 'T', { store: book([bare, lead]) });
    assert.ok(/PROBABLY THE SAME PERSON/.test(r.text) && /Based: Greater Melbourne Area/.test(r.text) && /in\/tonyexample and email=tony@newco\.com/.test(r.text), r.text);
  });
  await acheck('an address never seen before works from the name on the email', async () => {
    const r = await runFindPerson({ query: 'tony@newco.com', name: 'Tony Example, MBA' }, 'T', { store: book([lead]) });
    assert.ok(/PROBABLY THE SAME PERSON/.test(r.text) && !/No one matching/.test(r.text), r.text);
  });
  await acheck('two leads with the name: ask, never pick', async () => {
    const r = await runFindPerson({ query: 'tony@newco.com' }, 'T', { store: book([bare, lead, { ...lead, email: 'x@y.com', lead_record_id: 'rec2', location: 'Perth' }]) });
    assert.ok(/Ask which one/.test(r.text) && !/PROBABLY/.test(r.text), r.text);
  });
  await acheck('a near name, a first name alone, or a known address adds nothing', async () => {
    const near = await runFindPerson({ query: 'tony@newco.com' }, 'T', { store: book([bare, { ...lead, name: 'Tony Examplely' }]) });
    const first = await runFindPerson({ query: 'tony@newco.com', name: 'Tony' }, 'T', { store: book([lead]) });
    const known = await runFindPerson({ query: 'hello@tony.com' }, 'T', { store: book([bare, lead]) });
    for (const r of [near, first, known]) assert.ok(!/PROBABLY|Ask which one/.test(r.text), r.text);
  });

  console.log('\nTOOL_DEFS shape:');
  check('both transports get the same three tools', () => {
    assert.deepStrictEqual(TOOL_DEFS.map((d) => d.name), ['wingguy_save_contact', 'wingguy_find_person', 'wingguy_contacts_status']);
    for (const d of TOOL_DEFS) { assert.ok(d.jsonSchema && d.zodSchema && typeof d.run === 'function', d.name); }
  });
  check('cleanEmail rejects shapes that are not addresses', () => {
    assert.strictEqual(cleanEmail('Bob Carter'), '');
    assert.strictEqual(cleanEmail(' A@B.CO '), 'a@b.co');
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
