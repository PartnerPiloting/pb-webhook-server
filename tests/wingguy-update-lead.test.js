/**
 * Tests for wingguy_update_lead (2026-08-20).
 *
 * The "Dean Hobin is in Sydney" moment (Guy): the connector could CREATE a lead and swap their
 * email, but had no way to correct a contact fact on an existing record — location especially,
 * which drives the lead-timezone maths when offering times. updateLeadFacts is the narrow, shaped
 * write (Location / Email / Phone only, overwrite-with-stated-values, old primary email preserved
 * into Alt Emails, no blanking); runUpdateLead wraps it with the lookup + old → new reporting.
 *
 * Pure logic tested against a stubbed Airtable base; the MCP runner via stubbed clientService.
 * No network.
 *
 * Run: node tests/wingguy-update-lead.test.js
 */
const assert = require('assert');
const wingguyLeads = require('../services/wingguyLeads');
const clientService = require('../services/clientService');
const { runUpdateLead } = require('../services/wingguyLeadsMcp');

let failures = 0;
const acheck = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

// In-memory Airtable stub covering what updateLeadFacts/runUpdateLead touch:
// base('Leads').find(id), .update([{id, fields}]), .select({...}).all()/.firstPage().
function stubBase({ record = null, matches = [] } = {}) {
  const updates = [];
  const table = () => ({
    find: async () => record,
    update: async (rows) => { updates.push(...rows); return rows; },
    select: () => ({ all: async () => matches, firstPage: async () => matches }),
  });
  return { table, _updates: updates };
}

