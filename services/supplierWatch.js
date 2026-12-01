/**
 * The supplier watch - is there a machine to rent today, and does it still cost what the pages say?
 *
 * WHY IT EXISTS. On 1 December 2026 Binary Lane was sold out of every size in every city, and the
 * only reason anyone knew was that Guy happened to look. The client pages were walking people to a
 * supplier with nothing to sell. The same day the pages were rewritten around three suppliers in
 * order (content/machine-suppliers.json) - OVH, Binary Lane, Vultr - which only helps if somebody
 * knows which of them has stock.
 *
 * WHAT IT READS, once an hour, with no login:
 *   - OVH's own availability list for the plan clients are sent to, in Sydney
 *   - OVH's public price list for that plan (monthly, no commitment) and the commitments offered
 *   - Binary Lane's size list: which Australian cities have the 2 vCPU plan, and its price
 *
 * WHEN IT EMAILS GUY. Only when something changes: a supplier sells out or comes back, a price moves
 * away from what the pages state, or a list has been unreadable for a day. A value must be seen on
 * two passes running before it counts, so an hour's wobble on a stock list does not send mail.
 * No change sends nothing - an alert that arrives every day stops being read.
 *
 * It cannot see the order SCREENS (they are drawn in the browser). That is the job of
 * scripts/check-supplier-screens.js, which reports here through reportScreenCheck().
 *
 * Read-only towards the suppliers. Kill switch: SUPPLIER_WATCH=off.
 */

const { createSafeLogger } = require('../utils/loggerHelper');

const log = createSafeLogger({ module: 'supplierWatch' });

const PASS_INTERVAL_MS = 60 * 60 * 1000;
// A list that cannot be read is not "no change". After a day of failures Guy is told, once.
const UNREADABLE_PASSES = 24;

function loadSuppliers() {
  return require('../content/machine-suppliers.json');
}

