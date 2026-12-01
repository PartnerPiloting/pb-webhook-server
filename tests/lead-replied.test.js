// tests/lead-replied.test.js - the "They've replied" tick (utils/leadReplied.js, Rick Wong 1 Dec 2026)
// Run: node tests/lead-replied.test.js
const assert = require('assert');
const { leadHasReplied, isClient } = require('../utils/leadReplied');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.message}`); }
}

const notes = (lines, header = '=== LINKEDIN MESSAGES ===') => `${header}\n${lines.join('\n')}\n`;

check('only the client has written - not replied', () => {
  assert.strictEqual(leadHasReplied(notes(['08-10-26 12:14 PM - Rick Wong - Hi Dean, thanks for connecting.']), 'Rick Wong'), false);
});

check('a line from the other side - replied', () => {
  assert.strictEqual(leadHasReplied(notes([
    '09-10-26 9:02 AM - Dean Smith - Thanks Rick, happy to chat.',
    '08-10-26 12:14 PM - Rick Wong - Hi Dean, thanks for connecting.',
  ]), 'Rick Wong'), true);
});

check('the client by first name, "Me" or "You" is still the client', () => {
  assert.ok(isClient('Rick', 'Rick Wong'));
  assert.ok(isClient('Me', 'Rick Wong'));
  assert.ok(isClient('You', 'Rick Wong'));
  assert.ok(isClient('Rick Wong (InFocus)', 'Rick Wong'));
  assert.ok(!isClient('Ricky Martin', 'Rick Wong'));
});

check('Sales Navigator messages count too', () => {
  assert.strictEqual(leadHasReplied(notes(['09-10-26 9:02 AM - Dean Smith - Sounds good.'], '=== SALES NAVIGATOR ==='), 'Rick Wong'), true);
});

check('a reply in another section (manual notes) does not count', () => {
  const n = `${notes(['08-10-26 12:14 PM - Rick Wong - Hi Dean.'])}=== MANUAL NOTES ===\n09-10-26 9:02 AM - Dean Smith - met at the dinner\n`;
  assert.strictEqual(leadHasReplied(n, 'Rick Wong'), false);
});

check('no client name - never a guess', () => {
  assert.strictEqual(leadHasReplied(notes(['09-10-26 9:02 AM - Dean Smith - Thanks.']), ''), false);
});

check('empty or missing notes - not replied', () => {
  assert.strictEqual(leadHasReplied('', 'Rick Wong'), false);
  assert.strictEqual(leadHasReplied(null, 'Rick Wong'), false);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
