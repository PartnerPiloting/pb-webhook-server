/**
 * Every client's introductions, both ways (Guy, 10 Dec 2026) - the pure parts of
 * services/introductionsLog.js, services/introductionMatcher.js and the search ranking in
 * services/wingguyIntroductionsMcp.js.
 *
 * The case behind it: David Gould's own tracker found four introductions he had made and never
 * recorded, and Guy's Claude said David had introduced nobody to Guy when he had introduced four.
 *
 * Pure logic only - no mailbox, no database, no model.
 * Run: node tests/introductions-log.test.js
 */
const assert = require('assert');
const log = require('../services/introductionsLog');
const matcher = require('../services/introductionMatcher');
const { patternsFor, rankPeople } = require('../services/wingguyIntroductionsMcp');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

const david = new Set(['dajomigo@gmail.com']);
const msg = (o) => ({
  id: o.id || 'm1', threadId: o.threadId || 't1', subject: o.subject || '', snippet: o.snippet || '',
  date: o.date || '2026-12-07T08:00:00Z', fromEmail: o.from,
  toEmails: o.to || [], ccEmails: o.cc || [],
  parties: [o.from, ...(o.to || []), ...(o.cc || [])].map((e) => ({ email: e, name: (o.names || {})[e] || null })),
});

console.log('detectFromMessage - an introduction the client sent');

check('David introduces Guy and Ashley -> made, named from the headers', () => {
  const r = log.detectFromMessage(msg({
    from: 'dajomigo@gmail.com', to: ['guy@knowaguy.com.au', 'ashley@acme.com.au'],
    subject: 'Introducing Ashley Davis', names: { 'guy@knowaguy.com.au': 'Guy Wilson', 'ashley@acme.com.au': 'Ashley Davis' },
  }), david);
  assert.strictEqual(r.kind, 'made');
  assert.deepStrictEqual([r.a.name, r.b.name], ['Guy Wilson', 'Ashley Davis']);
});

check('one person on cc still makes two', () => {
  const r = log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@x.com'], cc: ['b@y.com'], subject: 'You two should meet' }), david);
  assert.strictEqual(r && r.kind, 'made');
});

check('a name missing from the header comes from the address', () => {
  assert.strictEqual(log.displayName({ email: 'hasan.sharif@naturalvelocity.ai' }), 'Hasan Sharif');
});

check('three people is a group email, not an introduction', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@x.com', 'b@y.com', 'c@z.com'], subject: 'Introductions all round' }), david), null);
});

check('two colleagues at one company is not an introduction', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@acme.com', 'b@acme.com'], subject: 'Introduction to the project' }), david), null);
});

check('two gmail addresses are NOT treated as colleagues', () => {
  assert.ok(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@gmail.com', 'b@gmail.com'], subject: 'Introducing you two' }), david));
});

check('no introduction words -> nothing', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@x.com', 'b@y.com'], subject: 'Lunch on Friday' }), david), null);
});

check('the words in the body snippet are enough', () => {
  assert.ok(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@x.com', 'b@y.com'], subject: 'Hi both', snippet: 'I wanted to put you in touch' }), david));
});

check('a reply ("Re: Introducing ...") is never the introduction itself', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'dajomigo@gmail.com', to: ['a@x.com', 'b@y.com'], subject: 'Re: Introducing Owen and David' }), david), null);
});

console.log('\ndetectFromMessage - an introduction made TO the client');

check('Guy introduces Owen to David -> received, introducer Guy, person Owen', () => {
  const r = log.detectFromMessage(msg({
    from: 'guy@knowaguy.com.au', to: ['owen@pyrah.example', 'dajomigo@gmail.com'],
    subject: 'Introducing Owen and David', names: { 'guy@knowaguy.com.au': 'Guy Wilson', 'owen@pyrah.example': 'Owen Pyrah' },
  }), david);
  assert.strictEqual(r.kind, 'received');
  assert.strictEqual(r.introducer.name, 'Guy Wilson');
  assert.strictEqual(r.person.name, 'Owen Pyrah');
});

