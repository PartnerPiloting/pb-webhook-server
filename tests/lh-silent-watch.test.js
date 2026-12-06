/**
 * Tests for the silent-machine alert (services/lhSilentWatch.js, 7 Dec 2026).
 *
 * A built machine (has a report secret), on a client who is not paused, that has reported before
 * and has now been silent over an hour, alerts Guy ONCE (stamped before the email); the next
 * report clears the stamp and earns an all-clear. Never-reported and paused machines never alert.
 *
 * Pure functions plus injected senders - no Airtable, no Mailgun. Synthetic clients only.
 *
 * Run: node tests/lh-silent-watch.test.js
 */
const assert = require('assert');
const w = require('../services/lhSilentWatch');

let failures = 0;
const pending = [];
const check = (name, fn) => {
  const done = (e) => {
    if (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } else console.log(`  ✓ ${name}`);
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') pending.push(r.then(() => done(), done));
    else done();
  } catch (e) { done(e); }
};

const NOW = Date.parse('2026-12-05T09:00:00Z');            // Sat 5 Dec, 7pm Brisbane
const minsAgo = (m) => new Date(NOW - m * 60000).toISOString();
const row = (o) => ({ recordId: `rec${o.clientId}`, clientId: 'Test-A', name: 'Test A', status: 'Active', secret: true,
  lastSeen: minsAgo(3), alerted: null, address: 'linkedhelper 203.0.113.7', tailscale: 'lh-test-a 100.64.0.9', ...o });

console.log('silentMachines');
check('a machine heard from 3 minutes ago is fine', () => {
  assert.deepStrictEqual(w.silentMachines([row({})], NOW), []);
});
check('59 minutes is still fine (the nightly reboot, a slow cycle)', () => {
  assert.deepStrictEqual(w.silentMachines([row({ lastSeen: minsAgo(59) })], NOW), []);
});
check('88 minutes silent alerts', () => {
  const out = w.silentMachines([row({ lastSeen: minsAgo(88) })], NOW);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].name, 'Test A');
});
check('already alerted this episode does not alert again', () => {
  assert.deepStrictEqual(w.silentMachines([row({ lastSeen: minsAgo(600), alerted: minsAgo(500) })], NOW), []);
});
check('a machine that has never reported (still being built) never alerts', () => {
  assert.deepStrictEqual(w.silentMachines([row({ lastSeen: null })], NOW), []);
});
check('no report secret = no machine = never alerts', () => {
  assert.deepStrictEqual(w.silentMachines([row({ secret: false, lastSeen: minsAgo(9999) })], NOW), []);
});
check('a paused client never alerts', () => {
  assert.deepStrictEqual(w.silentMachines([row({ status: 'Paused', lastSeen: minsAgo(9999) })], NOW), []);
});
check('longest silent first', () => {
  const out = w.silentMachines([row({ clientId: 'A', name: 'A', lastSeen: minsAgo(90) }), row({ clientId: 'B', name: 'B', lastSeen: minsAgo(40000) })], NOW);
  assert.deepStrictEqual(out.map((m) => m.name), ['B', 'A']);
});

console.log('recoveryStep');
check('a report from a machine never alerted changes nothing', () => {
  const r = w.recoveryStep({ alertedAt: null, lastSeen: minsAgo(5), now: NOW });
  assert.deepStrictEqual(r.fields, {});
  assert.strictEqual(r.recovered, false);
});
check('a report after an alert clears the stamp and says how long it was dark', () => {
  const r = w.recoveryStep({ alertedAt: minsAgo(2000), lastSeen: minsAgo(2 * 24 * 60), now: NOW });
  assert.deepStrictEqual(r.fields, { 'Machine Silent Alerted': null });
  assert.strictEqual(r.recovered, true);
  assert.strictEqual(w.durationWords(r.silentMs), '2 days');
});

console.log('wording');
check('the alert names the machine, the Brisbane time, the gap and the addresses', () => {
  const [m] = w.silentMachines([row({ lastSeen: '2026-12-05T07:32:06Z' })], NOW);
  const { subject, html } = w.buildAlert([m], NOW);
  assert.strictEqual(subject, "Test A's Linked Helper machine has gone silent");
  assert.ok(html.includes('Sat 5 Dec'), html);
  assert.ok(/5:32\s?pm/.test(html), html);
  assert.ok(html.includes('Sat 5 Dec 5:32pm (88 minutes ago)'), html);
  assert.ok(html.includes('203.0.113.7') && html.includes('100.64.0.9'), html);
  assert.ok(!/[–—]/.test(html), 'no em or en dash');
});
check('several machines get one email', () => {
  const ms = w.silentMachines([row({ clientId: 'A', name: 'A', lastSeen: minsAgo(90) }), row({ clientId: 'B', name: 'B', lastSeen: minsAgo(900) })], NOW);
  assert.strictEqual(w.buildAlert(ms, NOW).subject, '2 Linked Helper machines have gone silent');
});
check('all-clear wording', () => {
  const { subject, text } = w.buildAllClear({ name: 'Test A', silentMs: 3 * 3600000 });
  assert.strictEqual(subject, "Test A's Linked Helper machine is reporting again");
  assert.ok(text.includes('after 3 hours of silence'), text);
});

console.log('runSilentWatch');
check('stamps before it emails, one email for everyone newly silent', async () => {
  const log = [];
  const r = await w.runSilentWatch({ deps: {
    now: NOW,
    rows: [row({ clientId: 'A', name: 'A', lastSeen: minsAgo(90) }), row({ clientId: 'B', name: 'B' })],
    stamp: async (m) => log.push(`stamp ${m.name}`),
    send: async (subject) => log.push(`send ${subject}`),
  } });
  assert.deepStrictEqual(log, ['stamp A', "send A's Linked Helper machine has gone silent"]);
  assert.strictEqual(r.emailed, true);
  assert.strictEqual(r.checked, 2);
});
check('a machine whose stamp fails is left out (told next pass, not every pass)', async () => {
  const sent = [];
  const r = await w.runSilentWatch({ deps: {
    now: NOW,
    rows: [row({ clientId: 'A', name: 'A', lastSeen: minsAgo(90) })],
    stamp: async () => { throw new Error('field missing'); },
    send: async (s) => sent.push(s),
  } });
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(r.emailed, false);
});
check('dry run stamps nothing and sends nothing', async () => {
  const calls = [];
  const r = await w.runSilentWatch({ dryRun: true, deps: {
    now: NOW, rows: [row({ lastSeen: minsAgo(90) })],
    stamp: async () => calls.push('stamp'), send: async () => calls.push('send'),
  } });
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(r.newlySilent.length, 1);
});
check('a quiet fleet sends nothing', async () => {
  const calls = [];
  const r = await w.runSilentWatch({ deps: { now: NOW, rows: [row({})], stamp: async () => calls.push(1), send: async () => calls.push(2) } });
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(r.emailed, false);
});

Promise.all(pending).then(() => {
  if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
  console.log('\nall passed');
});
