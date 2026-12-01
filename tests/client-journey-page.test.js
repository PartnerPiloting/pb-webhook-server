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
    // The page shows the long form of "happens" where a stop has one; the portal keeps the sentence.
    // A stop told in sections shows them in place of "happens" and "your part".
    for (const sec of (s.sections || [])) for (const p of (sec.paragraphs || [])) assert.ok(html.includes(esc(p)), `missing section text: ${sec.heading}`);
    // A section's steps, sub-points, short list, things to say and buttons (stop 8, 1 Dec 2026).
    for (const sec of (s.sections || [])) {
      for (const st of (sec.steps || [])) {
        assert.ok(html.includes(esc(st.text)), `missing section step: ${st.text}`);
        for (const pt of (st.points || [])) assert.ok(html.includes(esc(pt.what)), `missing step point: ${pt.name}`);
      }
      for (const it of (sec.items || [])) assert.ok(html.includes(esc(it.what)), `missing section item: ${it.name}`);
      for (const e of (sec.says || [])) assert.ok(html.includes(esc(e.say)), `missing section sentence: ${e.say}`);
      for (const l of (sec.links || [])) assert.ok(html.includes(`href="${l.href}"`), `missing section button: ${l.href}`);
      for (const k of ['lead', 'then', 'after']) if (sec[k]) assert.ok(html.includes(esc(sec[k])), `missing section ${k}: ${sec.heading}`);
    }
    for (const f of ['name', 'line', 'intro', (s.happensSteps || s.sections) ? null : 'happens', s.sections ? null : 'yourPart', 'walkAway'].filter(Boolean)) {
      if (s[f]) assert.ok(html.includes(esc(s[f])), `missing ${f}`);
    }
    for (const st of ((s.happensSteps || {}).steps || [])) assert.ok(html.includes(esc(st.text)), `missing step: ${st.text}`);
    for (const p of [...(s.more || []), ...(s.moreAfter || [])]) assert.ok(html.includes(esc(p)), `missing paragraph in ${s.key}`);
    for (const it of ((s.panel || {}).items || [])) assert.ok(html.includes(esc(it.say)), `missing window phrase: ${it.say}`);
    for (const it of ((s.situations || {}).items || [])) assert.ok(html.includes(esc(it.when)) && html.includes(esc(it.does)), `missing situation: ${it.when}`);
    for (const it of ((s.happensSteps || {}).items || [])) assert.ok(html.includes(esc(it.what)), `missing item: ${it.name}`);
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
check('every stop picture is a real file on the site, and every box is listed', () => {
  const fs = require('fs'); const path = require('path');
  journey.stops.forEach((s) => {
    for (const st of ((s.happensSteps || {}).steps || [])) {
      if (!st.picture) continue;
      assert.ok(fs.existsSync(path.join(__dirname, '..', 'content', 'site', st.picture.src)), `missing ${st.picture.src}`);
      assert.ok(html.includes(`src="${st.picture.src}"`), `${s.key} step picture not on the page`);
    }
    if (s.picture2) {
      assert.ok(fs.existsSync(path.join(__dirname, '..', 'content', 'site', s.picture2.src)), `missing ${s.picture2.src}`);
      assert.ok(html.includes(`src="${s.picture2.src}"`), `${s.key} second picture not on the page`);
    }
    if (s.picture) {
      assert.ok(fs.existsSync(path.join(__dirname, '..', 'content', 'site', s.picture.src)), `missing ${s.picture.src}`);
      assert.ok(html.includes(`src="${s.picture.src}"`), `${s.key} picture not on the page`);
    }
    (s.boxes || []).forEach((b) => assert.ok(html.includes(esc(b.name)), `${s.key} box "${b.name}" not on the page`));
  });
});
check('a phrase a stop tells the client to say is a registered client phrase', () => {
  const registered = JSON.stringify(require('../content/client-phrases.json')).toLowerCase();
  journey.stops.forEach((s) => {
    for (const m of JSON.stringify(s).matchAll(/(?:say|asking your Claude) \\"([^\\]+)\\"/gi)) {
      assert.ok(registered.includes(`"phrase":"${m[1].toLowerCase()}"`), `${s.key}: "${m[1]}" is not in content/client-phrases.json`);
    }
  });
});
check('no em or en dash', () => assert.ok(!/[–—]/.test(html)));
check('meta title', () => assert.ok(pageMeta().title.startsWith(journey.title)));

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
