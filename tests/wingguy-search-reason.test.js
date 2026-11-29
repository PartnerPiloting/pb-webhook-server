// /wg on someone the coach brought in from a search of their own connections (docs/CONNECTIONS-SEARCH-BUILD-PLAN.md
// step 4, 29 Nov 2026). The coach's reason becomes the small ask; the share link waits for a yes.
// Run: node tests/wingguy-search-reason.test.js

const assert = require('assert');
const { searchReasonLine, carriesShareLink, runWingguyChatTurn } = require('../services/wingguyChat');

let failed = 0;
const check = (label, fn) => {
  try { fn(); console.log(`  ✓ ${label}`); }
  catch (e) { failed++; console.log(`  ✗ ${label}: ${e.message}`); }
};

const REASON = "Accountants I'd like to swap referrals with";
const LINK = 'https://guywilson.example.com/referral-circle';

console.log('searchReasonLine');
check('first message: names the reason, asks for one small ask, holds the link back', () => {
  const l = searchReasonLine({ reason: REASON, shareLink: LINK, leadName: 'Priya Patel', spoken: false });
  assert.ok(/WHY THE COACH PICKED PRIYA/.test(l) && l.includes(REASON) && /ONE small ask/.test(l) && /must NOT go in this message/.test(l), l);
});
check('first message with no link: no link talk at all', () => {
  const l = searchReasonLine({ reason: REASON, shareLink: '', leadName: 'Priya', spoken: false });
  assert.ok(!/link to share/.test(l), l);
});
check('after they reply: the link goes in only on a yes', () => {
  const l = searchReasonLine({ reason: REASON, shareLink: LINK, leadName: 'Priya', spoken: true });
  assert.ok(/says yes/.test(l) && l.includes(LINK) && /do NOT send the link/.test(l), l);
});
check('not from a search = no line', () => assert.strictEqual(searchReasonLine({ reason: '', leadName: 'Priya' }), ''));

console.log('carriesShareLink');
for (const t of [`see ${LINK}`, 'see guywilson.example.com/referral-circle', 'see www.guywilson.example.com/referral-circle/', 'SEE HTTP://GUYWILSON.EXAMPLE.COM/REFERRAL-CIRCLE']) {
  check(`catches "${t}"`, () => assert.ok(carriesShareLink(t, LINK)));
}
check('leaves a draft without it alone', () => assert.strictEqual(carriesShareLink('Worth a quick chat about referrals?', LINK), null));
check('no share link = nothing to catch', () => assert.strictEqual(carriesShareLink(`see ${LINK}`, ''), null));

console.log('wired through runWingguyChatTurn');
(async () => {
  const withLink = `Hi Priya,\n\nYour post on succession planning was a good read.\n\nI've put together a referral circle for accountants - details here: ${LINK}\n\nCheers,\nGuy`;
  const good = 'Hi Priya,\n\nYour post on succession planning was a good read.\n\nI am putting together a small referral circle for accountants - would it be useful if I told you a bit more?\n\nCheers,\nGuy';
  const make = (first, second) => {
    const seen = { system: '', results: [] };
    let call = 0;
    const client = { messages: { create: async (req) => {
      call++;
      if (call === 1) seen.system = (req.system || []).map((b) => b.text).join('\n');
      const last = req.messages[req.messages.length - 1];
      if (last && Array.isArray(last.content)) last.content.filter((b) => b.type === 'tool_result').forEach((b) => seen.results.push(String(b.content)));
      if (call === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'propose_message', input: { message: first } }] };
      if (call === 2 && second && seen.results.some((t) => /REJECTED/.test(t))) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't2', name: 'propose_message', input: { message: second } }] };
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
    } } };
    return { client, seen };
  };
  const coach = { clientId: 'Guy-Wilson', clientName: 'Guy Wilson', timezone: 'Australia/Brisbane' };
  const profile = { name: 'Priya Patel', _searchReason: REASON, _shareLink: LINK };
  try {
    const a = make(withLink, good);
    const r = await runWingguyChatTurn({ coach, profile, conversation: [], leadEmail: '', messages: [{ role: 'user', content: '(kickoff)' }], deps: { client: a.client, getVariables: async () => [] } });
    check('the context carried the reason', () => assert.ok(a.seen.system.includes(REASON) && /WHY THE COACH PICKED/.test(a.seen.system)));
    check('a first message with the link was refused, with the reason', () => assert.ok(a.seen.results.some((t) => /REJECTED/.test(t) && /share link/.test(t)), a.seen.results.join(' | ')));
    check('the redraft without the link became the draft', () => assert.strictEqual(r.draft, good));

    const yes = 'Hi Priya,\n\nGreat - here it is: ' + LINK + '\n\nCheers,\nGuy';
    const b = make(yes, null);
    const convo = [{ sender: 'Guy Wilson', text: good }, { sender: 'Priya Patel', text: 'Yes please, send me the details.' }];
    const r2 = await runWingguyChatTurn({ coach, profile, conversation: convo, leadEmail: '', messages: [{ role: 'user', content: '(kickoff)' }], deps: { client: b.client, getVariables: async () => [] } });
    check('once they have said yes, the link is allowed through', () => assert.strictEqual(r2.draft, yes));
    check('...and the context told the model the link goes in on a yes', () => assert.ok(/CAME FROM THE COACH'S SEARCH/.test(b.seen.system) && b.seen.system.includes(LINK)));

    const c = make(withLink, null);
    const r3 = await runWingguyChatTurn({ coach, profile: { name: 'Priya Patel' }, conversation: [], leadEmail: '', messages: [{ role: 'user', content: '(kickoff)' }], deps: { client: c.client, getVariables: async () => [] } });
    check('someone NOT from a search is untouched (no reason line, no link guard)', () => assert.ok(!/WHY THE COACH PICKED/.test(c.seen.system) && r3.draft === withLink));
  } catch (e) {
    failed++;
    console.log(`  ✗ wired test threw: ${e.stack}`);
  }
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
