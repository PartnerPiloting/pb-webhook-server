/**
 * One person, two LinkedIn addresses (services/leadService.js, 2026-11-30).
 *
 * A member can have the address LinkedIn made up for them and a custom one they chose later. Linked
 * Helper reports the current one as profile_url and the others as public_id_2, public_id_3...
 * What must hold:
 *   - a profile arriving under the NEW address updates the lead that holds the OLD one - no second lead
 *   - that lead keeps its email, and is queued for scoring because it never had a profile
 *   - the main address still wins when a lead already holds it
 *   - nobody with any of the addresses = a new lead, as before
 *   - an address that only LOOKS similar never matches
 * Fakes only. Made-up people. Run: node tests/lead-other-address.test.js
 */
const assert = require('assert');
// leadService loads the Airtable client on require; nothing here ever reaches Airtable.
process.env.AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY || 'test';
process.env.AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID || 'appTEST';
const { upsertLead, otherLinkedinSlugs } = require('../services/leadService');
const { canonicalLinkedinSlug } = require('../utils/linkedinCanonical');

let failures = 0;
const pending = [];
const check = (name, fn) => pending.push(async () => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
});

/** A base with one Leads table. The prefilter is loose on purpose - the code must re-check exactly. */
function fakeBase(records) {
  const created = [], updated = [];
  const base = () => ({
    select: ({ filterByFormula = '' }) => ({
      firstPage: async () => records.filter((r) => {
        const slug = canonicalLinkedinSlug(r.fields['LinkedIn Profile URL']);
        return slug && filterByFormula.toLowerCase().includes(slug.slice(0, 6));
      }),
    }),
    update: async (id, fields) => { updated.push({ id, fields }); return { id, fields }; },
    create: async (rows) => rows.map((x, i) => { created.push(x.fields); return { id: `recNEW${i}`, fields: x.fields }; }),
  });
  base.created = created; base.updated = updated;
  return base;
}

const arrival = (over = {}) => {
  const raw = {
    profile_url: 'https://www.linkedin.com/in/pat--example/', public_id: 'pat--example', public_id_2: 'pat-example-1a2b3c4d',
    first_name: 'Pat', last_name: 'Example', summary: 'Twenty years in freight.', member_distance: 'DISTANCE_1',
    campaign_name: 'My own connections', ...over,
  };
  return { firstName: raw.first_name, lastName: raw.last_name, linkedinProfileUrl: raw.profile_url.replace(/\/$/, ''), raw };
};
const send = (base, lead) => upsertLead(lead, null, null, null, null, null, null, null, base);

check('the other addresses are read from what Linked Helper sent, without the main one', () => {
  assert.deepStrictEqual(otherLinkedinSlugs({ public_id: 'pat--example', public_id_2: 'pat-example-1a2b3c4d', public_id_3: null, public_id_10: 'https://www.linkedin.com/in/Pat-Old/' },
    'https://www.linkedin.com/in/pat--example'), ['pat-example-1a2b3c4d', 'pat-old']);
  assert.deepStrictEqual(otherLinkedinSlugs({}, 'https://www.linkedin.com/in/pat--example'), []);
  assert.deepStrictEqual(otherLinkedinSlugs(null, ''), []);
});

check('a profile under the new address fills the lead that holds the old one', async () => {
  const base = fakeBase([{ id: 'recOLD', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat-example-1a2b3c4d/', Email: 'pat@example.com' } }]);
  const id = await send(base, arrival());
  assert.strictEqual(id, 'recOLD');
  assert.strictEqual(base.created.length, 0, 'no second lead');
  const f = base.updated[0].fields;
  assert.strictEqual(f['About'], 'Twenty years in freight.');
  assert.strictEqual(f['LinkedIn Profile URL'], 'https://www.linkedin.com/in/pat--example', 'the lead moves to the current address');
  assert.ok(!('Email' in f), 'the email on file is not touched');
  assert.strictEqual(f['Scoring Status'], 'To Be Scored', 'never profiled, so queued for scoring');
});

check('a lead already under the main address wins', async () => {
  const base = fakeBase([
    { id: 'recOLD', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat-example-1a2b3c4d' } },
    { id: 'recMAIN', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat--example' } },
  ]);
  assert.strictEqual(await send(base, arrival()), 'recMAIN');
});

check('nobody with any of the addresses is a new lead', async () => {
  const base = fakeBase([{ id: 'recX', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/someone-else' } }]);
  await send(base, arrival());
  assert.strictEqual(base.created.length, 1);
  assert.strictEqual(base.updated.length, 0);
});

check('a look-alike address never matches', async () => {
  const base = fakeBase([{ id: 'recNEAR', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat-example-1a2b3c4d9' } }]);
  await send(base, arrival());
  assert.strictEqual(base.created.length, 1);
});

check('an arrival with no other address behaves as it always did', async () => {
  const base = fakeBase([{ id: 'recOLD', fields: { 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat-example-1a2b3c4d' } }]);
  await send(base, arrival({ public_id_2: null }));
  assert.strictEqual(base.created.length, 1);
});

(async () => {
  for (const run of pending) await run();
  if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
  console.log('\nall passed');
  process.exit(0);
})();
