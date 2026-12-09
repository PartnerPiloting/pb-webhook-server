/**
 * Keys and passwords are masked wherever the dossier quotes an email (9 Dec 2026).
 * Owen Pyrah's dossier printed the Claude API key he had emailed during setup.
 *
 * Run: node tests/secret-mask.test.js
 */
const assert = require('assert');
const { maskSecrets, KEY_HIDDEN, PASSWORD_HIDDEN } = require('../utils/secretMask');
const dossier = require('../services/wingguyDossier');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };
// Built at run time so no real-looking key sits in the repo.
const fakeKey = 'sk-ant-api03-' + 'Ab1_'.repeat(20) + 'AAA';

console.log('maskSecrets:');
check('an Anthropic key on its own line is hidden', () => {
  const out = maskSecrets(`Thanks Guy,\n\nClaude key:\n${fakeKey}\n\nCheers`);
  assert.ok(!out.includes(fakeKey) && !out.includes('api03'), out);
  assert.ok(out.includes(`Claude key:\n${KEY_HIDDEN}`), out);
  assert.ok(out.startsWith('Thanks Guy,') && out.endsWith('Cheers'));
});
check('other key shapes', () => {
  for (const k of ['ghp_' + 'a1B2'.repeat(9), 'AKIA' + 'ABCD1234EFGH5678', 'xoxb-' + '1234567890-abcdef', 'AIza' + 'Sy'.repeat(18), 'sk_live_' + 'a1b2c3d4e5f6g7h8']) {
    assert.ok(!maskSecrets(`here: ${k} ok`).includes(k), k);
  }
  assert.strictEqual(maskSecrets('Authorization: Bearer ' + 'abcDEF123456'.repeat(3)), `Authorization: Bearer ${KEY_HIDDEN}`);
});
check('a labelled password is hidden, the label stays', () => {
  assert.strictEqual(maskSecrets('Login is owen, password: Hunter2!x'), `Login is owen, password: ${PASSWORD_HIDDEN}`);
  assert.strictEqual(maskSecrets('API key = abcd1234efgh'), `API key = ${KEY_HIDDEN}`);
});
check('ordinary sentences are left alone', () => {
  for (const s of [
    'The password is wrong again, can you reset it?',
    'I will send the API key tomorrow.',
    'His sk-ills are strong and the task-force met.',
    'Call me on 0431 537 611 - see you on the 9th',
    'Secret to networking: turn up.'.replace('Secret to networking: turn up.', 'The secret of networking is turning up.'),
  ]) assert.strictEqual(maskSecrets(s), s);
});
check('a link with a token in it still works', () => {
  const link = 'https://portal.example.com/setup?token=_vzbDDsmFdaEtadXTfIl9Cvq&api_key=abcdef123456';
  assert.strictEqual(maskSecrets(link), link);
  assert.strictEqual(maskSecrets('password: https://example.com/reset/abc'), 'password: https://example.com/reset/abc');
});
check('masking twice changes nothing more', () => {
  const once = maskSecrets(`password: Hunter2!x and ${fakeKey}`);
  assert.strictEqual(maskSecrets(once), once);
});
check('non-strings pass through', () => { assert.strictEqual(maskSecrets(null), null); assert.strictEqual(maskSecrets(''), ''); });

console.log('the dossier:');
check('a STORED dossier holding a key is served without it', () => {
  const row = { payload: { name: 'Owen Example', builtAt: '2026-12-06T20:42:00Z', standing: 'fine',
    remember: [`He sent his key ${fakeKey} in August`] } };
  const text = dossier.formatDossier(row, { ownNotes: [`09-12-26: portal password: Hunter2!x`] });
  assert.ok(!text.includes(fakeKey) && !text.includes('Hunter2'), text);
  assert.ok(text.includes(KEY_HIDDEN) && text.includes(PASSWORD_HIDDEN));
});
check('a live mini-dossier is masked too', () => {
  const text = dossier.formatLiveDossier({ payload: { name: 'Owen Example', linkedinThread: [{ date: '2026-08-26', dir: 'them', text: `here it is ${fakeKey}` }] } });
  assert.ok(!text.includes(fakeKey) && text.includes(KEY_HIDDEN), text);
});
check('text headed for the LLM and the store is masked at the source', () => {
  assert.ok(!dossier.scrub(`Claude key:\n${fakeKey}`).includes(fakeKey));
});

console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
process.exit(failures ? 1 : 0);
