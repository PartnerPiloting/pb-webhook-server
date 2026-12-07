/**
 * Tests for "a lead who is in the Portal as a bare record still gets their profile read"
 * (wingguy-extension/content-wingguy.js 0.3.47 + utils/leadRecordMaterial.js, 8 Dec 2026).
 *
 * The daily monitor flagged one client with 6 of 7 drafts going out with nothing to personalise
 * from. Every one was a lead who WAS in the Portal - as a name, an address and a town. The panel
 * took "in the Portal" to mean "the Portal fills the gaps" and skipped the hidden-tab profile read.
 *
 * Contracts:
 *   1. A record with an About, a job title or a company has material; a record with only a name,
 *      address, town, status or headline does not.
 *   2. The fields that count are the ones the Portal can contribute to the server's own thin check
 *      (profileIsThin in routes/wingguyRoutes.js) - so the panel and the server cannot disagree.
 *   3. The SERVER decides: its lookup answer carries readProfile true/false and the panel obeys, so
 *      the rule can change with no extension update.
 *   4. No instruction (lookup failed, older server) keeps the old rule: read only when not found.
 *   5. The gate is in the shipping file and startChat uses it; the lookup route sends readProfile.
 *
 * Synthetic records only. Run: node tests/wingguy-thin-portal-record.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { recordHasProfileMaterial, MATERIAL_FIELDS } = require('../utils/leadRecordMaterial');

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const panelSrc = read('wingguy-extension', 'content-wingguy.js');
const routesSrc = read('routes', 'wingguyRoutes.js');
const lookupSrc = read('routes', 'apiAndJobRoutes.js');

const a = panelSrc.indexOf('// ---- portalGate (pure;');
const b = panelSrc.indexOf('// ---- end portalGate ----');
assert.ok(a > 0 && b > a, 'portalGate block not found in content-wingguy.js');
const { portalLeavesDraftBlind } = new Function(`${panelSrc.slice(a, b)}\nreturn { portalLeavesDraftBlind };`)();

console.log('wingguy-thin-portal-record');

check('1. a bare record has no material; About / job title / company each count', () => {
  const bare = { 'First Name': 'Pat', 'Last Name': 'Sample', 'LinkedIn Profile URL': 'https://www.linkedin.com/in/pat-sample',
    Location: 'Melbourne, Victoria, Australia', Status: 'On The Radar', Headline: 'Helping people', About: '   ' };
  assert.strictEqual(recordHasProfileMaterial(bare), false);
  assert.strictEqual(recordHasProfileMaterial({}), false);
  assert.strictEqual(recordHasProfileMaterial(undefined), false);
  assert.strictEqual(recordHasProfileMaterial({ ...bare, About: 'Twenty years in freight.' }), true);
  assert.strictEqual(recordHasProfileMaterial({ ...bare, 'Job Title': 'Director' }), true);
  assert.strictEqual(recordHasProfileMaterial({ ...bare, 'Company Name': 'Sample Pty Ltd' }), true);
  assert.strictEqual(recordHasProfileMaterial({ ...bare, Company: 'Sample Pty Ltd' }), true);
});

check('2. the fields that count are the ones the server thin check takes from the Portal', () => {
  // profileIsThin reads these merged-profile keys; portalFieldsFromRecord maps record fields to them.
  const thin = routesSrc.slice(routesSrc.indexOf('function profileIsThin'), routesSrc.indexOf('function stripMetaCommentary'));
  const map = routesSrc.slice(routesSrc.indexOf('function portalFieldsFromRecord'), routesSrc.indexOf('function pickLocation'));
  const thinKeys = [...thin.matchAll(/profile\.(\w+)/g)].map((m) => m[1]);
  const fromPortal = new Set();
  for (const key of thinKeys) {
    const line = map.split('\n').find((l) => new RegExp(`^\\s*${key}:`).test(l));
    if (!line) continue;   // pageText, recentPosts, currentRole: the page's alone, never the record's
    for (const m of line.matchAll(/f\['([^']+)'\]/g)) fromPortal.add(m[1]);
  }
  assert.deepStrictEqual([...fromPortal].sort(), [...MATERIAL_FIELDS].sort());
});

check('3. the panel obeys the server: readProfile true reads, false does not', () => {
  assert.strictEqual(portalLeavesDraftBlind({ found: true, readProfile: true }), true, 'in the Portal, bare record');
  assert.strictEqual(portalLeavesDraftBlind({ found: true, readProfile: false }), false, 'in the Portal with material');
  // The server's word wins even against the old rule - that is what lets the rule change server-side.
  assert.strictEqual(portalLeavesDraftBlind({ found: false, readProfile: false }), false, 'server says no');
});

check('4. no instruction keeps the old rule: read only when the lead is not in the Portal', () => {
  assert.strictEqual(portalLeavesDraftBlind(null), true, 'lookup failed');
  assert.strictEqual(portalLeavesDraftBlind({ found: false }), true, 'not in the Portal');
  assert.strictEqual(portalLeavesDraftBlind({ found: true }), false);
  assert.strictEqual(portalLeavesDraftBlind({ found: true, readProfile: 'yes' }), false, 'only a real true/false is an instruction');
});

check('5. startChat uses the gate, and the lookup route sends readProfile on every found answer', () => {
  assert.ok(/fetchIt = portalLeavesDraftBlind\(await portalLookup\)/.test(panelSrc), 'startChat does not use the gate');
  assert.ok(!/fetchIt = !inPortal \|\| !inPortal\.found/.test(panelSrc), 'the old found-only gate is still there');
  const route = lookupSrc.slice(lookupSrc.indexOf('router.get("/api/calendar/lookup-lead"'));
  const end = route.indexOf('\nrouter.', 10);
  const body = end > 0 ? route.slice(0, end) : route;
  assert.strictEqual((body.match(/readProfile:/g) || []).length, 3, 'expected readProfile on the recordId, single and several-match answers');
  assert.ok(!/hasMaterial/.test(panelSrc), 'the panel must obey readProfile, not decide from a fact');
});

if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
