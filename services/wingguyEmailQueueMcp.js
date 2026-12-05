/**
 * wingguy_email_queue - Guy's window onto the client email queue (services/clientEmailQueue.js).
 *
 * OWNER ONLY. It is how Guy answers, from any chat, the questions he could not answer from Gmail
 * (4 Dec 2026): what is going this week, what is waiting behind it, what has gone - and how he
 * changes the order by saying so. It never writes or edits an email: the wording is the file in
 * content/client-emails, which exists only because Guy approved it in a Claude Code session.
 */

const { z } = require('zod');
const queue = require('./clientEmailQueue');

const OWNER = queue.OWNER;
const ACTIONS = ['show', 'read', 'why', 'next', 'hold', 'release', 'move', 'test', 'start', 'stop'];

const DESCRIPTION = [
  'OWNER ONLY (Guy). The queue of emails that go to ALL of Guy\'s clients by themselves - every Wednesday and Saturday at 2pm Brisbane, from Guy\'s own mailbox, each client getting the most important approved email they have not had yet (a new client starts at essential 1 while long-standing clients get the newest one).',
  'Use it when Guy asks "where\'s my queue", "what\'s going this week", "what\'s next", "what emails are waiting", "has that one gone", "why did Roland get that one", or tells you to reorder: "send the Calendly one next", "hold the introductions one", "move that one up".',
  'Actions: show (default) = this week, what is coming, what has gone, and how many weeks are covered. read = one email in full (email). why = what one client gets next and the reason (client). next = everyone who has not had it gets it at the next slot (email). hold / release = keep one back / let it go again (email). move = place among the any-time emails (email, position). test = send the next slot\'s emails to Guy himself only. start / stop = switch the whole queue on from the next slot / off; start with from (a date) = stay quiet until then, e.g. "start the client emails from 19 December".',
  'This tool cannot write or change an email\'s wording - say so and tell Guy to do that in Claude Code, where new emails are drafted and approved. Present what it returns plainly; do not invent emails that are not listed.',
].join(' ');

const KIND_LABEL = { why: 'why', 'what-to-do': 'what to do' };
const IMPORTANCE_LABEL = { essential: 'essential', 'any-time': 'good any time', news: 'news' };