check('the client not on it -> nothing', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'guy@knowaguy.com.au', to: ['a@x.com', 'b@y.com'], subject: 'Introducing' }), david), null);
});

check('a colleague handing over to their own colleague is not an introduction', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'sam@acme.com', to: ['dajomigo@gmail.com'], cc: ['jo@acme.com'], subject: 'Introducing Jo, your new account manager' }), david), null);
});

check('a calendar invite for an "Introduction call" is not an introduction', () => {
  assert.strictEqual(log.detectFromMessage(msg({ from: 'calendar-notification@google.com', to: ['dajomigo@gmail.com', 'a@x.com'], subject: 'Invitation: Introduction - David and Ann @ Wed 16 Dec' }), david), null);
  assert.strictEqual(log.detectFromMessage(msg({ from: 'noreply@zoom.us', to: ['dajomigo@gmail.com', 'a@x.com'], subject: 'Introduction call scheduled' }), david), null);
});

console.log('\nintroductionsIn - one per thread');

check('the first email in a thread is the introduction; the replies are not counted again', () => {
  const found = log.introductionsIn([
    msg({ id: '2', threadId: 'T', date: '2026-12-09T10:00:00Z', from: 'owen@pyrah.example', to: ['dajomigo@gmail.com', 'guy@knowaguy.com.au'], subject: 'Introducing Owen and David' }),
    msg({ id: '1', threadId: 'T', date: '2026-12-09T09:00:00Z', from: 'guy@knowaguy.com.au', to: ['owen@pyrah.example', 'dajomigo@gmail.com'], subject: 'Introducing Owen and David' }),
  ], david);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].introducer.email, 'guy@knowaguy.com.au');
});

console.log('\ndetectDraft');

check('any two people introduced by a client counts - no "must be Guy\'s client" rule', () => {
  const r = log.detectDraft({ recipients: [{ email: 'a@x.com', name: 'Ann Lee' }, { email: 'b@y.com', name: 'Bo Chan' }], subject: 'Introducing Ann and Bo', selfEmails: david });
  assert.deepStrictEqual([r.a.name, r.b.name], ['Ann Lee', 'Bo Chan']);
});

check('a reply on an email both were already on is not the client introducing them', () => {
  const r = log.detectDraft({
    recipients: [{ email: 'a@x.com' }, { email: 'b@y.com' }], subject: 'Re: Introducing', selfEmails: david,
    repliedTo: { from: 'a@x.com', to: 'dajomigo@gmail.com, b@y.com' },
  });
  assert.strictEqual(r, null);
});

console.log('\npairCovered - never suggest a pair twice');

const rows = [
  { kind: 'made', a_name: 'Hasan Sharif', a_email: 'hasan@nv.ai', b_name: 'Guy Wilson', b_email: 'guy@knowaguy.com.au', status: 'made' },
  { kind: 'received', introducer_name: 'Guy Wilson', introducer_email: 'guy@knowaguy.com.au', a_name: 'Owen Pyrah', a_email: 'owen@pyrah.example' },
  { kind: 'skip', a_name: 'Pip Meecham', a_email: null, b_name: 'Adam Nixon', b_email: null },
];
check('a made pair is covered either way round', () => {
  assert.ok(log.pairCovered(rows, { name: 'Guy Wilson', email: 'guy@knowaguy.com.au' }, { name: 'Hasan Sharif', email: 'hasan@nv.ai' }));
});
check('the introducer and the person they introduced are covered', () => {
  assert.ok(log.pairCovered(rows, { name: 'Owen Pyrah', email: 'owen@pyrah.example' }, { name: 'Guy Wilson', email: 'guy@knowaguy.com.au' }));
});
check('a turned-down pair is covered by name alone', () => {
  assert.ok(log.pairCovered(rows, { name: 'adam nixon' }, { name: 'Pip Meecham' }));
});
check('a new pair is not covered', () => {
  assert.strictEqual(log.pairCovered(rows, { name: 'Pip Meecham' }, { name: 'Troy Flower' }), null);
});
check('two people sharing a first name are not the same person', () => {
  assert.strictEqual(log.samePerson({ name: 'David Gray' }, null, 'David Gould'), false);
});