async function getJson(fetchImpl, url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the suppliers say right now. Every fact is a short string so two readings compare with ===.
 * A list that could not be read leaves its facts out and is named in `unreadable`.
 */
async function readFacts({ fetchImpl = fetch, suppliers = loadSuppliers() } = {}) {
  const facts = {};
  const unreadable = [];
  const { ovh, binaryLane } = suppliers;

  try {
    const j = await getJson(fetchImpl, ovh.stockUrl);
    const dc = (j.datacenters || []).find((d) => d.datacenter === ovh.datacenter);
    if (!dc) throw new Error(`no ${ovh.datacenter} entry`);
    facts['ovh.stock'] = dc.linuxStatus === 'available' ? 'in stock' : 'sold out';
  } catch (e) { unreadable.push({ key: 'ovh.stock', why: e.message }); }

  try {
    const j = await getJson(fetchImpl, ovh.catalogueUrl);
    const plan = (j.plans || []).find((p) => p.planCode === ovh.planCode);
    if (!plan) throw new Error(`plan ${ovh.planCode} is no longer in the price list`);
    const monthly = (plan.pricings || []).filter((x) => x.interval === 1 && x.intervalUnit === 'month' && (x.capacities || []).includes('renew'));
    const none = monthly.find((x) => x.commitment === 0);
    if (!none) throw new Error('no month-by-month price');
    facts['ovh.price'] = (none.price / 1e8).toFixed(2);
    facts['ovh.commitments'] = [...new Set(monthly.map((x) => x.commitment))].sort((a, b) => a - b).join(',');
  } catch (e) { unreadable.push({ key: 'ovh.price', why: e.message }); }

  try {
    const j = await getJson(fetchImpl, binaryLane.sizesUrl);
    const size = (j.sizes || []).find((s) => s.slug === binaryLane.slug);
    if (!size) throw new Error(`size ${binaryLane.slug} is no longer listed`);
    const out = new Set(size.regions_out_of_stock || []);
    const here = binaryLane.regions.filter((r) => (size.regions || []).includes(r) && !out.has(r));
    facts['binaryLane.stock'] = here.length ? `in stock (${here.join(', ')})` : 'sold out';
    facts['binaryLane.price'] = Number(size.price_monthly).toFixed(2);
  } catch (e) { unreadable.push({ key: 'binaryLane', why: e.message }); }

  return { facts, unreadable };
}

/** What the client pages state, in the same shape as readFacts - prices start from here, not from the first reading. */
function statedFacts(suppliers = loadSuppliers()) {
  return {
    'ovh.price': Number(suppliers.ovh.priceExGst).toFixed(2),
    'ovh.commitments': suppliers.ovh.commitments.join(','),
    'binaryLane.price': Number(suppliers.binaryLane.priceExGst).toFixed(2),
  };
}

const CITY = { bne: 'Brisbane', syd: 'Sydney', mel: 'Melbourne', per: 'Perth', adl: 'Adelaide' };
const cities = (s) => s.replace(/\b(bne|syd|mel|per|adl)\b/g, (m) => CITY[m]);

/** One plain-English line for a confirmed change. */
function describe(key, was, now, suppliers = loadSuppliers()) {
  const pages = 'the renting page, the playbook topic and stop 8';
  switch (key) {
    case 'ovh.stock':
      return now === 'in stock'
        ? `OVH Sydney has ${suppliers.ovh.planName} machines again. It is the first choice, so new clients can go there.`
        : `OVH Sydney has SOLD OUT of ${suppliers.ovh.planName}. A client following the pages will be sent on to Binary Lane.`;
    case 'binaryLane.stock':
      return now === 'sold out'
        ? 'Binary Lane has SOLD OUT of the 2 vCPU machine in every Australian city.'
        : `Binary Lane has the 2 vCPU machine: ${cities(now)}${was ? ` (was: ${cities(was)})` : ''}.`;
    case 'ovh.price':
      return `OVH's month-by-month price for ${suppliers.ovh.planName} is now A$${now} before GST (the pages say A$${was}). Update ${pages}.`;
    case 'ovh.commitments':
      return `OVH now offers these commitment lengths for ${suppliers.ovh.planName}: ${now.split(',').map((c) => (c === '0' ? 'none' : `${c} months`)).join(', ')} (was ${was}). Step 2 of the OVH steps is about this choice - check it still reads right.`;
    case 'binaryLane.price':
      return `Binary Lane's price for the 2 vCPU machine is now A$${now} before GST (the pages say A$${was}). Update ${pages}.`;
    default:
      return `${key}: ${was} -> ${now}`;
  }
}

/** Where a new client should be sent right now, from the facts in hand. */
function whereNow(current) {
  if (current['ovh.stock'] === 'in stock') return 'OVH (first choice)';
  if (current['binaryLane.stock'] && current['binaryLane.stock'] !== 'sold out') return `Binary Lane - ${cities(current['binaryLane.stock'])}`;
  if (current['ovh.stock'] && current['binaryLane.stock']) return 'Vultr - OVH and Binary Lane both have nothing';
  return 'not known - a stock list could not be read';
}

// ---- where the last-known facts are kept ----
function memoryStore() {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null), set: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }, all: async () => Object.fromEntries(m) };
}

function pgStore(pool) {
  let ready = null;
  const ensure = () => (ready = ready || pool.query(`
    CREATE TABLE IF NOT EXISTS wingguy_supplier_watch (
      key TEXT PRIMARY KEY,
      state JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`));
  return {
    get: async (k) => { await ensure(); const r = await pool.query('SELECT state FROM wingguy_supplier_watch WHERE key = $1', [k]); return r.rows[0] ? r.rows[0].state : null; },
    set: async (k, v) => { await ensure(); await pool.query('INSERT INTO wingguy_supplier_watch (key, state, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET state = EXCLUDED.state, updated_at = now()', [k, JSON.stringify(v)]); },
    all: async () => { await ensure(); const r = await pool.query('SELECT key, state FROM wingguy_supplier_watch'); return Object.fromEntries(r.rows.map((x) => [x.key, x.state])); },
  };
}

