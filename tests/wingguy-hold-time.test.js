/**
 * Tests for a hold ON REQUEST - "hold that time for Sarah" (Guy, 2026-12-05).
 *
 * Paul-Benjamin Ramírez agreed a time on LinkedIn with no email on file, so no invite could go, and
 * Guy's chat told him it could not reserve the time. Contracts:
 *   1. A hold is a guest-less event: no attendees, notify off. Nobody is ever emailed.
 *   2. ONE hold per person - a new hold removes that person's earlier ones (the July 2026 auto-hold
 *      experiment was pulled because holds piled up; this is what stops that in code).
 *   3. Same clash guard as a booking: the person's own hold is not a clash, anything else stops it
 *      unless confirm_double_book. A refused hold writes nothing and removes nothing.
 *   4. A failed write removes nothing - the earlier hold survives.
 *   5. Accents: a hold titled "Ramírez" is recognised for "Ramirez", so booking sees it as theirs.
 *   6. The tool titles the hold with the name on the RECORD, needs no email, says plainly that no
 *      invite went, and release removes the person's holds.
 *
 * Pure - calendar, CRM and client record are stubbed. Synthetic people only, bar the one name the
 * accent rule exists for.
 *
 * Run: node tests/wingguy-hold-time.test.js
 */
const assert = require('assert');
const fs = require('fs');
const { holdTimeGuarded, bookMeetingGuarded, isHoldForLead, holdTitle } = require('../services/wingguyCalendar');
const { runHoldTime, TOOL_DEFS } = require('../services/wingguyBookingMcp');

const BNE = 'Australia/Brisbane';
const NOW = Date.parse('2026-12-05T00:00:00Z');
const THU = '2026-12-10T03:30:00.000Z'; // Thu 10 Dec, 1:30pm Brisbane
const COACH = { clientId: 'Test-Coach', clientName: 'Test Coach', timezone: BNE, calendarProvider: 'nylas' };

let failures = 0;
const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

function world({ clashes = [], earlier = [], createOk = true } = {}) {
  const w = { created: [], removed: [] };
  w.deps = {
    nowMs: NOW,
    getBookingPrefsFor: async () => ({ meetingLengthMins: 30 }),
    getClashesForISO: async () => clashes,
    findOfferHolds: async () => earlier,
    createCalendarEvent: async (coach, d) => { w.created.push(d); return createOk ? { ok: true, eventId: 'new-hold' } : { ok: false, error: 'provider said no' }; },
    deleteCalendarEvent: async (coach, id) => { w.removed.push(id); return { ok: true }; },
  };
  return w;
}

