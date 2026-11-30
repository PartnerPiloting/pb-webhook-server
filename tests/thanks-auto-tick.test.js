/**
 * Tests for utils/thanksAutoTick.js - a welcome message sent from LinkedIn ticks the person
 * "Messaged" on New connections to welcome (Dean Hobin, 30 Nov 2026).
 *
 * Contracts:
 *   1. A proven send to a recent, untouched connection ticks.
 *   2. A save with no proven send (thread merely opened, or an older extension) never ticks.
 *   3. A status already set - Messaged or Skipped - is never changed.
 *   4. Someone not connected, or connected more than 30 days ago, is not ticked.
 *   5. A non-LinkedIn save (email, manual note) never ticks.
 *   6. The quick-update route really calls it and writes Thanks Status after the save.
 *
 * Run: node tests/thanks-auto-tick.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { shouldAutoTickThanks } = require('../utils/thanksAutoTick');

let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log(`  ok - ${name}`); }
  catch (e) { console.error(`  FAIL - ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const now = new Date('2026-11-30T05:10:00Z');
const base = { section: 'linkedin', sendProven: true, dateConnected: '2026-11-27', thanksStatus: '', now };

test('proven send to a recent untouched connection ticks', () => {
  assert.strictEqual(shouldAutoTickThanks(base).tick, true);
});
test('no proven send does not tick', () => {
  assert.strictEqual(shouldAutoTickThanks({ ...base, sendProven: false }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, sendProven: null }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, sendProven: undefined }).tick, false);
});
test('a status already set is left alone', () => {
  assert.strictEqual(shouldAutoTickThanks({ ...base, thanksStatus: 'Messaged' }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, thanksStatus: 'Skipped' }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, thanksStatus: 'Let go' }).tick, false);
});
test('not connected, or connected long ago, does not tick', () => {
  assert.strictEqual(shouldAutoTickThanks({ ...base, dateConnected: '' }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, dateConnected: null }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, dateConnected: '2024-03-01' }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, dateConnected: '2026-11-01' }).tick, true); // 29 days
});
test('a non-LinkedIn save does not tick', () => {
  assert.strictEqual(shouldAutoTickThanks({ ...base, section: 'email' }).tick, false);
  assert.strictEqual(shouldAutoTickThanks({ ...base, section: 'manual' }).tick, false);
});
test('the quick-update route calls it and writes Thanks Status', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'LinkedIn-Messaging-FollowUp', 'backend-extensions', 'routes', 'linkedinRoutesWithAuth.js'), 'utf8');
  assert.ok(src.includes("require('../../../utils/thanksAutoTick')"), 'route requires the helper');
  assert.ok(/shouldAutoTickThanks\(\{[\s\S]{0,300}sendProven/.test(src), 'route passes sendProven');
  assert.ok(src.includes("'Thanks Status': 'Messaged'"), 'route writes Messaged');
});

console.log(`\n${passed} passed`);
