/**
 * propose_times SECOND LIST (Guy, 12 Dec 2026 - the Nathan Turner re-offer).
 *
 * Guy's Christmas instruction asked for three times before the break, then two for the new year
 * under their own line. The list is built in code, one sorted block, so all five came out merged.
 * laterSlotTimes + laterLine give the tool a second group: same filters and calendar check, split
 * off only when the draft is written, with the "(all times are ...)" line once, under the last list.
 *
 * Run: node tests/wingguy-two-time-lists.test.js
 */
const assert = require('assert');
const { DateTime } = require('luxon');
const { runWingguyChatTurn } = require('../services/wingguyChat');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

function weekdayAhead(days, hour) {
  let d = DateTime.now().setZone('Australia/Brisbane').plus({ days }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  while (d.weekday > 5) d = d.plus({ days: 1 });
  return d.toISO();
}
const NEAR_1 = weekdayAhead(4, 10);
const NEAR_2 = weekdayAhead(5, 14);
const LATER_1 = weekdayAhead(24, 11);
const LATER_2 = weekdayAhead(31, 13);

async function propose(input, busy = []) {
  const counters = { checked: null };
  let toolResult = null;
  let call = 0;
  const client = { messages: { create: async (req) => {
    call++;
    if (call === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'p1', name: 'propose_times', input }] };
    const last = req.messages[req.messages.length - 1];
    if (last && Array.isArray(last.content) && last.content[0] && last.content[0].type === 'tool_result') {
      try { toolResult = JSON.parse(last.content[0].content); } catch (_) { toolResult = { raw: last.content[0].content }; }
    }
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
  } } };
  const res = await runWingguyChatTurn({
    coach: { clientId: 'Guy-Wilson', clientName: 'Guy' },
    profile: { name: 'Nathan Turner', location: 'Brisbane, Queensland' },
    messages: [{ role: 'user', content: 'offer him some times' }],
    leadEmail: 'nathan@example.com',
    deps: {
      client,
      getAvailabilityForCoach: async () => ({ yourTimezone: 'Australia/Brisbane', leadTimezone: 'Australia/Brisbane', leadTzDetected: true, days: [] }),
      clashingSlots: async (_id, isos) => {
        counters.checked = [...isos];
        const m = new Map();
        for (const iso of isos) if (busy.includes(iso)) m.set(iso, [{ summary: 'Busy', display: 'all day' }]);
        return m;
      },
    },
  });
  return { res, toolResult, counters };
}

(async () => {
  console.log('propose_times - two lists when laterSlotTimes is given:');
  {
    const { res, toolResult } = await propose({
      intro: 'Hi Nathan - these things slip down the inbox this time of year, no stress.',
      slotTimes: [NEAR_2, NEAR_1],
      laterSlotTimes: [LATER_2, LATER_1],
      laterLine: 'Or if early in the new year suits better:',
    });
    const d = res.draft || '';
    const iLine = d.indexOf('Or if early in the new year suits better:');
    const iZone = d.search(/\(all times are /i);
    const bulletIdx = [...d.matchAll(/^- /gm)].map((m) => m.index);
    check('a draft was set', () => assert.ok(d.length > 0, JSON.stringify(toolResult)));
    check('the later lead-in line is in the draft', () => assert.ok(iLine > 0, d));
    check('two near times sit above the line, two later times below it', () => {
      assert.strictEqual(bulletIdx.filter((i) => i < iLine).length, 2, d);
      assert.strictEqual(bulletIdx.filter((i) => i > iLine).length, 2, d);
    });
    check('ONE timezone line, under the second list', () => {
      assert.strictEqual((d.match(/\(all times are /gi) || []).length, 1, d);
      assert.ok(iZone > bulletIdx[bulletIdx.length - 1], d);
    });
    check('the connecting question still sits above the first list', () => {
      const q = d.indexOf('Would any of the following times work for you?');
      assert.ok(q > 0 && q < bulletIdx[0], d);
    });
    check('offeredTimes lists all four', () => assert.strictEqual(toolResult.offeredTimes.length, 4, JSON.stringify(toolResult)));
  }

  console.log('\npropose_times - later times are calendar-checked too:');
  {
    const { res, counters } = await propose({ intro: 'Hi Nathan -', slotTimes: [NEAR_1], laterSlotTimes: [LATER_1] }, [LATER_1]);
    check('the later slot was sent to the calendar check', () => assert.ok(counters.checked.includes(LATER_1)));
    check('a busy later slot refuses the whole list', () => assert.ok(!res.draft, res.draft));
  }

  console.log('\npropose_times - no laterSlotTimes = one list, exactly as before:');
  {
    const { res } = await propose({ intro: 'Hi Nathan -', slotTimes: [NEAR_1, NEAR_2, LATER_1] });
    const d = res.draft || '';
    check('no later line', () => assert.ok(!/suits better:/.test(d), d));
    check('three bullets in one block', () => assert.ok(/^- .+\n- .+\n- .+$/m.test(d), d));
  }

  console.log('\npropose_times - only later times = a plain single list, no dangling line:');
  {
    const { res } = await propose({ intro: 'Hi Nathan -', slotTimes: [], laterSlotTimes: [LATER_1, LATER_2], laterLine: 'Or if early in the new year suits better:' });
    const d = res.draft || '';
    check('a draft was set', () => assert.ok(d.length > 0));
    check('no lead-in line above a list that has nothing before it', () => assert.ok(!/suits better:/.test(d), d));
  }

  if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nAll checks passed.');
})().catch((e) => { console.error(e); process.exit(1); });
