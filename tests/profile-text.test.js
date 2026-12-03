// A lead must be saved whatever shape its About / headline arrives in.
// 2 Dec 2026: one Linked Helper profile came in with a non-string About, `.trim()` threw inside
// slimLead, and the lead was never saved. Run: node tests/profile-text.test.js

const assert = require('assert');
const { toText, firstText, profileAboutText } = require('../utils/profileText');
const { slimLead } = require('../promptBuilder');
const { isMissingCritical } = require('../utils/appHelpers');

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok - ${name}`); };

check('plain strings are trimmed', () => {
    assert.strictEqual(toText('  hello  '), 'hello');
    assert.strictEqual(profileAboutText({ about: ' A bio ' }), 'A bio');
});

check('objects give up the text inside them', () => {
    assert.strictEqual(toText({ text: ' inner ' }), 'inner');
    assert.strictEqual(toText({ value: { content: 'deep' } }), 'deep');
    assert.strictEqual(toText({ unrelated: 1 }), '');
});

check('arrays are joined', () => {
    assert.strictEqual(toText(['one', { text: 'two' }, null, '']), 'one\ntwo');
});

check('numbers become text; booleans, null and undefined become empty', () => {
    assert.strictEqual(toText(42), '42');
    assert.strictEqual(toText(true), '');
    assert.strictEqual(toText(null), '');
    assert.strictEqual(toText(undefined), '');
});

check('an empty object in about does not hide summary', () => {
    assert.strictEqual(profileAboutText({ about: {}, summary: 'the real one' }), 'the real one');
    assert.strictEqual(firstText([], {}, 0, 'last'), '0'); // 0 is text; empty shapes are skipped
});

check('a missing or junk profile is empty, not a crash', () => {
    assert.strictEqual(profileAboutText(null), '');
    assert.strictEqual(profileAboutText('nonsense'), '');
});

const oddShapes = [
    { about: { text: 'x'.repeat(50) } },
    { about: ['para one', 'para two'] },
    { summary: 12345 },
    { about: true, summary: 'ok' },
    { about: {}, headline: { text: 'CEO' } },
    { linkedinDescription: [{ value: 'nested' }], headline: ['a', 'b'] },
];

check('slimLead survives every odd shape and returns strings', () => {
    for (const shape of oddShapes) {
        const out = slimLead(shape);
        assert.strictEqual(typeof out.about, 'string', JSON.stringify(shape));
        assert.strictEqual(typeof out.headline, 'string', JSON.stringify(shape));
    }
    assert.strictEqual(slimLead({ about: { text: 'bio' } }).about, 'bio');
    assert.strictEqual(slimLead({ headline: ' Boss ', about: ' Hi ' }).headline, 'Boss');
});

check('isMissingCritical survives every odd shape', () => {
    for (const shape of oddShapes) assert.strictEqual(typeof isMissingCritical(shape), 'boolean');
    assert.strictEqual(isMissingCritical({ headline: { text: 'CEO' }, organization_1: 'Acme' }), false);
    assert.strictEqual(isMissingCritical({ headline: {}, organization_1: 'Acme' }), true);
});

console.log(`\nprofile-text: ${passed} checks passed`);
