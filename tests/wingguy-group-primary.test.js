/**
 * Guard for "a group reply goes out on the record of the person being answered" (Guy, 1 Dec 2026).
 *
 * What happened: a client introduced a new person to Guy in a three-person LinkedIn chat. The new
 * person answered last. /wg drafted "Hi <new person>" - with the INTRODUCER's email in the invite
 * line and the times on the introducer's clock, because the browser had sent the introducer as the
 * person being replied to and left the new person off the list of people in the chat. The model
 * noticed and said so; the invite line is written by code from the record, so the model lost.
 *
 * The fix is on the SERVER only, on purpose - no extension release (Guy, 1 Dec 2026):
 *   services/wingguyGroupPrimary.js - the conversation decides who is being answered. When it
 *   disagrees with the browser, the turn is re-pointed BEFORE any record is read, and the address
 *   the panel looked up (for the wrong person) is thrown away.
 *
 * Contracts:
 *   1. Introducer sent as primary, new person spoke last and is NOT on the list -> re-pointed, added
 *      to the list, no profile link, and nothing read for the introducer survives.
 *   2. New person IS on the list -> their own link and full name are used.
 *   3. The browser was right -> nothing changes.
 *   4. The coach's own newest message is skipped: it is still the new person being answered.
 *   5. Not a group -> nothing changes, whoever spoke.
 *   6. A newest message with no readable sender -> nothing changes (cannot tell).
 *   7. Same first name, different surname = two people. Short name + full name = one person.
 *   8. Nobody but the coach has spoken -> nothing changes.
 *   9. With no address the code-written invite line ASKS for one - it never names one.
 *  10. The chat route calls the check before the record lookup and drops the panel's address.
 * Synthetic names only. Run: node tests/wingguy-group-primary.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { correctGroupPrimary, samePerson } = require('../services/wingguyGroupPrimary');
const { withInviteLine } = require('../services/wingguyChat');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

const COACH = 'Guy Wilson';
const INTRODUCER = { name: 'Rowan Introducer', profileUrl: 'https://www.linkedin.com/in/rowan-introducer' };
const profileFor = (participants, extra = {}) => ({
  name: INTRODUCER.name,
  profileUrl: INTRODUCER.profileUrl,
  headline: 'Introducer headline',
  location: 'Katoomba, New South Wales, Australia',
  about: 'About the introducer',
  group: { title: 'An introduction', participants, replyTo: INTRODUCER.name },
  ...extra,
});
const THREAD = [
  { sender: 'Rowan Introducer', text: 'Hi Jo, introducing Guy.' },
  { sender: 'Guy Wilson', text: 'Hi Jo, great to meet you.' },
  { sender: 'Jo Newperson', text: 'Would love to catch up - how about Wednesday?' },
];

console.log('wingguy-group-primary');

check('1. new person spoke last and is not on the list -> re-pointed, added, nothing of the introducer kept', () => {
  const r = correctGroupPrimary({ profile: profileFor([INTRODUCER]), conversation: THREAD, coachName: COACH });
  assert.strictEqual(r.corrected, true);
  assert.strictEqual(r.was, 'Rowan Introducer');
  assert.strictEqual(r.profile.name, 'Jo Newperson');
  assert.strictEqual(r.profile.profileUrl, '', 'the introducer\'s link must not ride along');
  assert.strictEqual(r.profile.location, '', 'the introducer\'s location would pick the wrong clock');
  assert.strictEqual(r.profile.headline, '');
  assert.strictEqual(r.profile.about, '');
  assert.deepStrictEqual(r.profile.group.participants.map((p) => p.name), ['Rowan Introducer', 'Jo Newperson']);
  assert.strictEqual(r.profile.group.replyTo, 'Jo Newperson');
});

check('2. new person is on the list -> their own link and full name', () => {
  const jo = { name: 'Jo Newperson', profileUrl: 'https://www.linkedin.com/in/jo-newperson' };
  const short = [...THREAD.slice(0, 2), { sender: 'Jo', text: 'Wednesday suits.' }];
  const r = correctGroupPrimary({ profile: profileFor([INTRODUCER, jo]), conversation: short, coachName: COACH });
  assert.strictEqual(r.corrected, true);
  assert.strictEqual(r.profile.name, 'Jo Newperson');
  assert.strictEqual(r.profile.profileUrl, jo.profileUrl);
  assert.strictEqual(r.profile.group.participants.length, 2, 'nobody is added twice');
});

check('3. the browser was right -> untouched', () => {
  const p = profileFor([INTRODUCER]);
  const r = correctGroupPrimary({ profile: p, conversation: THREAD.slice(0, 2), coachName: COACH });
  assert.strictEqual(r.corrected, false);
  assert.strictEqual(r.profile, p);
});

check('4. the coach\'s own newest message is skipped', () => {
  const after = [...THREAD, { sender: 'Guy Wilson', text: 'Both days work for me.' }, { sender: 'You', text: 'One more thing.' }];
  const r = correctGroupPrimary({ profile: profileFor([INTRODUCER]), conversation: after, coachName: COACH });
  assert.strictEqual(r.corrected, true);
  assert.strictEqual(r.profile.name, 'Jo Newperson');
});

check('5. not a group -> untouched', () => {
  const p = { name: 'Rowan Introducer', profileUrl: INTRODUCER.profileUrl, location: 'Katoomba' };
  const r = correctGroupPrimary({ profile: p, conversation: THREAD, coachName: COACH });
  assert.strictEqual(r.corrected, false);
  assert.strictEqual(r.profile, p);
});

check('6. newest message has no readable sender -> untouched', () => {
  for (const sender of ['', 'Unknown', undefined]) {
    const r = correctGroupPrimary({ profile: profileFor([INTRODUCER]), conversation: [...THREAD, { sender, text: 'Hello' }], coachName: COACH });
    assert.strictEqual(r.corrected, false, `sender ${JSON.stringify(sender)}`);
  }
});

check('7. same first name + different surname = two people; short + full name = one', () => {
  assert.strictEqual(samePerson('Jo Newperson', 'Jo Otherperson'), false);
  assert.strictEqual(samePerson('Jo', 'Jo Newperson'), true);
  assert.strictEqual(samePerson('jo newperson.', 'Jo Newperson'), true);
  assert.strictEqual(samePerson('Jo', 'Joanne Newperson'), false, 'a prefix of a WORD is not a match');
  const r = correctGroupPrimary({
    profile: profileFor([{ name: 'Jo Otherperson', profileUrl: 'https://www.linkedin.com/in/jo-other' }], { name: 'Jo Otherperson', profileUrl: 'https://www.linkedin.com/in/jo-other' }),
    conversation: THREAD, coachName: COACH,
  });
  assert.strictEqual(r.corrected, true);
  assert.strictEqual(r.profile.name, 'Jo Newperson');
  assert.strictEqual(r.profile.profileUrl, '');
});

check('8. only the coach has spoken -> untouched', () => {
  const r = correctGroupPrimary({ profile: profileFor([INTRODUCER]), conversation: [{ sender: 'Guy Wilson', text: 'Hello both' }], coachName: COACH });
  assert.strictEqual(r.corrected, false);
});

check('9. no address -> the invite line asks for one and names none', () => {
  const line = withInviteLine('', '');
  assert.ok(/email/i.test(line), line);
  assert.ok(!/@/.test(line), `no address may appear: ${line}`);
});

const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'wingguyRoutes.js'), 'utf8');
check('10. the chat route checks before the record lookup and drops the panel address', () => {
  const at = routeSrc.indexOf('correctGroupPrimary({ profile, conversation');
  const enrich = routeSrc.indexOf('enrichProfileFromPortal(req, primary.profile)');
  assert.ok(at > 0, 'the chat route must call correctGroupPrimary');
  assert.ok(enrich > at, 'the record lookup must run on the corrected profile');
  assert.ok(/enriched\._leadEmail\) \|\| \(primary\.corrected \? '' : leadEmail\)/.test(routeSrc), 'a re-pointed turn must not take the panel\'s address');
});

if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