function emailFor(lines, current, suppliers) {
  const state = [
    `OVH Sydney ${suppliers.ovh.planName}: ${current['ovh.stock'] || 'not known'}${current['ovh.price'] ? `, A$${current['ovh.price']} a month before GST` : ''}`,
    `Binary Lane 2 vCPU: ${current['binaryLane.stock'] ? cities(current['binaryLane.stock']) : 'not known'}${current['binaryLane.price'] ? `, A$${current['binaryLane.price']} a month before GST` : ''}`,
    'Vultr: not watched (no public stock list)',
  ];
  const html = `
    <p>${lines.map((l) => l.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join('</p><p>')}</p>
    <p><b>Send a new client to:</b> ${whereNow(current)}</p>
    <p style="color:#555;font-size:13px">Right now:<br>${state.join('<br>')}</p>
    <p style="color:#555;font-size:13px">The order is OVH, then Binary Lane, then Vultr (content/machine-suppliers.json). This check runs every hour and only writes when something changes.</p>`;
  const text = `${lines.join('\n\n')}\n\nSend a new client to: ${whereNow(current)}\n\nRight now:\n${state.join('\n')}`;
  return { html, text };
}

/**
 * One pass. `deps` is test injection: fetchImpl, store, sendEmail, suppliers.
 * Returns what changed, whether mail went, and the facts now held.
 */
async function runSupplierWatch(deps = {}) {
  const suppliers = deps.suppliers || loadSuppliers();
  if (!deps.store) throw new Error('supplier watch needs a store');
  // A dry run reads and compares but remembers nothing, so the real pass still reports the change.
  const store = deps.dryRun ? { ...deps.store, set: async () => {} } : deps.store;
  const { facts, unreadable } = await readFacts({ fetchImpl: deps.fetchImpl, suppliers });
  const stated = statedFacts(suppliers);
  const lines = [];

  for (const [key, seen] of Object.entries(facts)) {
    const row = (await store.get(key)) || null;
    if (!row) {
      // First sight. Stock starts from what is seen; a price starts from what the pages state, so a
      // price that already disagrees with the pages is reported like any other change.
      const start = key in stated ? stated[key] : seen;
      await store.set(key, { value: start, pending: start === seen ? null : seen, fails: 0 });
      continue;
    }
    if (seen === row.value) { if (row.pending !== null || row.fails) await store.set(key, { ...row, pending: null, fails: 0 }); continue; }
    if (row.pending === seen) {
      lines.push(describe(key, row.value, seen, suppliers));
      await store.set(key, { value: seen, pending: null, fails: 0 });
    } else {
      await store.set(key, { ...row, pending: seen, fails: 0 });
    }
  }

  for (const u of unreadable) {
    const k = `unreadable.${u.key}`;
    const row = (await store.get(k)) || { fails: 0 };
    const fails = row.fails + 1;
    await store.set(k, { fails, why: u.why });
    if (fails === UNREADABLE_PASSES) lines.push(`The ${u.key.startsWith('ovh') ? 'OVH' : 'Binary Lane'} list has been unreadable for a day (${u.why}), so its stock and price are not being watched. They may have moved the list - the address is in content/machine-suppliers.json.`);
  }
  for (const key of ['ovh.stock', 'ovh.price', 'binaryLane']) {
    if (!unreadable.some((u) => u.key === key)) { const k = `unreadable.${key}`; const row = await store.get(k); if (row && row.fails) await store.set(k, { fails: 0 }); }
  }

  const held = await store.all();
  // What is true right now: the reading just taken, over the last-known value for anything unreadable this pass.
  const current = { ...Object.fromEntries(Object.entries(held).filter(([k]) => !k.startsWith('unreadable.') && !k.startsWith('screen.')).map(([k, v]) => [k, v.value])), ...facts };
  let emailed = false; let emailError = null;
  if (lines.length && !deps.dryRun) {
    try {
      const send = deps.sendEmail || require('./emailNotificationService').sendAlertEmail;
      const { html, text } = emailFor(lines, current, suppliers);
      const stockLine = lines.find((l) => /SOLD OUT|machines again|has the 2 vCPU/.test(l));
      await send(stockLine ? `Client machines: ${stockLine.split('.')[0]}` : 'Client machines: a supplier price or plan has changed', html, null, { text });
      emailed = true;
    } catch (e) { emailError = e.message; log.error(`SUPPLIER-WATCH email failed: ${e.message}`); }
  }
  if (lines.length) log.info(`SUPPLIER-WATCH ${lines.length} change(s): ${lines.join(' | ')}`);
  return { ok: true, changes: lines, emailed, emailError, current, sendTo: whereNow(current), unreadable };
}

