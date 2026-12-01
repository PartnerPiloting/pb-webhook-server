// knowaguy.com.au/your-first-weeks - every stop in content/client-journey.json gets its own anchor,
// in order, with the words from the JSON. Emails link #<key>, so a stop without an anchor is a dead link.
//   node tests/client-journey-page.test.js
const assert = require('assert');
const journey = require('../content/client-journey.json');
const { renderPage, pageMeta, HOW_TO } = require('../utils/clientJourneyPage');

const html = renderPage();
let failures = 0;
const check = (name, fn) => { try { fn(); console.log('ok  ', name); } catch (e) { failures++; console.log('FAIL', name, '-', e.message); } };

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

check('eight stops', () => assert.strictEqual(journey.stops.length, 8));
journey.stops.forEach((s, i) => {
  check(`stop ${i + 1} "${s.key}" has its anchor and map link`, () => {
    assert.ok(html.includes(`id="${s.key}"`), 'no section anchor');
    assert.ok(html.includes(`href="#${s.key}"`), 'no map link');
  });
  check(`stop ${i + 1} "${s.key}" carries its words`, () => {
    for (const f of ['name', 'line', 'intro', 'happens', 'yourPart', 'walkAway']) {
      if (s[f]) assert.ok(html.includes(esc(s[f])), `missing ${f}`);
    }
  });
});
check('stops appear in journey order', () => {
  const at = journey.stops.map((s) => html.indexOf(`id="${s.key}"`));
  assert.deepStrictEqual([...at].sort((a, b) => a - b), at);
});
check('why-Reconnect-first sits inside the Reconnect stop', () => {
  const why = html.indexOf('id="why-reconnect-first"');
  assert.ok(why > html.indexOf('id="reconnect"') && why < html.indexOf(`id="${journey.stops[2].key}"`));
});
check('how-to links name real stops', () => {
  for (const k of Object.keys(HOW_TO)) assert.ok(journey.stops.some((s) => s.key === k), k);
});
check('every "you\'ll find yourself saying" sentence is a registered client phrase, and shows on the page', () => {
  const registered = new Set(JSON.stringify(require('../content/client-phrases.json')).match(/"phrase":"[^"]*"/g)
    .map((m) => m.slice(10, -1).toLowerCase()));
  journey.stops.forEach((s) => (s.examples || []).forEach((e) => {
    const said = e.say.replace(/\.\.\.$/, '').toLowerCase();
    assert.ok(registered.has(said), `not in content/client-phrases.json: "${e.say}"`);
    assert.ok(html.includes(esc(e.say)), `not on the page: "${e.say}"`);
  }));
});
check('no em or en dash', () => assert.ok(!/[–—]/.test(html)));
check('meta title', () => assert.ok(pageMeta().title.startsWith(journey.title)));

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