(async () => {
  // ── 1. Location: filled onto an empty field, reported old → new ──
  console.log('updateLeadFacts — location:');
  {
    const base = stubBase({ record: { id: 'rec1', fields: { 'First Name': 'Dean', 'Last Name': 'Hobin' } } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { location: 'Sydney, New South Wales' });
      await acheck('ok + changed', () => assert.ok(r.ok && r.changed, JSON.stringify(r)));
      await acheck('one change: Location, from empty', () => {
        assert.strictEqual(r.changes.length, 1);
        assert.deepStrictEqual(r.changes[0], { field: 'Location', from: '', to: 'Sydney, New South Wales' });
      });
      await acheck('write touches ONLY Location', () => {
        assert.strictEqual(base._updates.length, 1);
        assert.deepStrictEqual(Object.keys(base._updates[0].fields), ['Location']);
      });
    } finally { clientService.getClientBase = orig; }
  }

  // ── 2. Email: primary swapped, old primary preserved into Alt Emails ──
  console.log('updateLeadFacts — email preserves the old primary:');
  {
    const base = stubBase({ record: { id: 'rec1', fields: { 'Email': 'old@personal.com', 'Alt Emails': 'spare@x.com' } } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { email: 'New@Work.com' });
      await acheck('ok + changed, email lowercased', () => {
        assert.ok(r.ok && r.changed);
        assert.deepStrictEqual(r.changes[0], { field: 'Email', from: 'old@personal.com', to: 'new@work.com' });
      });
      await acheck('old primary lands in Alt Emails alongside existing alts', () => {
        const alts = base._updates[0].fields['Alt Emails'].split('\n');
        assert.ok(alts.includes('old@personal.com'), alts.join(','));
        assert.ok(alts.includes('spare@x.com'), alts.join(','));
      });
      await acheck('preservation is noted for the assistant to relay', () => assert.ok(r.notes[0].includes('old@personal.com')));
    } finally { clientService.getClientBase = orig; }
  }

  // ── 3. No-ops and guards ──
  console.log('updateLeadFacts — guards:');
  {
    const base = stubBase({ record: { id: 'rec1', fields: { 'Location': 'Brisbane', 'Phone': '0400 000 000' } } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const same = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { location: 'Brisbane' });
      await acheck('same value = no write, changed:false', () => {
        assert.ok(same.ok && !same.changed);
        assert.strictEqual(base._updates.length, 0);
      });
      const none = await wingguyLeads.updateLeadFacts('baseX', 'rec1', {});
      await acheck('nothing passed = error, never a blank write', () => assert.ok(!none.ok && /nothing to update/.test(none.error)));
      const bad = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { email: 'not-an-email' });
      await acheck('malformed email refused', () => assert.ok(!bad.ok && /valid email/.test(bad.error)));
    } finally { clientService.getClientBase = orig; }
  }

  // ── 4. runUpdateLead: ambiguous name = list back, no write ──
  console.log('runUpdateLead — lookup:');
  {
    const two = [
      { id: 'recA', fields: { 'First Name': 'Dean', 'Last Name': 'Hobin', 'Email': 'dean@x.com' } },
      { id: 'recB', fields: { 'First Name': 'Dean', 'Last Name': 'Harris' } },
    ];
    const base = stubBase({ matches: two });
    const origBase = clientService.getClientBase;
    const origById = clientService.getClientById;
    clientService.getClientBase = () => base.table;
    clientService.getClientById = async () => ({ clientId: 'Guy-Wilson', airtableBaseId: 'baseX' });
    try {
      const r = await runUpdateLead({ lead_name: 'Dean', location: 'Sydney' });
      await acheck('two Deans = disambiguation list, nothing written', () => {
        assert.ok(/More than one lead/.test(r.text), r.text);
        assert.strictEqual(base._updates.length, 0);
      });
      const none = await runUpdateLead({ lead_name: 'Dean' });
      await acheck('no fields passed = error before any lookup write', () => assert.ok(none.isError && /nothing to update/.test(none.text)));
    } finally { clientService.getClientBase = origBase; clientService.getClientById = origById; }
  }

  // ── 5. runUpdateLead: unique match = write + old → new report ──
  {
    const rec = { id: 'recA', fields: { 'First Name': 'Dean', 'Last Name': 'Hobin' } };
    const base = stubBase({ record: rec, matches: [rec] });
    const origBase = clientService.getClientBase;
    const origById = clientService.getClientById;
    clientService.getClientBase = () => base.table;
    clientService.getClientById = async () => ({ clientId: 'Guy-Wilson', airtableBaseId: 'baseX' });
    try {
      const r = await runUpdateLead({ lead_name: 'Dean Hobin', location: 'Sydney, New South Wales' });
      await acheck('unique match writes and reports old → new', () => {
        assert.ok(!r.isError, r.text);
        assert.ok(/Updated Dean Hobin/.test(r.text), r.text);
        assert.ok(/\(was empty\) → "Sydney, New South Wales"/.test(r.text), r.text);
        assert.strictEqual(base._updates.length, 1);
      });
    } finally { clientService.getClientBase = origBase; clientService.getClientById = origById; }
  }

  // ── 6. LinkedIn URL (2026-10-23, Steve Brossman): filed, cleaned, duplicate refused ──
  console.log('updateLeadFacts — LinkedIn URL:');
  {
    const base = stubBase({ record: { id: 'rec1', fields: { 'First Name': 'Steve' } }, matches: [] });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { linkedinUrl: 'linkedin.com/in/stevebrossman?utm_source=share' });
      await acheck('filed with https and no tracking query', () => {
        assert.ok(r.ok && r.changed, JSON.stringify(r));
        assert.deepStrictEqual(r.changes[0], { field: 'LinkedIn Profile URL', from: '', to: 'https://linkedin.com/in/stevebrossman' });
        assert.deepStrictEqual(Object.keys(base._updates[0].fields), ['LinkedIn Profile URL']);
      });
      const bad = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { linkedinUrl: 'https://example.com/steve' });
      await acheck('non-LinkedIn URL refused', () => assert.ok(!bad.ok && /LinkedIn profile URL/.test(bad.error)));
    } finally { clientService.getClientBase = orig; }
  }
  {
    const other = { id: 'recOther', fields: { 'First Name': 'Steve', 'Last Name': 'Twin', 'LinkedIn Profile URL': 'https://www.linkedin.com/in/stevebrossman/' } };
    const base = stubBase({ record: { id: 'rec1', fields: {} }, matches: [other] });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.updateLeadFacts('baseX', 'rec1', { linkedinUrl: 'https://www.linkedin.com/in/stevebrossman' });
      await acheck('profile already on another lead = refused, nothing written', () => {
        assert.ok(!r.ok && /another lead \(Steve Twin\)/.test(r.error), JSON.stringify(r));
        assert.strictEqual(base._updates.length, 0);
      });
    } finally { clientService.getClientBase = orig; }
  }
  {
    const rec = { id: 'recA', fields: { 'First Name': 'Steve', 'Last Name': 'Brossman' } };
    const base = stubBase({ record: rec, matches: [rec] });
    const origBase = clientService.getClientBase;
    const origById = clientService.getClientById;
    clientService.getClientBase = () => base.table;
    clientService.getClientById = async () => ({ clientId: 'Guy-Wilson', airtableBaseId: 'baseX' });
    try {
      const r = await runUpdateLead({ lead_name: 'Steve Brossman', new_linkedin_url: 'https://www.linkedin.com/in/stevebrossman/' });
      await acheck('runUpdateLead accepts new_linkedin_url alone and reports it', () => {
        assert.ok(!r.isError, r.text);
        assert.ok(/LinkedIn Profile URL: \(was empty\) → "https:\/\/www\.linkedin\.com\/in\/stevebrossman\/"/.test(r.text), r.text);
      });
    } finally { clientService.getClientBase = origBase; clientService.getClientById = origById; }
  }

  // ── 7. A note (9 Dec 2026, Owen's Riff Studios link): ADDED as a dated line, nothing lost ──
  console.log('addLeadNote — add only:');
  {
    const existing = 'Tags: #warm-response\n\n=== LINKEDIN MESSAGES ===\n01-12-26 9:00 AM - Owen: hello there\n\n=== MANUAL NOTES ===\n02-11-26: met at the Brisbane breakfast\n\n=== EMAIL CORRESPONDENCE ===\nSubject: catch up\nbody line';
    const base = stubBase({ record: { id: 'rec1', fields: { 'First Name': 'Owen', 'Notes': existing } } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: 'Riff Studios (https://riffstudios.com.au/)\n is his dev studio venture with Tom', timezone: 'Australia/Brisbane' });
      await acheck('ok + added, one dated line', () => {
        assert.ok(r.ok && r.added, JSON.stringify(r));
        assert.ok(/^\d{2}-\d{2}-\d{2}: Riff Studios \(https:\/\/riffstudios\.com\.au\/\) is his dev studio venture with Tom$/.test(r.line), r.line);
      });
      await acheck('write touches ONLY Notes, and every old line is still there', () => {
        assert.strictEqual(base._updates.length, 1);
        assert.deepStrictEqual(Object.keys(base._updates[0].fields), ['Notes']);
        const out = base._updates[0].fields['Notes'];
        for (const line of existing.split('\n').filter(Boolean)) assert.ok(out.includes(line), `lost: ${line}`);
        assert.ok(out.indexOf(r.line) > out.indexOf('=== MANUAL NOTES ===') && out.indexOf(r.line) < out.indexOf('02-11-26: met'), 'new note sits at the top of MANUAL NOTES');
      });
      await acheck('the dossier reads it back, newest first', () => {
        const got = require('../services/wingguyDossier').gatherOwnNotes(base._updates[0].fields['Notes']);
        assert.deepStrictEqual(got, [r.line, '02-11-26: met at the Brisbane breakfast']);
      });
      // the same sentence again, against the record as it now stands
      const base2 = stubBase({ record: { id: 'rec1', fields: { 'Notes': base._updates[0].fields['Notes'] } } });
      clientService.getClientBase = () => base2.table;
      const again = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: 'riff studios (https://riffstudios.com.au/) is his dev studio venture with Tom' });
      await acheck('same note twice = not added twice, nothing written', () => {
        assert.ok(again.ok && again.added === false, JSON.stringify(again));
        assert.strictEqual(base2._updates.length, 0);
      });
      const empty = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: '   ' });
      const long = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: 'x'.repeat(1001) });
      await acheck('empty and over-long notes refused', () => assert.ok(!empty.ok && !long.ok && /under 1000/.test(long.error)));
    } finally { clientService.getClientBase = orig; }
  }
  {
    const base = stubBase({ record: { id: 'rec1', fields: {} } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: 'likes sailing' });
      await acheck('first note on an empty record', () => {
        assert.ok(r.ok && r.added);
        assert.ok(base._updates[0].fields['Notes'].includes('=== MANUAL NOTES ===\n' + r.line));
      });
    } finally { clientService.getClientBase = orig; }
  }
  {
    // A record whose notes are all old free text, with no sections at all: none of it may go.
    const legacy = 'Met him at the 2019 conference.\nWife is Sarah, two kids.';
    const base = stubBase({ record: { id: 'rec1', fields: { 'Notes': legacy } } });
    const orig = clientService.getClientBase;
    clientService.getClientBase = () => base.table;
    try {
      const r = await wingguyLeads.addLeadNote('baseX', 'rec1', { note: 'likes sailing' });
      await acheck('old free-text notes survive whole', () => {
        assert.ok(r.ok && r.added, JSON.stringify(r));
        const out = base._updates[0].fields['Notes'];
        for (const line of legacy.split('\n')) assert.ok(out.includes(line), `lost: ${line}`);
        assert.ok(out.includes(r.line));
      });
    } finally { clientService.getClientBase = orig; }
  }
  {
    const rec = { id: 'recA', fields: { 'First Name': 'Owen', 'Last Name': 'Example', 'Email': 'old@x.com' } };
    const base = stubBase({ record: rec, matches: [rec] });
    const origBase = clientService.getClientBase;
    const origById = clientService.getClientById;
    clientService.getClientBase = () => base.table;
    clientService.getClientById = async () => ({ clientId: 'Guy-Wilson', airtableBaseId: 'baseX', timezone: 'Australia/Brisbane' });
    try {
      const r = await runUpdateLead({ lead_name: 'Owen Example', note: 'Riff Studios is his venture with Tom' });
      await acheck('runUpdateLead accepts a note alone and quotes the line it added', () => {
        assert.ok(!r.isError, r.text);
        assert.ok(/Added to Owen Example's notes: "\d{2}-\d{2}-\d{2}: Riff Studios is his venture with Tom"/.test(r.text), r.text);
        assert.strictEqual(base._updates.length, 1);
      });
      const before = base._updates.length;
      const bad = await runUpdateLead({ lead_name: 'Owen Example', email: 'not-an-email', note: 'second note' });
      await acheck('a refused contact fact writes NOTHING, the note included', () => {
        assert.ok(bad.isError && /note was NOT added/.test(bad.text), bad.text);
        assert.strictEqual(base._updates.length, before);
      });
      const none = await runUpdateLead({ lead_name: 'Owen Example' });
      await acheck('nothing passed = error that names the note', () => assert.ok(none.isError && /note/.test(none.text)));
    } finally { clientService.getClientBase = origBase; clientService.getClientById = origById; }
  }

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  process.exit(failures ? 1 : 0);
})();