(async () => {
  console.log('the hold itself:');
  await check('writes a guest-less event with notify off, titled as a hold for the person', async () => {
    const w = world();
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(w.created.length, 1);
    assert.deepStrictEqual(w.created[0].attendees, []);
    assert.strictEqual(w.created[0].notifyParticipants, false);
    assert.ok(isHoldForLead(w.created[0].title, 'Sam Example'));
    assert.strictEqual(w.created[0].startISO, THU);
    assert.strictEqual(Date.parse(w.created[0].endISO) - Date.parse(THU), 30 * 60000);
  });
  await check('a new hold replaces the person\'s earlier holds - never two', async () => {
    const w = world({ earlier: [{ id: 'old-1', summary: holdTitle('Sam Example') }, { id: 'old-2', summary: holdTitle('Sam Example') }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(w.removed, ['old-1', 'old-2']);
    assert.strictEqual(r.replaced, 2);
  });
  await check('a clash with something else stops it - nothing written, nothing removed', async () => {
    const w = world({ clashes: [{ summary: 'Dentist', display: 'Thu 1:30 pm' }], earlier: [{ id: 'old-1', summary: holdTitle('Sam Example') }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.clash, true);
    assert.ok(/Dentist/.test(r.error));
    assert.strictEqual(w.created.length, 0);
    assert.strictEqual(w.removed.length, 0);
  });
  await check('another person\'s hold IS a clash', async () => {
    const w = world({ clashes: [{ summary: holdTitle('Mary Other'), display: 'Thu 1:30 pm' }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.clash, true);
  });
  await check('the person\'s own hold at that time is not a clash', async () => {
    const w = world({ clashes: [{ summary: holdTitle('Sam Example'), display: 'Thu 1:30 pm' }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.ok, true, r.error);
  });
  await check('confirm_double_book holds over a clash', async () => {
    const w = world({ clashes: [{ summary: 'Dentist', display: 'Thu 1:30 pm' }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example', confirmDoubleBook: true }, w.deps);
    assert.strictEqual(r.ok, true);
  });
  await check('a failed write removes nothing - the earlier hold survives', async () => {
    const w = world({ createOk: false, earlier: [{ id: 'old-1', summary: holdTitle('Sam Example') }] });
    const r = await holdTimeGuarded(COACH, { startISO: THU, leadName: 'Sam Example' }, w.deps);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(w.removed.length, 0);
  });
  await check('a past time, a bad ISO and a missing name are all refused', async () => {
    const w = world();
    assert.strictEqual((await holdTimeGuarded(COACH, { startISO: '2026-12-01T03:30:00Z', leadName: 'Sam Example' }, w.deps)).ok, false);
    assert.strictEqual((await holdTimeGuarded(COACH, { startISO: 'thursday', leadName: 'Sam Example' }, w.deps)).ok, false);
    assert.strictEqual((await holdTimeGuarded(COACH, { startISO: THU, leadName: ' ' }, w.deps)).ok, false);
    assert.strictEqual(w.created.length, 0);
  });

  console.log('\naccents:');
  await check('a hold titled "Ramírez" is recognised for "Ramirez", and the other way', () => {
    assert.ok(isHoldForLead(holdTitle('Paul-Benjamin Ramírez'), 'Paul-Benjamin Ramirez'));
    assert.ok(isHoldForLead(holdTitle('Paul-Benjamin Ramirez'), 'paul-benjamin ramírez'));
  });
  await check('booking over the person\'s own accented hold is not a clash, and clears it', async () => {
    let cleared = '';
    const r = await bookMeetingGuarded(COACH, { startISO: THU, leadEmail: 'pb@example.com', leadName: 'Paul-Benjamin Ramirez', confirmEmail: true }, {
      getClashesForISO: async () => [{ summary: holdTitle('Paul-Benjamin Ramírez'), display: 'Thu 1:30 pm' }],
      createBookingEvent: async () => ({ ok: true, title: 'x', start: THU, durationMins: 30 }),
      deleteOfferHolds: async (c, { leadName }) => { cleared = leadName; return { removed: 1 }; },
    });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(cleared, 'Paul-Benjamin Ramirez');
  });

  console.log('\nthe tool:');
  const toolDeps = (over = {}) => ({
    getClientById: async () => COACH,
    getBookingPrefsFor: async () => ({ meetingLengthMins: 30 }),
    lookupLeadContactByName: async () => ({ lead: { leadName: 'Sam Example', email: '', location: 'Brisbane, Queensland, Australia' }, matches: [] }),
    ...over,
  });
  await check('holds under the name on the record, with no email, and says no invite went', async () => {
    let got = null;
    const out = await runHoldTime({ lead_name: 'sam', start_iso: THU }, 'Test-Coach', toolDeps({
      holdTimeGuarded: async (coach, a) => { got = a; return { ok: true, title: holdTitle(a.leadName), start: THU, durationMins: 30, replaced: 0, earlierLeft: 0, readError: '' }; },
    }));
    assert.ok(!out.isError, out.text);
    assert.strictEqual(got.leadName, 'Sam Example');
    assert.ok(/NO invite has gone/.test(out.text), out.text);
    assert.ok(/1:30/.test(out.text), out.text);
    assert.ok(/no email on Sam Example's record/.test(out.text), out.text);
  });
  await check('a person with no record at all can still be held', async () => {
    let got = null;
    const out = await runHoldTime({ lead_name: 'New Person', start_iso: THU }, 'Test-Coach', toolDeps({
      lookupLeadContactByName: async () => ({ lead: null, matches: [] }),
      holdTimeGuarded: async (coach, a) => { got = a; return { ok: true, title: holdTitle(a.leadName), start: THU, durationMins: 30, replaced: 0, earlierLeft: 0, readError: '' }; },
    }));
    assert.ok(!out.isError, out.text);
    assert.strictEqual(got.leadName, 'New Person');
  });
  await check('a refused hold reads NOT held', async () => {
    const out = await runHoldTime({ lead_name: 'sam', start_iso: THU }, 'Test-Coach', toolDeps({
      holdTimeGuarded: async () => ({ ok: false, clash: true, error: 'That time clashes with: Dentist (Thu 1:30 pm).' }),
    }));
    assert.strictEqual(out.isError, true);
    assert.ok(/^NOT held\./.test(out.text));
  });
  await check('hold with no time is refused; release needs none', async () => {
    const noTime = await runHoldTime({ lead_name: 'sam' }, 'Test-Coach', toolDeps());
    assert.strictEqual(noTime.isError, true);
    let cleared = '';
    const out = await runHoldTime({ lead_name: 'sam', action: 'release' }, 'Test-Coach', toolDeps({
      deleteOfferHolds: async (c, { leadName }) => { cleared = leadName; return { removed: 1 }; },
    }));
    assert.ok(!out.isError, out.text);
    assert.strictEqual(cleared, 'Sam Example');
    assert.ok(/Released: 1 hold /.test(out.text), out.text);
  });
  await check('release with nothing there says so', async () => {
    const out = await runHoldTime({ lead_name: 'sam', action: 'release' }, 'Test-Coach', toolDeps({ deleteOfferHolds: async () => ({ removed: 0 }) }));
    assert.ok(/nothing to release/.test(out.text));
  });
  await check('the description forbids unasked holds and says it is not an invite', () => {
    const d = TOOL_DEFS.find((t) => t.name === 'wingguy_hold_time').description;
    assert.ok(/NEVER on your own/.test(d));
    assert.ok(/NOT an invite/.test(d));
  });

  console.log('\nthe LinkedIn panel (its own tool list - the door Guy was actually using):');
  {
    const { runWingguyChatTurn } = require('../services/wingguyChat');
    const fake = (name, input) => { let n = 0; return { messages: { create: async () => (++n === 1
      ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name, input }] }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }) } }; };
    const toolResult = (res) => { const m = (res.messages || []).find((x) => x.role === 'user' && Array.isArray(x.content) && x.content[0] && x.content[0].type === 'tool_result'); return m ? JSON.parse(m.content[0].content) : null; };
    const base = { coach: { clientId: 'Guy-Wilson', clientName: 'Guy', timezone: BNE }, profile: { name: 'Sam Example', location: 'Brisbane' }, messages: [{ role: 'user', content: 'hold that time' }], leadEmail: '' };
    let got = null;
    const res = await runWingguyChatTurn({ ...base, deps: {
      client: fake('hold_time', { startISO: THU }),
      holdTimeGuarded: async (coach, a) => { got = a; return { ok: true, title: holdTitle(a.leadName), start: THU, durationMins: 30, replaced: 0, earlierLeft: 0 }; },
    } });
    const out = toolResult(res);
    await check("holds for the thread's lead with NO email on file", () => {
      assert.ok(got, 'holdTimeGuarded was not called');
      assert.strictEqual(got.leadName, 'Sam Example');
      assert.strictEqual(got.startISO, THU);
      assert.strictEqual(out && out.ok, true, JSON.stringify(out));
    });
    await check('the result says it is a hold, not an invite, with the time worked out in code', () => {
      assert.ok(/not an invite/.test(out.note), out.note);
      assert.ok(/1:30/.test(out.when), out.when);
    });
    const res2 = await runWingguyChatTurn({ ...base, deps: {
      client: fake('hold_time', { startISO: THU }),
      holdTimeGuarded: async () => ({ ok: false, clash: true, error: 'That time clashes with: Dentist (Thu 1:30 pm).' }),
    } });
    await check('a clash comes back NOT held', () => assert.ok(/^NOT held\./.test(toolResult(res2).error)));
    let cleared = '';
    const res3 = await runWingguyChatTurn({ ...base, deps: {
      client: fake('hold_time', { action: 'release' }),
      deleteOfferHolds: async (c, { leadName }) => { cleared = leadName; return { removed: 1 }; },
    } });
    await check("release removes this lead's holds", () => { assert.strictEqual(cleared, 'Sam Example'); assert.strictEqual(toolResult(res3).released, 1); });
    await check("the panel's instructions no longer say it cannot hold", () => {
      const t = fs.readFileSync(require('path').join(__dirname, '..', 'config', 'wingguyTemplates.js'), 'utf8');
      assert.ok(!/The system NEVER creates holds/.test(t));
      assert.ok(/call hold_time/.test(t));
    });
    await check('a time agreed with no email is held and the email asked for, not put to Guy as a choice', () => {
      const t = fs.readFileSync(require('path').join(__dirname, '..', 'config', 'wingguyTemplates.js'), 'utf8');
      assert.ok(/TIME AGREED, NO EMAIL — HOLD IT AND ASK, IN ONE TURN/.test(t));
      assert.ok(/do NOT ask Guy which he would like/.test(t));
      assert.ok(/never create one while OFFERING times/.test(t), 'still no holds on offered slots');
      assert.ok(!/You NEVER create one on your own/.test(t));
      const c = fs.readFileSync(require('path').join(__dirname, '..', 'services', 'wingguyChat.js'), 'utf8');
      assert.ok(!/ONLY when Guy ASKS for a hold in his own words/.test(c));
    });
  }

  if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
  console.log('\nall passed');
})();
