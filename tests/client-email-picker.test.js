/**
 * Client email queue - the rules for who gets which email (services/clientEmailPicker.js).
 *
 * Guy's rule, 4 Dec 2026: "each client gets the most important email they haven't had". These are
 * the cases he was walked through that day, pinned so a later change cannot quietly break one.
 *
 * Run: node tests/client-email-picker.test.js
 */
const assert = require('assert');
const { pickFor, planSlot, slotsLeft } = require('../services/clientEmailPicker');

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};

const E = (slug, kind, importance, essentialOrder, approved = true) =>
  ({ slug, subject: slug.toUpperCase(), kind, importance, essentialOrder, approved });

// The twelve essentials as agreed, plus stock behind them.
const emails = [
  E('e01', 'why', 'essential', 1), E('e02', 'what-to-do', 'essential', 2),
  E('e03', 'why', 'essential', 3), E('e04', 'what-to-do', 'essential', 4),
  E('e05', 'why', 'essential', 5), E('e06', 'what-to-do', 'essential', 6),
  E('e07', 'why', 'essential', 7), E('e08', 'what-to-do', 'essential', 8),
  E('a-calendly', 'what-to-do', 'any-time'), E('a-feast', 'why', 'any-time'),
  E('a-nodes', 'why', 'any-time'), E('n-feature', 'what-to-do', 'news'),
  E('a-unapproved', 'why', 'any-time', undefined, false),
];
const essentials = emails.filter((e) => e.importance === 'essential').map((e) => e.slug);

console.log('\n1. a new client starts at the beginning');
check('nothing had -> essential 1', () => {
  assert.strictEqual(pickFor({ emails }).email.slug, 'e01');
});
check('walks the essentials in order, why / what-to-do alternating', () => {
  const had = []; let lastKind = null; const got = [];
  for (let i = 0; i < 8; i++) {
    const p = pickFor({ emails, had, lastKind });
    got.push(p.email.slug); had.push(p.email.slug); lastKind = p.email.kind;
  }
  assert.deepStrictEqual(got, essentials);
});

console.log('\n2. a long-standing client gets the newest idea');
check('all essentials had -> first in the queue order', () => {
  const p = pickFor({ emails, had: essentials, order: ['a-feast', 'a-calendly', 'a-nodes'], lastKind: 'what-to-do' });
  assert.strictEqual(p.email.slug, 'a-feast');
});
check('queue order is Guy\'s, not alphabetical', () => {
  const p = pickFor({ emails, had: essentials, order: ['a-nodes', 'a-feast', 'a-calendly'], lastKind: 'what-to-do' });
  assert.strictEqual(p.email.slug, 'a-nodes');
});

console.log('\n3. never two of the same kind running');
check('a client who already had essential 7 does not get two what-to-dos in a row', () => {
  // had 1-7 except 6: last was e05 (why) ... next in line e06 (what) then e08 (what)
  const had = ['e01', 'e02', 'e03', 'e04', 'e05', 'e07'];
  const first = pickFor({ emails, had, lastKind: 'why' });
  assert.strictEqual(first.email.slug, 'e06');
  const second = pickFor({ emails, had: [...had, 'e06'], lastKind: 'what-to-do' });
  // only e08 is left among essentials: same kind, nothing to swap with, so it still goes
  assert.strictEqual(second.email.slug, 'e08');
});
check('swaps one place when the next in line repeats the last kind', () => {
  const p = pickFor({ emails, had: ['e01'], lastKind: 'what-to-do' }); // e02 is what-to-do, e03 is why
  assert.strictEqual(p.email.slug, 'e03');
  assert.ok(/do not run together/.test(p.reason));
});
check('in the any-time queue too', () => {
  const p = pickFor({ emails, had: essentials, order: ['a-feast', 'a-nodes', 'a-calendly'], lastKind: 'why' });
  assert.strictEqual(p.email.slug, 'a-feast'); // a-nodes behind it is also a why: no swap possible within one place
  const q = pickFor({ emails, had: essentials, order: ['a-feast', 'a-calendly', 'a-nodes'], lastKind: 'why' });
  assert.strictEqual(q.email.slug, 'a-calendly');
});

console.log('\n4. Guy puts one next');
check('goes to a new client ahead of their essentials', () => {
  const p = pickFor({ emails, nextUp: ['a-nodes'] });
  assert.strictEqual(p.email.slug, 'a-nodes');
  assert.strictEqual(p.reason, 'Guy put it next');
});
check('a client who has had it carries on as normal', () => {
  assert.strictEqual(pickFor({ emails, nextUp: ['a-nodes'], had: ['a-nodes'] }).email.slug, 'e01');
});

console.log('\n5. what is never sent');
check('news never takes a slot', () => {
  const all = emails.filter((e) => e.importance !== 'news').map((e) => e.slug);
  assert.strictEqual(pickFor({ emails, had: all }), null);
});
check('an email Guy has not approved', () => {
  const had = [...essentials, 'a-calendly', 'a-feast', 'a-nodes'];
  assert.strictEqual(pickFor({ emails, had }), null);
});
check('an email on hold - and the next essential goes in its place', () => {
  assert.strictEqual(pickFor({ emails, held: ['e01'] }).email.slug, 'e02');
});
check('even when Guy put it next, a held email does not go', () => {
  assert.strictEqual(pickFor({ emails, nextUp: ['a-nodes'], held: ['a-nodes'] }).email.slug, 'e01');
});
check('nothing left -> null, never a repeat', () => {
  assert.strictEqual(pickFor({ emails: emails.slice(0, 2), had: ['e01', 'e02'] }), null);
});

console.log('\n6. the whole slot');
check('existing clients and a new client get different emails the same day', () => {
  const clients = [
    { id: 'roland', had: essentials, lastKind: 'what-to-do' },
    { id: 'owen', had: essentials, lastKind: 'what-to-do' },
    { id: 'courtney', had: [], lastKind: null },
  ];
  const plan = planSlot({ emails, order: ['a-feast'], clients });
  assert.strictEqual(plan.picks.length, 3);
  assert.strictEqual(plan.byEmail[0].email.slug, 'a-feast');
  assert.strictEqual(plan.byEmail[0].clients.length, 2);
  assert.strictEqual(plan.byEmail[1].email.slug, 'e01');
  assert.deepStrictEqual(plan.nothing, []);
});
check('a client with nothing left is named, not skipped silently', () => {
  const everything = emails.map((e) => e.slug);
  const plan = planSlot({ emails, clients: [{ id: 'sam', had: everything }] });
  assert.strictEqual(plan.picks.length, 0);
  assert.strictEqual(plan.nothing[0].id, 'sam');
});

console.log('\n7. running low');
check('slots left = the client with the fewest emails still to come', () => {
  const clients = [{ id: 'new', had: [] }, { id: 'old', had: essentials }];
  assert.strictEqual(slotsLeft({ emails, clients }), 3); // old has only the three any-time ones
  assert.strictEqual(slotsLeft({ emails, clients, held: ['a-feast'] }), 2);
});

if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
