/**
 * Client email queue - the engine (services/clientEmailQueue.js) and Guy's chat tool
 * (services/wingguyEmailQueueMcp.js). The who-gets-what rules have their own test
 * (client-email-picker.test.js); this one pins the things that would hurt if they broke:
 *
 *   - nothing goes until Guy has started it, and nothing goes from a server whose send switch is off;
 *   - a slot sends each client ONE email, their own copy, from Guy's mailbox, once - a second tick
 *     the same afternoon sends nothing;
 *   - a hold, an unsubscribe or a pause that lands between 2pm and the send is honoured;
 *   - the test send reaches Guy and nobody else, and records nothing;
 *   - the files in content/client-emails are all sendable.
 *
 * No database, no mailbox, no Airtable: a fake pool and fake services.
 * Run: node tests/client-email-queue.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const queue = require('../services/clientEmailQueue');
const tool = require('../services/wingguyEmailQueueMcp');

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); }
};

// ---- fakes -----------------------------------------------------------------------------------
class FakeDb {
  constructor() { this.state = new Map(); this.queue = new Map(); this.sends = []; this.id = 0; }
  async connect() { return { query: (sql, params) => this.query(sql, params), release() {} }; }
  row(slug) { if (!this.queue.has(slug)) this.queue.set(slug, { slug, position: null, held: false, next_up: null }); return this.queue.get(slug); }
  async query(sqlRaw, p = []) {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    const rows = (r) => ({ rows: r });
    if (sql.startsWith('SELECT value FROM client_email_state')) return rows(this.state.has(p[0]) ? [{ value: this.state.get(p[0]) }] : []);
    if (sql.startsWith('INSERT INTO client_email_state')) { this.state.set(p[0], p[1]); return rows([]); }
    if (sql.startsWith('SELECT slug, position, held, next_up FROM client_email_queue')) return rows([...this.queue.values()]);
    if (sql.startsWith('SELECT COALESCE(MAX(next_up)')) return rows([{ n: Math.max(0, ...[...this.queue.values()].map((r) => r.next_up || 0)) }]);
    if (sql.startsWith('INSERT INTO client_email_queue')) { this.row(p[0]); return rows([]); }
    if (sql.startsWith('UPDATE client_email_queue SET')) {
      const r = this.row(p[0]);
      const set = sql.slice('UPDATE client_email_queue SET '.length, sql.indexOf(', updated_at'));
      for (const part of set.split(', ')) {
        const [col, val] = part.split(' = ');
        r[col] = val === '$2' ? p[1] : val === 'NULL' ? null : val === 'true';
      }
      return rows([]);
    }
    if (sql.startsWith('INSERT INTO client_email_sends')) {
      if (!this.sends.some((s) => s.tenant_id === p[0] && s.slot_date === p[1] && s.client_id === p[2])) {
        this.sends.push({ id: ++this.id, tenant_id: p[0], slot_date: p[1], client_id: p[2], name: p[3], email: p[4], slug: p[5], reason: p[6], status: 'queued', error: null, message_id: null });
      }
      return rows([]);
    }
    if (sql.startsWith("SELECT * FROM client_email_sends")) return rows(this.sends.filter((s) => s.tenant_id === p[0] && s.slot_date === p[1] && s.status === 'queued'));
    if (sql.startsWith("UPDATE client_email_sends SET status = 'sent'")) { const s = this.sends.find((x) => x.id === p[0]); s.status = 'sent'; s.message_id = p[1]; return rows([]); }
    if (sql.startsWith("UPDATE client_email_sends SET status = 'skipped'")) { const s = this.sends.find((x) => x.id === p[0]); s.status = 'skipped'; s.error = p[1]; return rows([]); }
    if (sql.startsWith("UPDATE client_email_sends SET status = 'failed'")) { const s = this.sends.find((x) => x.id === p[0]); s.status = 'failed'; s.error = p[1]; return rows([]); }
    if (sql.startsWith('SELECT slug, name, status, error FROM client_email_sends')) return rows(this.sends.filter((s) => s.tenant_id === p[0] && s.slot_date === p[1]));
    if (sql.startsWith('SELECT slot_date, slug, status, COUNT')) {
      const g = new Map();
      for (const s of this.sends) { const k = `${s.slot_date}|${s.slug}|${s.status}`; g.set(k, (g.get(k) || 0) + 1); }
      return rows([...g.entries()].map(([k, n]) => { const [slot_date, slug, status] = k.split('|'); return { slot_date, slug, status, n }; }));
    }
    throw new Error(`FakeDb: unexpected SQL: ${sql.slice(0, 80)}`);
  }
}

const E = (slug, kind, importance, essentialOrder, approved = true) =>
  ({ slug, subject: `Subject ${slug}`, kind, importance, essentialOrder: essentialOrder ?? null, approved, approvedOn: approved ? '2026-12-04' : null, body: `Body of **${slug}**.` });
const EMAILS = [
  E('e1', 'why', 'essential', 1), E('e2', 'what-to-do', 'essential', 2),
  E('walk-idea', 'why', 'any-time'), E('calendly', 'what-to-do', 'any-time'),
  E('draft-only', 'why', 'any-time', null, false),
];

const SAT_BEFORE = Date.parse('2026-12-05T03:30:00Z'); // Saturday 1:30pm Brisbane
const SAT_2PM = Date.parse('2026-12-05T04:05:00Z');    // Saturday 2:05pm Brisbane
const FRI = Date.parse('2026-12-04T04:05:00Z');        // Friday 2:05pm Brisbane

function world({ switchOn = true } = {}) {
  const db = new FakeDb();
  queue.__setTestPool(db);
  const people = {
    'Guy-Wilson': { clientId: 'Guy-Wilson', clientName: 'Guy Wilson', clientFirstName: 'Guy', clientEmailAddress: 'guy@example.test', status: 'Active' },
    'Roland-Test': { clientId: 'Roland-Test', clientName: 'Roland Test', clientFirstName: 'Roland', clientEmailAddress: 'roland@example.test', status: 'Active', emailUnsubToken: 'tok-roland' },
    'Owen-Test': { clientId: 'Owen-Test', clientName: 'Owen Test', clientFirstName: 'Owen', clientEmailAddress: 'owen@example.test', status: 'Active', emailUnsubToken: 'tok-owen' },
    'Courtney-Test': { clientId: 'Courtney-Test', clientName: 'Courtney Test', clientFirstName: 'Courtney', clientEmailAddress: 'courtney@example.test', status: 'Active', emailUnsubToken: 'tok-courtney' },
  };
  const touches = [ // Roland and Owen have had both essentials; Courtney is new
    { clientId: 'Roland-Test', kind: 'client-email', key: 'e1' }, { clientId: 'Roland-Test', kind: 'client-email', key: 'e2' },
    { clientId: 'Owen-Test', kind: 'one-pager', key: 'e1' }, { clientId: 'Owen-Test', kind: 'client-email', key: 'e2' },
  ];
  const sent = []; const notes = [];
  const deps = {
    loadEmails: () => ({ emails: EMAILS, problems: [] }),
    markdownToHtml: async (md) => `<p>${md}</p>`,
    sendSwitchOn: () => switchOn,
    audience: async () => ({
      go: ['Roland-Test', 'Owen-Test', 'Courtney-Test'].map((id) => ({ clientId: id, name: people[id].clientName, email: people[id].clientEmailAddress })),
      off: [{ clientId: 'Paused-Test', name: 'Paused Test', reason: 'paused' }],
    }),
    touchStore: {
      touchesFor: async (id, { kinds }) => touches.filter((t) => t.clientId === id && kinds.includes(t.kind)).reverse(),
      keysHad: async (id, kind) => touches.filter((t) => t.clientId === id && t.kind === kind).map((t) => t.key),
      record: async (t) => { touches.push(t); return { ok: true, inserted: true }; },
    },
    clientService: { getClientById: async (id) => people[id] || null },
    unsubUrlFor: (c) => (c.emailUnsubToken ? `https://knowaguy.test/u?t=${c.emailUnsubToken}` : null),
    mailProvider: { sendMessage: async (coach, d) => { sent.push({ from: coach.clientId, ...d }); return { ok: true, messageId: `m${sent.length}` }; } },
    notify: async (tenant, subject, text) => { notes.push({ subject, text }); },
    queue,
  };
  return { db, people, touches, sent, notes, deps };
}

(async () => {
  console.log('\n1. it does nothing until it should');
  await check('not a slot day -> nothing', async () => {
    const w = world(); await queue.start(FRI - 7 * 86400000);
    assert.strictEqual(await queue.tick(FRI, 'Guy-Wilson', w.deps), 'no-slot');
    assert.strictEqual(w.sent.length, 0);
  });
  await check('slot day before 2pm -> nothing', async () => {
    const w = world(); await queue.start(FRI - 7 * 86400000);
    assert.strictEqual(await queue.tick(SAT_BEFORE, 'Guy-Wilson', w.deps), 'no-slot');
  });
  await check('never started -> nothing, even at 2pm on a Saturday', async () => {
    const w = world();
    assert.strictEqual(await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps), 'not-started');
    assert.strictEqual(w.sent.length, 0);
  });
  await check('stopped again -> nothing', async () => {
    const w = world(); await queue.start(FRI); await queue.stop();
    assert.strictEqual(await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps), 'not-started');
  });
  await check('send switch off (staging) -> nothing reaches a client', async () => {
    const w = world({ switchOn: false }); await queue.start(FRI);
    assert.strictEqual(await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps), 'switch-off');
    assert.strictEqual(w.sent.length, 0);
    assert.strictEqual(w.db.sends.length, 0);
  });
  await check('start names the next slot', async () => {
    world(); const next = await queue.start(FRI);
    assert.strictEqual(next.dateStr, '2026-12-05'); assert.strictEqual(next.day, 'Saturday');
  });

  await check('start from a date -> quiet at the slots before it, and the next slot shown is that date', async () => {
    const w = world(); const next = await queue.start(FRI, { from: '2026-12-19' });
    assert.strictEqual(next.dateStr, '2026-12-19'); assert.strictEqual(next.day, 'Saturday');
    assert.strictEqual(await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps), 'before-start');
    assert.strictEqual(await queue.tick(Date.parse('2026-12-16T04:05:00Z'), 'Guy-Wilson', w.deps), 'before-start');
    assert.strictEqual(w.sent.length, 0);
    const o = await queue.overview('Guy-Wilson', FRI, w.deps);
    assert.strictEqual(o.waiting, true); assert.strictEqual(o.next.dateStr, '2026-12-19');
    assert.strictEqual(await queue.tick(Date.parse('2026-12-19T04:05:00Z'), 'Guy-Wilson', w.deps), 'ran');
    assert.ok(w.sent.length > 0);
    assert.strictEqual((await queue.overview('Guy-Wilson', Date.parse('2026-12-20T04:05:00Z'), w.deps)).waiting, false);
  });
  await check('start from a mid-week date -> the first slot after it; a bad date is refused', async () => {
    const w = world(); const next = await queue.start(FRI, { from: '2026-12-17' });
    assert.strictEqual(next.dateStr, '2026-12-19');
    await assert.rejects(() => queue.start(FRI, { from: '19 Dec' }), /not a date/);
    const again = await queue.start(FRI); // the Start button pressed while waiting: the date holds
    assert.strictEqual(again.dateStr, '2026-12-19');
    assert.strictEqual((await queue.overview('Guy-Wilson', FRI, w.deps)).started, '2026-12-19');
  });
  await check('record-had: sent by hand already -> on their record, so the queue never sends it again', async () => {
    const w = world();
    const deps = { ...w.deps,
      clientService: { ...w.deps.clientService, getAllClients: async () => Object.values(w.people) },
      touchStore: { ...w.deps.touchStore, hasHad: async (id, kind, key) => w.touches.some((t) => t.clientId === id && t.kind === kind && t.key === key) } };
    const r = await queue.recordHad({ slug: 'e1', sentAt: '2026-12-05T04:00:00Z', addresses: ['Courtney@Example.test', 'roland@example.test', 'track@elsewhere.test'] }, deps);
    assert.deepStrictEqual(r.recorded, ['Courtney Test']);
    assert.deepStrictEqual(r.already, ['Roland Test']);
    assert.deepStrictEqual(r.unknown, ['track@elsewhere.test']);
    const p = await queue.plan('Guy-Wilson', deps);
    const courtney = p.picks.find((x) => x.client.id === 'Courtney-Test');
    assert.strictEqual(courtney.email.slug, 'e2');
    await assert.rejects(() => queue.recordHad({ slug: 'nope', sentAt: '2026-12-05T04:00:00Z', addresses: [] }, deps), /no email on file/);
  });

  console.log('\n2. a slot');
  await check('each client gets one email, their own copy, from Guy', async () => {
    const w = world(); await queue.start(FRI);
    assert.strictEqual(await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps), 'ran');
    assert.strictEqual(w.sent.length, 3);
    for (const m of w.sent) { assert.strictEqual(m.from, 'Guy-Wilson'); assert.strictEqual(m.to.length, 1); assert.ok(!m.bcc && !m.cc); }
    const by = Object.fromEntries(w.sent.map((m) => [m.to[0].email, m]));
    assert.strictEqual(by['roland@example.test'].subject, 'Subject walk-idea');   // had the essentials -> newest idea
    assert.strictEqual(by['owen@example.test'].subject, 'Subject walk-idea');     // his old one-pager touch counted
    assert.strictEqual(by['courtney@example.test'].subject, 'Subject e1');        // new -> essential 1
    assert.ok(by['courtney@example.test'].html.includes('Hi Network Builders,') && !by['courtney@example.test'].html.includes('Hi Courtney'));
    assert.ok(by['courtney@example.test'].html.includes('tok-courtney'));
    assert.ok(by['courtney@example.test'].html.includes('(I know a) Guy'));
  });
  await check('each send goes on the client\'s record', async () => {
    const w = world(); await queue.start(FRI); await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    const mine = w.touches.filter((t) => t.kind === 'client-email' && t.meta && t.meta.slot === '2026-12-05');
    assert.deepStrictEqual(mine.map((t) => `${t.clientId}:${t.key}`).sort(), ['Courtney-Test:e1', 'Owen-Test:walk-idea', 'Roland-Test:walk-idea']);
  });
  await check('a second tick the same afternoon sends nothing more', async () => {
    const w = world(); await queue.start(FRI);
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.strictEqual(await queue.tick(SAT_2PM + 5 * 60000, 'Guy-Wilson', w.deps), 'done');
    assert.strictEqual(w.sent.length, 3);
  });
  await check('Guy gets one summary, naming who was left off', async () => {
    const w = world(); await queue.start(FRI); await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.strictEqual(w.notes.length, 1);
    assert.ok(/3 sent/.test(w.notes[0].subject));
    assert.ok(w.notes[0].text.includes('Paused Test (paused)'));
  });
  await check('an unapproved email is never sent, even when it is all that is left', async () => {
    const w = world(); await queue.start(FRI);
    for (const k of ['walk-idea', 'calendly']) w.touches.push({ clientId: 'Roland-Test', kind: 'client-email', key: k });
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.ok(!w.sent.some((m) => m.to[0].email === 'roland@example.test'));
    assert.ok(w.notes[0].text.includes('Nothing left to send to: Roland Test'));
  });

  console.log('\n3. changes that land between 2pm and the send');
  const queuedThenSend = async (w, between) => {
    await queue.start(FRI);
    const realSend = w.deps.mailProvider.sendMessage; let first = true;
    w.deps.mailProvider.sendMessage = async (...a) => { if (first) { first = false; await between(); } return realSend(...a); };
  };
  await check('client unsubscribed since -> skipped, not sent', async () => {
    const w = world(); await queue.start(FRI);
    w.people['Courtney-Test'].emailUnsubscribed = true;
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.ok(!w.sent.some((m) => m.to[0].email === 'courtney@example.test'));
    assert.strictEqual(w.db.sends.find((s) => s.client_id === 'Courtney-Test').status, 'skipped');
  });
  await check('client no longer active -> skipped', async () => {
    const w = world(); await queue.start(FRI);
    w.people['Owen-Test'].status = 'Paused';
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.ok(!w.sent.some((m) => m.to[0].email === 'owen@example.test'));
  });
  await check('no unsubscribe link -> skipped', async () => {
    const w = world(); await queue.start(FRI);
    delete w.people['Roland-Test'].emailUnsubToken;
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.strictEqual(w.db.sends.find((s) => s.client_id === 'Roland-Test').status, 'skipped');
  });
  await check('a failed send is marked failed and reported, the others still go', async () => {
    const w = world(); await queue.start(FRI);
    const real = w.deps.mailProvider.sendMessage;
    w.deps.mailProvider.sendMessage = async (c, d) => (d.to[0].email === 'owen@example.test' ? { ok: false, error: 'mailbox said no' } : real(c, d));
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.strictEqual(w.sent.length, 2);
    assert.ok(w.notes[0].text.includes('Owen Test: mailbox said no'));
    assert.ok(!w.touches.some((t) => t.clientId === 'Owen-Test' && t.key === 'walk-idea'));
  });
  void queuedThenSend;

  console.log('\n4. Guy changes the order');
  await check('"send this one next" reaches the new client too, then the flag clears', async () => {
    const w = world(); await queue.start(FRI); await queue.putNext('calendly');
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.ok(w.sent.every((m) => m.subject === 'Subject calendly'));
    assert.deepStrictEqual((await queue.getQueue()).nextUp, []);
  });
  await check('an email on hold goes to nobody', async () => {
    const w = world(); await queue.start(FRI); await queue.hold('walk-idea');
    await queue.tick(SAT_2PM, 'Guy-Wilson', w.deps);
    assert.ok(!w.sent.some((m) => m.subject === 'Subject walk-idea'));
    assert.strictEqual(w.sent.find((m) => m.to[0].email === 'roland@example.test').subject, 'Subject calendly');
  });
  await check('a move stays where Guy put it', async () => {
    world();
    const line = await queue.moveTo('calendly', 1, ['walk-idea', 'calendly']);
    assert.deepStrictEqual(line, ['calendly', 'walk-idea']);
    assert.deepStrictEqual((await queue.getQueue()).order, ['calendly', 'walk-idea']);
  });

  console.log('\n5. the test send');
  await check('goes to Guy only, one copy per different email, and records nothing', async () => {
    const w = world();
    const r = await queue.testSend('Guy-Wilson', w.deps);
    assert.ok(r.ok);
    assert.strictEqual(w.sent.length, 2);
    for (const m of w.sent) { assert.deepStrictEqual(m.to, [{ email: 'guy@example.test' }]); assert.ok(m.subject.startsWith('[TEST - would go to ')); }
    assert.strictEqual(w.db.sends.length, 0);
    assert.ok(!w.touches.some((t) => t.meta));
  });
  await check('works with the send switch off - it cannot reach a client', async () => {
    const w = world({ switchOn: false });
    assert.ok((await queue.testSend('Guy-Wilson', w.deps)).ok);
    assert.ok(w.sent.every((m) => m.to[0].email === 'guy@example.test'));
  });

  console.log('\n6. the chat tool');
  await check('refuses anyone but Guy', async () => {
    const w = world();
    const r = await tool.runEmailQueue({}, 'Roland-Test', w.deps);
    assert.ok(r.isError);
    assert.deepStrictEqual(tool.legacyToolList('Roland-Test'), []);
  });
  await check('show says plainly that the queue is off, and who would get what', async () => {
    const w = world();
    const r = await tool.runEmailQueue({}, 'Guy-Wilson', { ...w.deps, now: FRI });
    assert.ok(r.text.includes('THE QUEUE IS OFF'));
    assert.ok(r.text.includes('Saturday 2026-12-05'));
    assert.ok(r.text.includes('"Subject walk-idea" -> 2 clients'));
    assert.ok(r.text.includes('"Subject e1" -> 1 client (Courtney Test)'));
    assert.ok(r.text.includes('NOT APPROVED YET'));
    assert.ok(!r.isError);
  });
  await check('next / hold / release by a few words of the title', async () => {
    const w = world();
    const d = { ...w.deps, now: FRI };
    assert.ok(!(await tool.runEmailQueue({ action: 'next', email: 'calendly' }, 'Guy-Wilson', d)).isError);
    assert.deepStrictEqual((await queue.getQueue()).nextUp, ['calendly']);
    await tool.runEmailQueue({ action: 'hold', email: 'Subject walk-idea' }, 'Guy-Wilson', d);
    assert.ok((await queue.getQueue()).held.has('walk-idea'));
    await tool.runEmailQueue({ action: 'release', email: 'walk-idea' }, 'Guy-Wilson', d);
    assert.ok(!(await queue.getQueue()).held.has('walk-idea'));
  });
  await check('will not queue an unapproved email, or move an essential', async () => {
    const w = world(); const d = { ...w.deps, now: FRI };
    assert.ok((await tool.runEmailQueue({ action: 'next', email: 'draft-only' }, 'Guy-Wilson', d)).isError);
    assert.ok((await tool.runEmailQueue({ action: 'move', email: 'e1', position: 2 }, 'Guy-Wilson', d)).isError);
  });
  await check('a vague title asks which one, and never guesses', async () => {
    const w = world();
    const r = await tool.runEmailQueue({ action: 'hold', email: 'subject' }, 'Guy-Wilson', { ...w.deps, now: FRI });
    assert.ok(r.isError && /more than one/.test(r.text));
    assert.strictEqual((await queue.getQueue()).held.size, 0);
  });
  await check('why: the reason one client gets what they get', async () => {
    const w = world();
    const r = await tool.runEmailQueue({ action: 'why', client: 'courtney' }, 'Guy-Wilson', { ...w.deps, now: FRI });
    assert.ok(r.text.includes('Subject e1') && r.text.includes('essential 1'));
  });

  console.log('\n6b. the page');
  await check('next slot, the slots after it, and how many have had each email', async () => {
    const w = world();
    const p = await queue.forPage('Guy-Wilson', FRI, w.deps);
    assert.strictEqual(p.started, null);
    assert.deepStrictEqual(p.next, { date: '2026-12-05', day: 'Saturday' });
    assert.strictEqual(p.clients, 3);
    const first = Object.fromEntries(p.nextSlot.emails.map((g) => [g.slug, g.clients]));
    assert.deepStrictEqual(first.e1, ['Courtney Test']);
    assert.strictEqual(p.nextSlot.off[0].name, 'Paused Test');
    // the slot after: Courtney moves on to essential 2, the other two to the next any-time email
    assert.strictEqual(p.later[0].date, '2026-12-09');
    const second = Object.fromEntries(p.later[0].emails.map((g) => [g.slug, g.clients]));
    assert.deepStrictEqual(second.e2, ['Courtney Test']);
    assert.ok(!second.e1, 'nobody is planned the same email twice');
    assert.deepStrictEqual(p.essentials.map((e) => [e.slug, e.had, e.of]), [['e1', 2, 3], ['e2', 2, 3]]);
    assert.deepStrictEqual(p.notReady.map((e) => e.slug), ['draft-only']);
    assert.strictEqual(w.sent.length, 0, 'looking at the page sends nothing');
  });
  await check('the any-time list is in the order Guy set, and a held email is marked', async () => {
    const w = world();
    await queue.moveTo('calendly', 1, ['walk-idea', 'calendly']);
    await queue.hold('walk-idea');
    const p = await queue.forPage('Guy-Wilson', FRI, w.deps);
    assert.deepStrictEqual(p.anyTime.map((e) => e.slug), ['calendly', 'walk-idea']);
    assert.strictEqual(p.anyTime[1].held, true);
    assert.ok(!p.nextSlot.emails.some((g) => g.slug === 'walk-idea'), 'a held email is in no plan');
    assert.ok(!p.later.some((sl) => sl.emails.some((g) => g.slug === 'walk-idea')));
  });
  await check('one email opens as a client sees it', async () => {
    const w = world();
    const p = await queue.preview('e1', w.deps);
    assert.ok(p.html.includes('Hi Network Builders,') && p.html.includes('Body of'));
    assert.strictEqual(await queue.preview('no-such-email', w.deps), null);
  });

  console.log('\n7. the real files in content/client-emails');
  const real = queue.loadEmails();
  await check('every file loads with a valid kind, importance and body', async () => {
    assert.deepStrictEqual(real.problems, []);
    assert.ok(real.emails.length >= 6);
  });
  await check('no two essentials share a number', async () => {
    const nums = real.emails.filter((e) => e.importance === 'essential').map((e) => e.essentialOrder);
    assert.strictEqual(new Set(nums).size, nums.length);
  });
  await check('house style: a spaced short dash, never an em or en dash', async () => {
    for (const f of fs.readdirSync(queue.CONTENT_DIR)) {
      const text = fs.readFileSync(path.join(queue.CONTENT_DIR, f), 'utf8');
      assert.ok(!/[–—]/.test(text), `${f} has a long dash`);
    }
  });
  await check('a real email renders with a greeting, the sign-off and its unsubscribe link', async () => {
    const { html, subject } = await queue.render({ email: real.emails[0], name: 'Roland Illyes', unsubUrl: 'https://knowaguy.com.au/series/unsubscribe?t=abc' });
    assert.ok(subject && html.includes('Hi Network Builders,') && html.includes('(I know a) Guy') && html.includes('unsubscribe?t=abc'));
    assert.ok(!/[–—]/.test(html), 'rendering must not turn " - " into a long dash');
  });

  queue.__setTestPool(null);
  if (failures) { console.error(`\n${failures} failed`); process.exit(1); }
  console.log('\nall passed');
  process.exit(0);
})();