/** Find one email from what Guy said: a slug, or words from the subject. */
function findEmail(emails, text) {
  const want = String(text || '').trim().toLowerCase();
  if (!want) return { error: 'Which email? Give its title or a few words from it.' };
  const exact = emails.filter((e) => e.slug === want || e.subject.toLowerCase() === want);
  if (exact.length === 1) return { email: exact[0] };
  const words = want.split(/[^a-z0-9']+/).filter((w) => w.length > 2);
  const hits = emails.filter((e) => {
    const hay = `${e.slug} ${e.subject}`.toLowerCase();
    return words.length && words.every((w) => hay.includes(w));
  });
  if (hits.length === 1) return { email: hits[0] };
  if (!hits.length) return { error: `No email matches "${text}". The emails on file: ${emails.map((e) => `"${e.subject}"`).join(', ')}.` };
  return { error: `"${text}" matches more than one: ${hits.map((e) => `"${e.subject}"`).join(', ')}. Which one?` };
}

function label(e) {
  const n = e.importance === 'essential' && e.essentialOrder != null ? `essential ${e.essentialOrder}` : IMPORTANCE_LABEL[e.importance];
  return `"${e.subject}" - ${KIND_LABEL[e.kind] || e.kind}, ${n}`;
}

function showText(o) {
  const out = [];
  const when = o.next ? `${o.next.day} ${o.next.dateStr}, 2pm Brisbane` : 'the next slot';
  if (!o.started) out.push('THE QUEUE IS OFF - nothing will send until you say "start the client emails". What follows is what would go.');
  else if (!o.sendSwitchOn) out.push('Started, but this server is not allowed to send to clients (the staging switch), so nothing goes from here.');
  else if (o.waiting) out.push(`The queue is SET TO START BY ITSELF on ${o.started} - nothing goes to a client before then. After that it runs every Wednesday and Saturday.`);
  else out.push(`The queue is ON (since ${o.started}).`);

  out.push('', `NEXT SLOT - ${when}`);
  if (!o.byEmail.length) out.push('Nothing to send: no approved email is left for anyone.');
  for (const g of o.byEmail) {
    const names = g.clients.map((c) => c.name);
    out.push(`- "${g.email.subject}" -> ${names.length} ${names.length === 1 ? 'client' : 'clients'}${names.length <= 4 ? ` (${names.join(', ')})` : ''}`);
  }
  if (o.nothing.length) out.push(`- Nothing left for: ${o.nothing.map((c) => c.name).join(', ')}`);
  if (o.off.length) out.push(`- Left off: ${o.off.map((x) => `${x.name} (${x.reason})`).join('; ')}`);

  const live = o.emails.filter((e) => e.approved && e.importance !== 'news');
  const rank = new Map(o.queue.order.map((s, i) => [s, i]));
  const essentials = live.filter((e) => e.importance === 'essential').sort((a, b) => a.essentialOrder - b.essentialOrder);
  const anyTime = live.filter((e) => e.importance !== 'essential')
    .sort((a, b) => (rank.has(a.slug) ? rank.get(a.slug) : 1e9) - (rank.has(b.slug) ? rank.get(b.slug) : 1e9) || a.slug.localeCompare(b.slug));
  const flags = (e) => `${o.queue.nextUp.includes(e.slug) ? ' [NEXT - you put it next]' : ''}${o.queue.held.has(e.slug) ? ' [ON HOLD]' : ''}`;
  const hadBy = (e) => o.clients.filter((c) => c.had.includes(e.slug)).length;
  out.push('', `THE ESSENTIALS (${essentials.length} on file) - every client gets these, in this order`);
  for (const e of essentials) out.push(`${e.essentialOrder}. ${label(e)}${flags(e)} - ${hadBy(e)} of ${o.clients.length} have had it`);
  out.push('', `GOOD ANY TIME (${anyTime.length}) - in queue order, for clients who have had the essentials`);
  if (!anyTime.length) out.push('(none on file yet)');
  anyTime.forEach((e, i) => out.push(`${i + 1}. ${label(e)}${flags(e)} - ${hadBy(e)} of ${o.clients.length} have had it`));

  const waiting = o.emails.filter((e) => !e.approved);
  if (waiting.length) out.push('', `NOT APPROVED YET (never sent): ${waiting.map((e) => `"${e.subject}"`).join(', ')}`);
  if (o.problems.length) out.push('', `FILES WITH A PROBLEM (ignored): ${o.problems.map((p) => `${p.file} - ${p.problems.join('; ')}`).join(' | ')}`);

  const weeks = o.slotsLeft / 2;
  out.push('', `COVER: the client with the least still to come has ${o.slotsLeft} ${o.slotsLeft === 1 ? 'email' : 'emails'} left - about ${weeks % 1 ? weeks.toFixed(1) : weeks} ${weeks === 1 ? 'week' : 'weeks'} at two a week.`);

  if (o.recent.length) {
    out.push('', 'ALREADY GONE (newest first)');
    const subjectOf = (slug) => (o.emails.find((e) => e.slug === slug) || { subject: slug }).subject;
    for (const r of o.recent.slice(0, 20)) out.push(`- ${r.slot_date}: "${subjectOf(r.slug)}" - ${r.n} ${r.status}`);
  }
  return out.join('\n');
}

async function runEmailQueue(args = {}, tenant = OWNER, deps = {}) {
  if (tenant !== OWNER) return { text: 'This is Guy\'s own queue of client emails - it is not available on this connection.', isError: true };
  const qd = deps.queue || queue;
  const action = ACTIONS.includes(args.action) ? args.action : 'show';
  const now = deps.now || Date.now();

  if (action === 'show') return { text: showText(await qd.overview(tenant, now, deps)) };
  if (action === 'test') { const r = await qd.testSend(tenant, deps); return { text: r.text, ...(r.ok ? {} : { isError: true }) }; }
  if (action === 'start') {
    const from = String(args.from || '').trim();
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) return { text: 'Give the start date as YYYY-MM-DD.', isError: true };
    const next = await qd.start(now, from ? { from } : {});
    return { text: `Started. The first emails go ${next.day} ${next.dateStr} at 2pm Brisbane, then every Wednesday and Saturday. Say "show my email queue" to see exactly who gets what, or "stop the client emails" to switch it off.` };
  }
  if (action === 'stop') { await qd.stop(); return { text: 'Stopped. Nothing more goes to clients from the queue until you start it again. Emails already sent stay on each client\'s record.' }; }

  const { emails } = (deps.loadEmails || qd.loadEmails)();

  if (action === 'why') {
    const o = await qd.overview(tenant, now, deps);
    const want = String(args.client || '').trim().toLowerCase();
    if (!want) return { text: 'Which client?', isError: true };
    const pick = o.picks.find((p) => `${p.client.id} ${p.client.name}`.toLowerCase().includes(want));
    if (pick) return { text: `${pick.client.name} gets "${pick.email.subject}" at the next slot (${pick.reason}). They have had ${pick.client.had.length} so far.` };
    const off = o.off.find((x) => `${x.clientId} ${x.name}`.toLowerCase().includes(want));
    if (off) return { text: `${off.name} is left off: ${off.reason}.` };
    const none = o.nothing.find((c) => `${c.id} ${c.name}`.toLowerCase().includes(want));
    if (none) return { text: `${none.name} has had every approved email, so nothing goes to them until a new one is added.` };
    return { text: `No active client matches "${args.client}".`, isError: true };
  }

  const found = findEmail(emails, args.email);
  if (found.error) return { text: found.error, isError: true };
  const e = found.email;

  if (action === 'read') return { text: [`${label(e)}${e.approved ? ` - approved ${e.approvedOn}` : ' - NOT approved, will not send'}`, '', `Subject: ${e.subject}`, '', e.body].join('\n') };
  if (!e.approved) return { text: `"${e.subject}" has not been approved, so it cannot be queued. Approve its wording in Claude Code first.`, isError: true };
  if (e.importance === 'news') return { text: `"${e.subject}" is news - it goes to everyone on its own day and does not use a slot. (News sending is not built yet.)`, isError: true };

  if (action === 'next') {
    await qd.putNext(e.slug);
    return { text: `Done - "${e.subject}" goes at the next slot to everyone who has not had it, new clients included. After that the normal order carries on. Say "show my email queue" to check who gets it.` };
  }
  if (action === 'hold') { await qd.hold(e.slug); return { text: `On hold - "${e.subject}" will not be sent to anyone until you release it. Everything else moves up.` }; }
  if (action === 'release') { await qd.release(e.slug); return { text: `Released - "${e.subject}" is back in the queue.` }; }
  if (action === 'move') {
    if (e.importance === 'essential') return { text: `"${e.subject}" is an essential - its place is the number in its file (essential ${e.essentialOrder}), which is changed in Claude Code, not here. To send it sooner, use "next".`, isError: true };
    const n = Number(args.position);
    if (!Number.isInteger(n) || n < 1) return { text: 'Which place? Give a number - 1 is first.', isError: true };
    const anyTime = emails.filter((x) => x.approved && x.importance === 'any-time').map((x) => x.slug);
    const line = await qd.moveTo(e.slug, n, anyTime);
    return { text: `Moved - "${e.subject}" is now number ${line.indexOf(e.slug) + 1} of ${line.length} among the good-any-time emails. It stays where you put it.` };
  }
  return { text: `Unknown action "${args.action}".`, isError: true };
}

const TOOL_DEFS = [
  {
    name: 'wingguy_email_queue',
    description: DESCRIPTION,
    zodSchema: {
      action: z.enum(ACTIONS).optional().describe('show (default) | read | why | next | hold | release | move | test | start | stop'),
      email: z.string().optional().describe('read / next / hold / release / move: the email\'s title, or a few words from it'),
      client: z.string().optional().describe('why: the client\'s name'),
      position: z.number().optional().describe('move: the place to put it, 1 = first'),
      from: z.string().optional().describe('start: a date (YYYY-MM-DD) to stay quiet until - the first emails go at the first slot on or after it'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'show (default) | read | why | next | hold | release | move | test | start | stop' },
        email: { type: 'string', description: 'read / next / hold / release / move: the email\'s title, or a few words from it' },
        client: { type: 'string', description: 'why: the client\'s name' },
        position: { type: 'number', description: 'move: the place to put it, 1 = first' },
        from: { type: 'string', description: 'start: a date (YYYY-MM-DD) to stay quiet until - the first emails go at the first slot on or after it' },
      },
    },
    run: runEmailQueue,
  },
];

function registerWingguyEmailQueueTools(server, tenant = OWNER) {
  if (tenant !== OWNER) return;
  for (const def of TOOL_DEFS) {
    server.registerTool(
      def.name,
      { title: def.name.replace(/_/g, ' '), description: def.description, inputSchema: def.zodSchema },
      async (args) => {
        try {
          const out = await def.run(args || {}, tenant);
          return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
        } catch (e) {
          return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
        }
      },
    );
  }
}

/** Legacy endpoint (the /mcp path, which is always Guy). */
function legacyToolList(tenant = OWNER) {
  if (tenant !== OWNER) return [];
  return TOOL_DEFS.map((d) => ({ name: d.name, description: d.description, inputSchema: d.jsonSchema }));
}

async function legacyToolCall(toolName, args, tenant = OWNER) {
  const def = TOOL_DEFS.find((d) => d.name === toolName);
  if (!def) return null;
  try {
    const out = await def.run(args || {}, tenant);
    return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

require('../utils/clientPhrases').applyClientPhrases(TOOL_DEFS);

module.exports = {
  registerWingguyEmailQueueTools, legacyToolList, legacyToolCall, TOOL_DEFS, runEmailQueue,
  _test: { findEmail, showText },
};
