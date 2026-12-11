/**
 * The Today page never waits on the mailbox (services/wingguyMailMcp.js, 11 Dec 2026).
 *
 * That day Guy's Today page sat for 3 to 9 minutes: the queue's live mailbox read was slow, nothing
 * gave up on it, and two loads side by side each ran their own read. queueMailFor() is the fix -
 * these are the promises it makes.
 *
 * No Postgres, no Airtable, no network - the mailbox read is a stand-in. Synthetic content only.
 *
 * Run: node tests/wingguy-queue-mail-wait.test.js
 */
const assert = require('assert');
const { queueMailFor, queueMailCache } = require('../services/wingguyMailMcp');

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const box = (n) => ({ ok: true, messages: Array.from({ length: n }, (_, i) => ({ id: `m${i}` })) });
const nowSec = () => Math.floor(Date.now() / 1000);

(async () => {
  console.log('queueMailFor():');

  await check('a quick mailbox is read live and kept', async () => {
    let reads = 0;
    const r = await queueMailFor({}, 't-quick', nowSec(), { read: async () => { reads++; return box(3); }, waitMs: 200 });
    assert.equal(r.source, 'live');
    assert.equal(r.mail.messages.length, 3);
    const again = await queueMailFor({}, 't-quick', nowSec(), { read: async () => { reads++; return box(9); }, waitMs: 200 });
    assert.equal(again.source, 'fresh');
    assert.equal(again.mail.messages.length, 3);
    assert.equal(reads, 1, 'a read under five minutes old is not repeated');
  });

  await check('a slow mailbox with nothing kept: the page goes without, and the read still lands', async () => {
    const started = Date.now();
    const r = await queueMailFor({}, 't-slow', nowSec(), { read: async () => { await sleep(300); return box(5); }, waitMs: 50 });
    assert.equal(r.source, 'skipped');
    assert.equal(r.mail, null);
    assert.ok(Date.now() - started < 250, 'did not wait for the slow read');
    await sleep(350);
    const next = await queueMailFor({}, 't-slow', nowSec(), { read: async () => { throw new Error('should not read again'); }, waitMs: 50 });
    assert.equal(next.source, 'fresh');
    assert.equal(next.mail.messages.length, 5);
  });

  await check('a slow mailbox with an older read kept: the page is served from the older read', async () => {
    queueMailCache.set('t-stale', { at: Date.now() - 20 * 60 * 1000, afterSec: nowSec() - 600, mail: box(7) });
    const r = await queueMailFor({}, 't-stale', nowSec(), { read: async () => { await sleep(300); return box(8); }, waitMs: 50 });
    assert.equal(r.source, 'stale');
    assert.equal(r.mail.messages.length, 7);
    await sleep(350);
    assert.equal(queueMailCache.get('t-stale').mail.messages.length, 8, 'the new read replaced it behind the scenes');
  });

  await check('a read more than twelve hours old is not served', async () => {
    queueMailCache.set('t-ancient', { at: Date.now() - 13 * 60 * 60 * 1000, afterSec: nowSec() - 600, mail: box(7) });
    const r = await queueMailFor({}, 't-ancient', nowSec(), { read: async () => { await sleep(200); return box(1); }, waitMs: 30 });
    assert.equal(r.source, 'skipped');
    await sleep(250);
  });

  await check('two loads side by side share one mailbox read', async () => {
    let reads = 0;
    const read = async () => { reads++; await sleep(80); return box(2); };
    const [a, b] = await Promise.all([
      queueMailFor({}, 't-pair', nowSec(), { read, waitMs: 500 }),
      queueMailFor({}, 't-pair', nowSec(), { read, waitMs: 500 }),
    ]);
    assert.equal(reads, 1);
    assert.equal(a.source, 'live');
    assert.equal(b.source, 'live');
  });

  await check('a mailbox that fails is not kept and does not throw', async () => {
    const r = await queueMailFor({}, 't-fail', nowSec(), { read: async () => { throw new Error('boom'); }, waitMs: 200 });
    assert.equal(r.source, 'live');
    assert.equal(r.mail.ok, false);
    assert.equal(queueMailCache.has('t-fail'), false);
  });

  await check('with an earlier read in hand, only what arrived since is fetched and added to it', async () => {
    const weekAgo = nowSec() - 7 * 86400;
    const iso = (secAgo) => new Date(Date.now() - secAgo * 1000).toISOString();
    const older = { ok: true, messages: [
      { id: 'old-out', threadId: 't1', date: iso(8 * 86400) },   // has slid out of the 7 days
      { id: 'kept', threadId: 't2', date: iso(2 * 86400) },
      { id: 'overlap', threadId: 't3', date: iso(1800) },
    ] };
    queueMailCache.set('t-topup', { at: Date.now() - 20 * 60 * 1000, afterSec: weekAgo - 60, mail: older });
    let asked;
    const r = await queueMailFor({}, 't-topup', weekAgo, { read: async (c, o) => { asked = o; return { ok: true, messages: [{ id: 'overlap', threadId: 't3', date: iso(1800) }, { id: 'new', threadId: 't4', date: iso(60) }] }; }, waitMs: 500 });
    assert.equal(r.source, 'live');
    assert.ok(asked.after > nowSec() - 2 * 3600, 'asked only for the last hour or so, not the week');
    assert.deepEqual(r.mail.messages.map((m) => m.id).sort(), ['kept', 'new', 'overlap']);
  });

  await check('with an earlier read in hand, a slow new read holds the page for a moment only', async () => {
    queueMailCache.set('t-moment', { at: Date.now() - 20 * 60 * 1000, afterSec: nowSec() - 600, mail: box(4) });
    const started = Date.now();
    const r = await queueMailFor({}, 't-moment', nowSec(), { read: async () => { await sleep(400); return box(1); }, waitMs: 5000, waitWithLastMs: 60 });
    assert.equal(r.source, 'stale');
    assert.ok(Date.now() - started < 300);
    await sleep(450);
  });

  console.log('\nthe read itself:');

  await check('asks the mail service for headers only, 250 at a time, and still gets sender, date and thread', async () => {
    const urls = [];
    const realFetch = global.fetch;
    const env = { key: process.env.UNIPILE_API_KEY, dsn: process.env.UNIPILE_DSN };
    process.env.UNIPILE_API_KEY = 'test-key';
    process.env.UNIPILE_DSN = 'mail.example.test';
    global.fetch = async (url) => {
      urls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: 'a1', thread_id: 't1', subject: 'Hello', date: '2026-12-10T01:00:00.000Z', from_attendee: { identifier: 'pat@example.test', display_name: 'Pat' }, to_attendees: [{ identifier: 'sam@example.test', display_name: 'Sam' }] }], cursor: null }) };
    };
    try {
      const mailProvider = require('../services/mailProvider');
      const coach = { emailProvider: 'unipile', unipileAccountId: 'acc-1' };
      let seen;
      const r = await queueMailFor(coach, 't-real', nowSec() - 7 * 86400, { read: (c, o) => { seen = o; return mailProvider.listRecent(c, o); }, waitMs: 2000 });
      assert.equal(seen.metaOnly, true);
      assert.equal(seen.pageSize, 250);
      assert.equal(urls.length, 1);
      const q = new URL(urls[0]).searchParams;
      assert.equal(q.get('meta_only'), 'true');
      assert.equal(q.get('limit'), '250');
      assert.equal(r.source, 'live');
      const m = r.mail.messages[0];
      assert.equal(m.fromEmail, 'pat@example.test');
      assert.deepEqual(m.toEmails, ['sam@example.test']);
      assert.equal(m.threadId, 't1');
      // Everyone else's reads are unchanged: full messages unless they ask.
      urls.length = 0;
      await mailProvider.listRecent(coach, { after: nowSec() - 86400, max: 10 });
      assert.equal(new URL(urls[0]).searchParams.get('meta_only'), null);
      assert.equal(new URL(urls[0]).searchParams.get('limit'), '50');
    } finally {
      global.fetch = realFetch;
      if (env.key === undefined) delete process.env.UNIPILE_API_KEY; else process.env.UNIPILE_API_KEY = env.key;
      if (env.dsn === undefined) delete process.env.UNIPILE_DSN; else process.env.UNIPILE_DSN = env.dsn;
    }
  });

  console.log(failures ? `\n${failures} failed` : '\nAll passed');
  process.exit(failures ? 1 : 0);
})();