/**
 * The weekly screen check (scripts/check-supplier-screens.js) reports what it found on OVH's order
 * page. Guy is emailed when the page no longer matches the steps - and once more when it does again.
 */
async function reportScreenCheck({ problems = [], checkedAt = new Date().toISOString() } = {}, deps = {}) {
  const store = deps.store;
  if (!store) throw new Error('supplier watch needs a store');
  const key = 'screen.ovh';
  const sig = problems.slice().sort().join(' | ');
  const row = (await store.get(key)) || { value: '' };
  await store.set(key, { value: sig, checkedAt });
  if (sig === row.value) return { ok: true, emailed: false, problems };
  const send = deps.sendEmail || require('./emailNotificationService').sendAlertEmail;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  if (!problems.length) {
    await send("Client machines: OVH's order page matches the steps again", '<p>The weekly check of OVH\'s order page found nothing out of place this time.</p>', null, { text: "OVH's order page matches the steps again." });
    return { ok: true, emailed: true, problems };
  }
  const html = `<p>OVH's order page no longer matches the steps clients are given:</p><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
    <p>The steps and pictures are on knowaguy.com.au/your-machine and in the playbook topic YOUR LINKED HELPER MACHINE. What the check looks for is in content/machine-suppliers.json.</p>`;
  await send("Client machines: OVH's order page has changed", html, null, { text: `OVH's order page no longer matches the steps:\n- ${problems.join('\n- ')}` });
  return { ok: true, emailed: true, problems };
}

// ---- the heartbeat ----
let intervalHandle = null;
let lastPass = null;

function liveStore() {
  const { getPool } = require('./recallWebhookDb');
  const pool = getPool();
  return pool ? pgStore(pool) : null;
}

async function pass() {
  const store = liveStore();
  if (!store) return { ok: false, reason: 'no database' };
  const r = await runSupplierWatch({ store });
  lastPass = { at: new Date().toISOString(), changes: r.changes.length, emailed: r.emailed, sendTo: r.sendTo };
  return r;
}

function startSupplierWatch() {
  if (intervalHandle) return;
  if (!(process.env.DATABASE_URL || '').trim()) { log.info('supplier-watch: no DATABASE_URL - not starting'); return; }
  if (String(process.env.SUPPLIER_WATCH || 'on').trim().toLowerCase() === 'off') { log.info('supplier-watch: off'); return; }
  log.info('supplier-watch: starting (every 60 min)');
  setTimeout(() => { pass().catch((e) => log.error(`first pass: ${e.message}`)); }, 60000);
  intervalHandle = setInterval(() => { pass().catch((e) => log.error(`pass: ${e.message}`)); }, PASS_INTERVAL_MS);
}

function getSupplierWatchStatus() {
  return { running: !!intervalHandle, intervalMs: PASS_INTERVAL_MS, lastPass };
}

module.exports = { startSupplierWatch, getSupplierWatchStatus, runSupplierWatch, reportScreenCheck, readFacts, statedFacts, describe, whereNow, memoryStore, pgStore, liveStore, UNREADABLE_PASSES };