console.log('\nrowMentions');
check('"who has Guy introduced to me?" finds the introducer side', () => {
  assert.ok(log.rowMentions(rows[1], 'guy'));
  assert.ok(!log.rowMentions(rows[2], 'guy'));
});

console.log('\nmatcher');

check('the other person\'s name comes from the call title', () => {
  assert.strictEqual(matcher.nameFromTitle('Adam Nixon & David Gould', 'David Gould'), 'Adam Nixon');
  assert.strictEqual(matcher.nameFromTitle('David Gould and Margie Hare', 'David Gould'), 'Margie Hare');
  assert.strictEqual(matcher.nameFromTitle('30 Min Call with Matthew and David Gould', 'David Gould'), 'Matthew');
  assert.strictEqual(matcher.nameFromTitle('David Gould & Guy Wilson - VPS recovery and LinkedIn tooling', 'David Gould'), 'Guy Wilson');
  assert.strictEqual(matcher.nameFromTitle('inCruises Meeting', 'David Gould'), null);
});

const profiles = [
  { lead_id: 'r1', name: 'Ann Lee', email: 'ann@x.com' },
  { lead_id: 'r2', name: 'Bo Chan', email: 'bo@y.com' },
  { lead_id: 'r3', name: 'Pip Meecham' },
  { lead_id: 'r4', name: 'Adam Nixon' },
  { lead_id: 'r5', name: 'Troy Flower' },
];
check('suggestions: unknown numbers, a person with themselves, covered pairs and repeats are struck out', () => {
  const out = matcher.filterSuggestions([
    { a: 1, b: 1, why: 'self' },
    { a: 3, b: 4, why: 'turned down before' },
    { a: 1, b: 9, why: 'no such person' },
    { a: 1, b: 2, why: 'good' },
    { a: 2, b: 5, why: 'Bo already used' },
    { a: 3, b: 5, why: 'also good' },
  ], profiles, rows);
  assert.deepStrictEqual(out.map((s) => s.why), ['good', 'also good']);
});
check('suggestions are capped', () => {
  assert.strictEqual(matcher.filterSuggestions([{ a: 1, b: 2 }, { a: 3, b: 5 }], profiles, [], 1).length, 1);
});
check('the model\'s JSON is read even with words around it', () => {
  assert.deepStrictEqual(matcher.parseJson('Here you go: {"suggestions": []} thanks'), { suggestions: [] });
  assert.strictEqual(matcher.parseJson('no json'), null);
});

console.log('\nsearch people');

check('terms become literal ILIKE patterns', () => {
  assert.deepStrictEqual(patternsFor(['hotel', ' 100%_sure ', 'x']), ['%hotel%', '%100\\%\\_sure%']);
});
check('people from calls first, then leads, then connections; only matches', () => {
  const ranked = rankPeople(
    [
      { name: 'Conn Hotel', headline: 'Hotel GM', lead_record_id: null, linkedin_slug: 'connhotel', sources: ['linkedin'] },
      { name: 'Lee Venue', headline: 'Venue manager', lead_record_id: 'recL', sources: ['lead'] },
      { name: 'Nobody', headline: 'Plumber', lead_record_id: null, linkedin_slug: 'plumb', sources: ['linkedin'] },
      { name: 'Call Person', headline: 'Ops', lead_record_id: 'recC', sources: ['lead'] },
    ],
    [{ lead_id: 'recC', name: 'Call Person', headline: 'Ops', about: 'runs hospitality groups', last_call: '2026-12-01' }],
    patternsFor(['hotel', 'venue', 'hospitality']),
  );
  assert.deepStrictEqual(ranked.map((p) => p.name), ['Call Person', 'Lee Venue', 'Conn Hotel']);
});

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
