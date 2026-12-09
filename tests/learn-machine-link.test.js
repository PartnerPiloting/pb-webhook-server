/**
 * "Open my machine" asked of Wingguy Learning (services/wingguyGetStartedMcp.js).
 *
 * 29 Sep 2026: Guy typed "open my vps" the night his web link went live and was served the
 * desktop-icon topic. A client with a Machine Link must get their link; a client without one
 * must still get the written topic.
 *
 * Run: node tests/learn-machine-link.test.js
 */
const assert = require('assert');

process.env.AIRTABLE_API_KEY = process.env.AIRTABLE_API_KEY || 'test';
process.env.MASTER_CLIENTS_BASE_ID = process.env.MASTER_CLIENTS_BASE_ID || 'appTest';

const clientService = require('../services/clientService');
const learning = require('../services/wingguyLearningStore');
learning.stamp = async () => {};
learning.markNudgeDoneIfTopicMatches = async () => {};
const { legacyToolCall, MEMORY_FOOTER } = require('../services/wingguyGetStartedMcp');

let failures = 0;
const pending = [];
const check = (name, fn) => {
  pending.push(Promise.resolve().then(fn).then(
    () => console.log(`  ✓ ${name}`),
    (e) => { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); },
  ));
};

const ask = async (client, topic) => {
  clientService.getClientById = async () => client;
  const out = await legacyToolCall('wingguy_learn', { topic }, client.clientId);
  return out.content[0].text;
};

const LINK = 'https://roland-illyes.mywingguy.com';
const withLink = { clientId: 'Roland-Illyes', clientName: 'Roland Illyes', machineLink: LINK, machineLastSeen: new Date().toISOString() };
const onIcon = { clientId: 'Sam-Noble', clientName: 'Sam Noble', machineLastSeen: new Date().toISOString() };

(async () => {
  // One at a time: each ask swaps the stubbed client.
  const linked = await ask(withLink, 'open my linked helper machine');
  const linkedVps = await ask(withLink, 'how do I open my machine');
  const wordings = ['open my vps', 'get into my machine', 'access my server', 'open linked helper', 'log into my VPS'];
  const byWording = [];
  for (const w of wordings) byWording.push([w, await ask(withLink, w)]);
  const setup = await ask(withLink, 'help me set up my Linked Helper machine');
  const iconVps = await ask(onIcon, 'get into my machine');
  const icon = await ask(onIcon, 'open my linked helper machine');
  const other = await ask(withLink, 'big picture');

  check('a client with a link is given their link', () => {
    assert.ok(linked.includes(LINK), 'the link is missing');
    assert.ok(!/Tailscale/i.test(linked), 'still talks about Tailscale');
    assert.ok(!/icon on your desktop/i.test(linked), 'still talks about the desktop icon');
  });
  check('however they word it', () => {
    assert.ok(linkedVps.includes(LINK));
    for (const [w, text] of byWording) assert.ok(text.includes(LINK), `"${w}" did not get the link`);
  });
  check('setting the machine UP is a different question and keeps its own topic', () => {
    assert.ok(/^## YOUR LINKED HELPER MACHINE - SETTING IT UP/.test(setup));
    assert.ok(!setup.includes(LINK));
  });
  check('the wider wordings change nothing for a client without a link', () => {
    assert.ok(!iconVps.includes('mywingguy.com'));
  });
  check('the answer still carries the do-not-remember line', () => {
    assert.ok(linked.includes(MEMORY_FOOTER));
  });
  check('a client still on the icon gets the written topic, unchanged', () => {
    assert.ok(/^## OPEN YOUR LINKED HELPER MACHINE/.test(icon));
    assert.ok(!icon.includes('mywingguy.com'));
  });
  check('every other topic is untouched for a client with a link', () => {
    assert.ok(!other.includes(LINK));
    assert.ok(/^## /.test(other));
  });

  // David Gould, 5 Dec 2026: his link showed "Error 1033 Cloudflare Tunnel error", he asked why, and
  // was handed the same link back. A link that will not open needs the written help.
  const broken = await ask(withLink, 'Why won\'t my Linked Helper machine load? The link shows "Error 1033 Cloudflare Tunnel error"');
  const cantOpen = await ask(withLink, "I can't open my machine");
  const fileOff = await ask(withLink, 'How do I get a CSV file off my machine and onto my own computer?');
  check('a client whose link will not open gets the written help, not the link again', () => {
    for (const t of [broken, cantOpen]) {
      assert.ok(/^## OPEN YOUR LINKED HELPER MACHINE/.test(t), t.slice(0, 80));
      assert.ok(t.includes('Error 1033'));
      assert.ok(t.includes("If it doesn't open"));
    }
  });
  check('a file on or off the machine gets the written topic too', () => {
    assert.ok(/^## OPEN YOUR LINKED HELPER MACHINE/.test(fileOff), fileOff.slice(0, 80));
    assert.ok(fileOff.includes('Getting a file on or off your machine'));
  });

  // David Gould, 6 Dec 2026: "how do I get 20 a day" was a miss.
  const howMany = await ask(withLink, 'How do I make the Reconnect list on my Today page give me 20 people a day (including people brought in from a connections search) until the search is finished?');
  check('"20 people a day on the Reconnect list" lands on the Reconnect topic', () => {
    assert.ok(/^## YOUR RECONNECT LIST/.test(howMany), howMany.slice(0, 80));
    assert.ok(howMany.includes('How many you get a day'));
  });

  await Promise.all(pending);
  if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
  console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
