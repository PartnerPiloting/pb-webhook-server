/**
 * The supplier watch (services/supplierWatch.js) - stock and price for client machines.
 *
 *   node tests/supplier-watch.test.js
 *
 * No network: the suppliers' lists are faked. What matters is WHEN Guy is emailed - never on the
 * first reading, never on a one-pass wobble, always on a change seen twice, once for a list that
 * has been unreadable for a day - and that the pages and content/machine-suppliers.json agree.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sw = require('../services/supplierWatch');
const suppliers = require('../content/machine-suppliers.json');

let failures = 0;
const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name}\n    ${e.message}`); } };

// A fake internet: what each supplier's list says right now.
function world({ ovhStock = 'available', ovhPrice = 14, blOut = [], blPrice = 19.6, ovhDown = false, blDown = false } = {}) {
  const w = { ovhStock, ovhPrice, blOut, blPrice, ovhDown, blDown };
  w.fetchImpl = async (url) => {
    const json = (body) => ({ ok: true, json: async () => body });
    if (url === suppliers.ovh.stockUrl) {
      if (w.ovhDown) return { ok: false, status: 503 };
      return json({ datacenters: [{ datacenter: 'SYD', linuxStatus: w.ovhStock }, { datacenter: 'SGP', linuxStatus: 'available' }] });
    }
    if (url === suppliers.ovh.catalogueUrl) {
      if (w.ovhDown) return { ok: false, status: 503 };
      const p = (commitment, price) => ({ interval: 1, intervalUnit: 'month', capacities: ['renew'], commitment, price: Math.round(price * 1e8) });
      return json({ plans: [{ planCode: suppliers.ovh.planCode, pricings: [p(0, w.ovhPrice), p(6, w.ovhPrice * 0.95), p(12, w.ovhPrice * 0.85)] }] });
    }
    if (url === suppliers.binaryLane.sizesUrl) {
      if (w.blDown) return { ok: false, status: 500 };
      return json({ sizes: [{ slug: suppliers.binaryLane.slug, price_monthly: w.blPrice, regions: ['bne', 'syd', 'mel', 'per', 'adl', 'sin'], regions_out_of_stock: w.blOut }] });
    }
    throw new Error(`unexpected url ${url}`);
  };
  return w;
}
const ALL = ['bne', 'syd', 'mel', 'per', 'adl', 'sin'];

(async () => {
  console.log('supplier watch');

  await check('the first reading never emails, and says where to send a client', async () => {
    const store = sw.memoryStore(); const sent = [];
    const r = await sw.runSupplierWatch({ store, fetchImpl: world({ blOut: ALL }).fetchImpl, sendEmail: async (...a) => sent.push(a) });
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(r.current['ovh.stock'], 'in stock');
    assert.strictEqual(r.current['binaryLane.stock'], 'sold out');
    assert.ok(/OVH/.test(r.sendTo));
  });

  await check('OVH selling out emails once, on the second pass that sees it - not the first', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world({ blOut: ALL });
    const run = () => sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    await run();
    w.ovhStock = 'out-of-stock';
    await run(); assert.strictEqual(sent.length, 0, 'one pass is a wobble');
    const r = await run(); assert.strictEqual(sent.length, 1);
    assert.ok(/SOLD OUT/.test(sent[0][0]), sent[0][0]);
    assert.ok(/Vultr/.test(r.sendTo), 'both out -> Vultr');
    await run(); assert.strictEqual(sent.length, 1, 'no repeat while nothing changes');
  });

  await check('a one-pass wobble that goes back sends nothing', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world();
    const run = () => sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    await run(); w.ovhStock = 'out-of-stock'; await run(); w.ovhStock = 'available'; await run(); await run();
    assert.strictEqual(sent.length, 0);
  });

  await check('Binary Lane coming back names the cities, in words', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world({ ovhStock: 'out-of-stock', blOut: ALL });
    const run = () => sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    await run(); w.blOut = ['syd', 'mel', 'per', 'sin']; await run(); const r = await run();
    assert.strictEqual(sent.length, 1);
    assert.ok(/Brisbane/.test(sent[0][1]) && /Adelaide/.test(sent[0][1]), 'cities spelled out');
    assert.ok(!/\bbne\b/.test(sent[0][3].text), 'no airport codes in the email');
    assert.ok(/Binary Lane/.test(r.sendTo));
  });

  await check('a price that differs from what the pages state is reported, even on a fresh start', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world({ ovhPrice: 16.5 });
    const run = () => sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    await run(); assert.strictEqual(sent.length, 0);
    await run(); assert.strictEqual(sent.length, 1);
    assert.ok(/16\.50/.test(sent[0][1]) && /14\.00/.test(sent[0][1]), 'old and new price');
  });

  await check('a list unreadable for a day is reported once; a short outage is not', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world();
    const run = () => sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    await run(); w.blDown = true;
    for (let i = 0; i < sw.UNREADABLE_PASSES - 1; i++) await run();
    assert.strictEqual(sent.length, 0);
    await run(); assert.strictEqual(sent.length, 1); assert.ok(/unreadable/.test(sent[0][1]));
    await run(); await run(); assert.strictEqual(sent.length, 1, 'said once');
  });

  await check('dry run changes nothing Guy would see', async () => {
    const store = sw.memoryStore(); const sent = []; const w = world();
    await sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    w.ovhStock = 'out-of-stock';
    await sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    const r = await sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, dryRun: true, sendEmail: async (...a) => sent.push(a) });
    assert.strictEqual(sent.length, 0); assert.strictEqual(r.changes.length, 1);
    const fresh = await sw.runSupplierWatch({ store: sw.memoryStore(), fetchImpl: world().fetchImpl, dryRun: true });
    assert.ok(/OVH/.test(fresh.sendTo) && fresh.current['ovh.stock'] === 'in stock', 'a dry run on an empty store still says what is true now');
    await sw.runSupplierWatch({ store, fetchImpl: w.fetchImpl, sendEmail: async (...a) => sent.push(a) });
    assert.strictEqual(sent.length, 1, 'the real pass after a dry run still emails');
  });

  await check('the screen check emails when the page stops matching, and once when it matches again', async () => {
    const store = sw.memoryStore(); const sent = [];
    const send = async (...a) => sent.push(a);
    await sw.reportScreenCheck({ problems: [] }, { store, sendEmail: send }); assert.strictEqual(sent.length, 0);
    await sw.reportScreenCheck({ problems: ['"No commitment" is not on the page'] }, { store, sendEmail: send }); assert.strictEqual(sent.length, 1);
    await sw.reportScreenCheck({ problems: ['"No commitment" is not on the page'] }, { store, sendEmail: send }); assert.strictEqual(sent.length, 1, 'same finding, no repeat');
    await sw.reportScreenCheck({ problems: [] }, { store, sendEmail: send }); assert.strictEqual(sent.length, 2);
  });

  await check('the pages state the prices this file states', () => {
    const root = path.join(__dirname, '..');
    const page = fs.readFileSync(path.join(root, 'content/site/your-machine.html'), 'utf8');
    const playbook = fs.readFileSync(path.join(root, 'docs/client-playbook.md'), 'utf8');
    const ex = suppliers.ovh.priceExGst.toFixed(2); const inc = suppliers.ovh.priceIncGst.toFixed(2);
    assert.ok(page.includes(`A$${ex}`) && page.includes(`A$${inc}`), `renting page should state A$${ex} and A$${inc}`);
    assert.ok(playbook.includes(`$${ex} a month`) && playbook.includes(`$${inc}`), `playbook topic should state $${ex} and $${inc}`);
    assert.ok(page.includes(`$${suppliers.binaryLane.priceExGst.toFixed(2)}`), 'renting page should state the Binary Lane price');
    assert.ok(Math.abs(suppliers.ovh.priceExGst * 1.1 - suppliers.ovh.priceIncGst) < 0.005, 'OVH inc GST = ex x 1.1');
    for (const p of suppliers.pages) assert.ok(fs.existsSync(path.join(root, p)), `missing ${p}`);
  });

  await check('every word the screen check looks for is in the steps clients are given', () => {
    const playbook = fs.readFileSync(path.join(__dirname, '..', 'docs/client-playbook.md'), 'utf8');
    for (const w of ['No commitment', 'Asia/Oceania', 'Australia - Sydney', 'Ubuntu', 'Continue order', 'Commitment period', 'Choose your options', 'Choose your image']) {
      assert.ok(suppliers.ovh.screen.mustShow.some((m) => m.includes(w)), `the check does not look for "${w}"`);
      assert.ok(playbook.includes(w), `the playbook topic no longer says "${w}"`);
    }
  });

  await check('the screen check: a matching page is clean; a moved button, a changed default and a broken page are each said plainly', () => {
    const { findProblems } = require('../scripts/check-supplier-screens');
    const screen = suppliers.ovh.screen;
    const good = `${screen.mustShow.join(' | ')} | 6 months | 12 months | Available now | order box: Commitment 12 months`;
    assert.deepStrictEqual(findProblems(good, screen), []);
    const moved = findProblems(good.replace('Continue order', 'Proceed to checkout'), screen);
    assert.strictEqual(moved.length, 1); assert.ok(/Continue order/.test(moved[0]));
    const flipped = `${screen.mustShow.join(' | ')} | 6 months | 12 months | Available now | order box: Commitment No commitment`;
    assert.ok(findProblems(flipped, screen).some((p) => /STARTS on "No commitment"/.test(p)));
    const broken = findProblems('Access denied', screen);
    assert.strictEqual(broken.length, 1); assert.ok(/did not show/.test(broken[0]));
  });

  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
