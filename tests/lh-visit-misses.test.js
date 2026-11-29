// People a Linked Helper machine could not visit after three tries -> Guy is emailed their names
// (services/lhVisitMisses.js, 29 Nov 2026). Run: node tests/lh-visit-misses.test.js
const assert = require('assert');
const vm = require('../services/lhVisitMisses');

let failed = 0;
const results = [];
const check = async (label, fn) => {
  try { await fn(); results.push(`  ✓ ${label}`); }
  catch (e) { failed++; results.push(`  ✗ ${label}: ${e.message}`); }
};

const client = { clientId: 'Guy-Wilson', clientName: 'Guy Wilson' };
const tom = { slug: 'tom-wilson-2162a6ab', name: 'Tom Wilson', campaign: 'My own connections', tries: 3, last_failed_at: '2026-11-28T14:03:42Z' };

(async () => {
  await check('keeps only what it will print, and drops a row with no usable address', () => {
    const out = vm.cleanPeople([tom, { slug: '' }, null, 'x', { slug: 'a b<script>' }, { slug: '/danielzajc/', tries: 'lots' }]);
    assert.deepStrictEqual(out.map((p) => p.slug), ['tom-wilson-2162a6ab', 'danielzajc']);
    assert.strictEqual(out[0].tries, 3);
    assert.strictEqual(out[1].tries, null);
    assert.deepStrictEqual(vm.cleanPeople('nope'), []);
  });

  await check('never more than 50 people in one email', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ slug: `person-${i}` }));
    assert.strictEqual(vm.cleanPeople(many).length, 50);
  });

  await check('one person: named in the subject, link and campaign in the body', () => {
    const e = vm.missEmail({ clientName: 'Guy Wilson', people: vm.cleanPeople([tom]) });
    assert.strictEqual(e.subject, 'Linked Helper could not visit Tom Wilson (Guy Wilson)');
    assert.ok(e.text.includes('- Tom Wilson - https://www.linkedin.com/in/tom-wilson-2162a6ab/ (campaign "My own connections", 3 tries)'));
    assert.ok(e.text.includes('this person could not be visited'));
    assert.ok(e.html.includes('tom-wilson-2162a6ab'));
  });

  await check('several people: counted in the subject, one line each', () => {
    const e = vm.missEmail({ clientName: 'Steve Nelson', people: vm.cleanPeople([tom, { slug: 'danielzajc' }]) });
    assert.strictEqual(e.subject, 'Linked Helper could not visit 2 people (Steve Nelson)');
    assert.ok(e.text.includes('these people could not be visited'));
    assert.ok(e.text.includes('- https://www.linkedin.com/in/danielzajc/\n'));
  });

  await check('house style: no em or en dash anywhere in the email', () => {
    const e = vm.missEmail({ clientName: 'Guy Wilson', people: vm.cleanPeople([tom]) });
    assert.ok(!/[–—]/.test(e.subject + e.text));
  });

  await check('emails Guy once for the report, and says how many', async () => {
    const sent = [];
    const r = await vm.reportFromMachine(client, { people: [tom] }, { sendAlertEmail: async (...a) => { sent.push(a); return { success: true }; } });
    assert.deepStrictEqual(r, { ok: true, emailed: 1 });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0][2], null);                 // default recipient = Guy
    assert.ok(sent[0][3].text.includes('tom-wilson-2162a6ab'));
  });

  await check('nothing to say = no email, still ok', async () => {
    let n = 0;
    const r = await vm.reportFromMachine(client, { people: [] }, { sendAlertEmail: async () => { n++; } });
    assert.deepStrictEqual(r, { ok: true, emailed: 0 });
    assert.strictEqual(n, 0);
  });

  await check('a failed email is NOT ok, so the machine reports again', async () => {
    const r = await vm.reportFromMachine(client, { people: [tom] }, { sendAlertEmail: async () => ({ success: false, error: 'mailgun down' }) });
    assert.strictEqual(r.ok, false);
  });

  console.log(results.join('\n'));
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
})();
