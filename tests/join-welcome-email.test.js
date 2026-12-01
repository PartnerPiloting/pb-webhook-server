// The welcome email a new joiner gets (services/joinWelcomeEmail.js).
//   node tests/join-welcome-email.test.js
const assert = require('assert');
const journey = require('../content/client-journey.json');
const { buildWelcomeEmail, sessionWhen } = require('../services/joinWelcomeEmail');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log('ok  ', name); } catch (e) { failures++; console.log('FAIL', name, '-', e.message); } };

const base = { firstName: 'Pat', portalUrl: 'https://portal.knowaguy.com.au/?token=abc', setupUrl: 'https://portal.knowaguy.com.au/my-wingguy/setup?token=abc', connectUrl: 'https://portal.knowaguy.com.au/setup?token=abc#connect-claude' };
const booked = buildWelcomeEmail({ ...base, meeting: { start: '2026-12-02T00:00:00Z', end: '2026-12-02T01:00:00Z' } });
const open = buildWelcomeEmail({ ...base, meeting: null });

check('every stop links its own section, in order', () => {
  const at = journey.stops.map((s) => booked.html.indexOf(`your-first-weeks#${s.key}"`));
  at.forEach((p, i) => assert.ok(p > 0, journey.stops[i].key));
  assert.deepStrictEqual([...at].sort((a, b) => a - b), at);
});
check('stop names come from the journey file', () => {
  journey.stops.forEach((s) => assert.ok(booked.html.includes(s.name.replace(/&/g, '&amp;')), s.name));
});
check('booked: names the session, never asks for times', () => {
  assert.ok(booked.html.includes('Wednesday 2 December, 10 to 11am'), 'session time');
  assert.ok(!/reply with a couple of times/i.test(booked.html));
});
check('not booked: asks for times', () => assert.ok(/reply with a couple of times/i.test(open.html)));
check('login, setup and head-start links present', () => {
  for (const u of [base.portalUrl, base.setupUrl, base.connectUrl, 'knowaguy.com.au/connect-wingguy', 'knowaguy.com.au/your-claude-key', 'knowaguy.com.au/what-wingguy-can-do']) {
    assert.ok(booked.html.includes(u.replace(/&/g, '&amp;')), u);
  }
});
check('house style: no em/en dash, Gmail blue links, signs off as (I know a) Guy', () => {
  assert.ok(!/[–—]/.test(booked.html + booked.subject + open.html + open.subject));
  assert.ok(booked.html.includes('color:#1155CC;'));
  assert.ok(booked.html.includes('Cheers,<br>(I know a) Guy'));
});
check('session times read naturally', () => {
  const tz = 'Australia/Brisbane';
  assert.strictEqual(sessionWhen({ start: '2026-12-03T23:30:00Z', end: '2026-12-04T00:00:00Z' }, tz), 'Friday 4 December, 9:30 to 10am');
  assert.strictEqual(sessionWhen({ start: '2026-12-04T01:30:00Z', end: '2026-12-04T02:30:00Z' }, tz), 'Friday 4 December, 11:30am to 12:30pm');
  assert.strictEqual(sessionWhen(null, tz), null);
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
