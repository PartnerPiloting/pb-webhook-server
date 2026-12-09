/**
 * Wingguy introductions MCP tools (Guy, 10 Dec 2026) - for every client, not just Guy.
 *
 *   wingguy_introductions  - who the client has introduced to whom, who has introduced people TO
 *                            them, "have these two met?", and "who should I introduce?" suggestions
 *                            from their own recent calls (services/introductionsLog.js +
 *                            services/introductionMatcher.js).
 *   wingguy_search_people  - "who do I know in aged care?" - search everyone the client knows by role,
 *                            industry or what they do: LinkedIn headlines and companies in the
 *                            contacts warehouse, plus what people said on calls.
 *
 * Why: David Gould built both by hand (his daily checks, 9 Dec 2026) and asked for the second -
 * Wingguy could only search by name, company or email, so matching people relied on his call notes.
 *
 * One definition, both transports (same pattern as wingguyContactsMcp). The tenant comes from the
 * connector token, never from the caller's arguments.
 */

const { z } = require('zod');
const introLog = require('./introductionsLog');
const matcher = require('./introductionMatcher');

const TENANT = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();
const lower = (v) => String(v || '').trim().toLowerCase();
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : '?');

// ---------------------------------------------------------------------------------------------
// wingguy_introductions

async function runIntroductions(args = {}, tenant = TENANT, deps = {}) {
  const log = deps.introLog || introLog;
  const match = deps.matcher || matcher;
  const action = args.action || 'list';
  const a = args.person_a ? { name: String(args.person_a).trim(), email: args.email_a ? lower(args.email_a) : null } : null;
  const b = args.person_b ? { name: String(args.person_b).trim(), email: args.email_b ? lower(args.email_b) : null } : null;

  if (action === 'suggest') {
    // Read any new calls first (a few at a time from the chat; overnight does the rest).
    let refresh = null;
    try { refresh = await match.refreshProfiles(tenant, { maxBuilds: 2 }); } catch (e) { refresh = { error: e.message }; }
    await log.sweepIfStale(tenant);
    const res = await match.suggestIntroductions(tenant, { limit: args.limit });
    const lines = [];
    if (!res.suggestions.length) {
      lines.push(`No suggestions right now - ${res.note || 'nothing clearly worth making'}.`);
      lines.push(`(${res.profiles.length} people from your recorded calls in the last ${match.PROFILE_DAYS} days were considered.)`);
    } else {
      lines.push(`SUGGESTED INTRODUCTIONS - from your recorded calls in the last ${match.PROFILE_DAYS} days (${res.profiles.length} people), none of them introduced to each other yet:`);
      res.suggestions.forEach((s, i) => {
        lines.push('');
        lines.push(`${i + 1}. ${s.a.name} + ${s.b.name}`);
        lines.push(`   Why: ${s.why}`);
        if (s.for_a) lines.push(`   For ${s.a.name.split(' ')[0]}: ${s.for_a}`);
        if (s.for_b) lines.push(`   For ${s.b.name.split(' ')[0]}: ${s.for_b}`);
        lines.push(`   ${s.a.name}: ${s.a.headline || s.a.about || ''} (call ${day(s.a.last_call)})${s.a.email ? ` <${s.a.email}>` : ''}`);
        lines.push(`   ${s.b.name}: ${s.b.headline || s.b.about || ''} (call ${day(s.b.last_call)})${s.b.email ? ` <${s.b.email}>` : ''}`);
      });
      lines.push('');
      lines.push('HOW TO PRESENT: show each pair with its one-line why, and let them pick. Draft ONLY the ones they say yes to.');
      lines.push('ON A YES: check their instructions first (wingguy_rules_list). If they ask each person before introducing (double opt-in), draft a short separate email to each person asking if they would like the introduction - the three-way email comes after both say yes. Otherwise draft the introduction itself with wingguy_create_draft as ONE email to both people - it records itself, so it is never suggested again.');
      lines.push('ON A NO: record it with action=skip (person_a + person_b) so the pair is not suggested again.');
    }
    if (refresh && refresh.blocked) lines.push(`\nNote: new calls could not be read - ${refresh.blocked}.`);
    else if (refresh && refresh.calls && refresh.calls - refresh.cached - refresh.built > 0) {
      lines.push(`\nNote: ${refresh.calls - refresh.cached - refresh.built} recent call(s) not read yet - they are picked up overnight.`);
    }
    return { text: lines.join('\n') };
  }

  if (action === 'skip') {
    if (!a || !b) return { text: 'skip needs person_a and person_b.', isError: true };
    await log.logByHand(tenant, { kind: 'skip', a, b, note: args.note });
    return { text: `Noted - ${a.name} and ${b.name} will not be suggested as an introduction again.` };
  }

  if (action === 'log') {
    if (args.introducer && a) {
      const res = await log.logByHand(tenant, { kind: 'received', introducer: { name: String(args.introducer).trim(), email: null }, person: a, date: args.date, how: args.how, note: args.note });
      return { text: res.created ? `Recorded: ${args.introducer} introduced ${a.name} to you.` : `Already on record: ${args.introducer} introduced ${a.name} to you.` };
    }
    if (!a || !b) return { text: 'log needs person_a and person_b (an introduction you made), or introducer and person_a (one made to you).', isError: true };
    const res = await log.logByHand(tenant, { kind: 'made', a, b, date: args.date, how: args.how, note: args.note });
    return { text: res.created ? `Recorded: you introduced ${a.name} and ${b.name}${args.how ? ` (${args.how})` : ''}.` : `Already on record: ${a.name} and ${b.name} were introduced on ${day(res.row && res.row.introduced_on)}.` };
  }

  // list and met both read the mailbox first when the last read is stale.
  const swept = await log.sweepIfStale(tenant);
  const rows = await log.listRows(tenant);

  if (action === 'met') {
    if (!a || !b) return { text: 'met needs person_a and person_b.', isError: true };
    const hit = log.pairCovered(rows, a, b);
    if (!hit) return { text: `No - ${a.name} and ${b.name} have not been introduced (nothing in your email or your record). Fine to suggest.` };
    return { text: `Yes:\n${log.formatRow(hit)}` };
  }

  // list
  const who = args.person ? String(args.person).trim() : '';
  const mine = rows.filter((r) => r.kind !== 'skip' && r.status !== 'dropped' && log.rowMentions(r, who));
  const made = mine.filter((r) => r.kind === 'made');
  const received = mine.filter((r) => r.kind === 'received');
  const lines = [];
  if (who) lines.push(`INTRODUCTIONS INVOLVING ${who.toUpperCase()} - ${made.length} you made, ${received.length} made to you:`);
  else lines.push(`YOUR INTRODUCTIONS - ${made.length} you made, ${received.length} other people made to you:`);
  // A long list is cut, and SAYS so - a silent cut reads as "that is all of them".
  const SHOW = Math.min(Math.max(parseInt(args.limit, 10) || 40, 1), 200);
  const section = (title, list) => {
    if (!list.length) return;
    lines.push('', title);
    list.slice(0, SHOW).forEach((r) => lines.push(log.formatRow(r)));
    if (list.length > SHOW) lines.push(`... and ${list.length - SHOW} more, older than these - tell the human there are more, and call again with limit=${Math.min(list.length, 200)} or with person=<name> to see them.`);
  };
  section('You introduced:', made);
  section('Introduced to you:', received);
  if (!mine.length) lines.push('', 'None on record.');
  lines.push('', 'Read from your email (one email to two people that reads as an introduction) plus any you logged by hand. One made on LinkedIn, by phone or in person is only here if logged - say "log that I introduced Sarah to Tom".');
  if (swept && swept.skipped) lines.push(`Note: ${swept.skipped} - only introductions drafted through Wingguy or logged by hand are here.`);
  if (swept && swept.error) lines.push(`Note: the email could not be read just now (${swept.error}) - this is the last good read.`);
  return { text: lines.join('\n') };
}

// ---------------------------------------------------------------------------------------------
// wingguy_search_people

let pool;
function getPool() {
  if (pool) return pool;
  const { Pool } = require('pg');
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
  return pool;
}

/** Turn the search into ILIKE patterns: each term is one phrase; % and _ are literal. */
function patternsFor(terms) {
  const list = (Array.isArray(terms) ? terms : String(terms || '').split(/[,;\n]/))
    .map((t) => String(t).trim()).filter((t) => t.length >= 2).slice(0, 12);
  return list.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
}

/** One person per group of warehouse rows (same lead, same LinkedIn profile, same address). */
function personKey(r) {
  return r.lead_record_id || (r.linkedin_slug && `li:${lower(r.linkedin_slug)}`) || (r.email && `em:${lower(r.email)}`) || `nm:${lower(r.name)}`;
}

/**
 * Rank: people from recorded calls first (Wingguy knows what they want), then leads, then everyone
 * else; within each, more of the search terms matched first.
 */
function rankPeople(contacts, profiles, patterns) {
  const toRe = (p) => new RegExp(p.slice(1, -1).replace(/\\([\\%_])/g, '$1').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const res = patterns.map(toRe);
  const hits = (text) => res.filter((re) => re.test(text || '')).length;
  const people = new Map();
  for (const p of profiles || []) {
    const key = p.lead_id;
    people.set(key, {
      name: p.name, email: p.email, headline: p.headline, linkedin: p.linkedin_url, location: null,
      fromCall: { date: p.last_call, about: p.about, looking_for: p.looking_for, offers: p.offers },
      isLead: true, score: hits([p.headline, p.about, p.looking_for, p.offers].join(' ')),
    });
  }
  for (const r of contacts || []) {
    const key = personKey(r);
    const prev = people.get(key);
    const score = hits([r.headline, r.company, r.name].join(' '));
    if (prev) {
      prev.score = Math.max(prev.score, score);
      prev.email = prev.email || r.email; prev.location = prev.location || r.location;
      prev.headline = prev.headline || r.headline; prev.company = prev.company || r.company;
      prev.linkedin = prev.linkedin || (r.linkedin_slug ? `https://www.linkedin.com/in/${r.linkedin_slug}` : null);
      continue;
    }
    people.set(key, {
      name: r.name, email: r.email, headline: r.headline, company: r.company, location: r.location,
      linkedin: r.linkedin_slug ? `https://www.linkedin.com/in/${r.linkedin_slug}` : null,
      isLead: !!r.lead_record_id, sources: r.sources || [], score,
    });
  }
  return [...people.values()].filter((p) => p.score > 0 && p.name)
    .sort((x, y) => (!!y.fromCall - !!x.fromCall) || (y.isLead - x.isLead) || (y.score - x.score) || String(x.name).localeCompare(String(y.name)));
}

async function runSearchPeople(args = {}, tenant = TENANT, deps = {}) {
  const patterns = patternsFor(args.terms);
  if (!patterns.length) return { text: 'Give at least one word or phrase to search for (a role, an industry, a kind of business).', isError: true };
  const limit = Math.min(Math.max(parseInt(args.limit, 10) || 15, 1), 40);
  const loc = args.location ? `%${String(args.location).trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const p = deps.pool || getPool();
  if (!p) return { text: 'The contacts store is not reachable right now.', isError: true };
  const c = await p.connect();
  let contacts = []; let profiles = [];
  try {
    const r = await c.query(
      `SELECT name, email, headline, company, location, linkedin_slug, lead_record_id, sources
         FROM wingguy_contacts
        WHERE coach_client_id = $1
          AND (headline ILIKE ANY($2) OR company ILIKE ANY($2))
          AND ($3::text IS NULL OR location ILIKE $3)
        ORDER BY (lead_record_id IS NOT NULL) DESC, last_seen_at DESC NULLS LAST
        LIMIT 400`,
      [tenant, patterns, loc],
    );
    contacts = r.rows;
    try {
      const pr = await c.query(
        `SELECT * FROM wingguy_intro_profiles WHERE tenant_id = $1 AND NOT not_a_fit
           AND (headline ILIKE ANY($2) OR about ILIKE ANY($2) OR looking_for ILIKE ANY($2) OR offers ILIKE ANY($2))
         ORDER BY last_call DESC LIMIT 50`,
        [tenant, patterns],
      );
      profiles = pr.rows;
    } catch (_) { /* no call profiles yet - the warehouse alone answers */ }
  } finally { c.release(); }

  const ranked = rankPeople(contacts, profiles, patterns);
  if (!ranked.length) {
    return { text: `Nobody found for ${patterns.map((x) => `"${x.slice(1, -1)}"`).join(' / ')}${args.location ? ` in ${args.location}` : ''}. This searches LinkedIn headlines and companies (your connections and leads) and what people said on your recorded calls. Try other words for the same thing (e.g. "hotel", "hospitality", "venue").` };
  }
  const lines = [`PEOPLE YOU KNOW - ${patterns.map((x) => x.slice(1, -1)).join(' / ')}${args.location ? ` - ${args.location}` : ''} (${ranked.length} found${ranked.length > limit ? `, first ${limit} shown` : ''}; people you have had a call with first, then your leads, then your other connections):`];
  for (const x of ranked.slice(0, limit)) {
    const where = x.fromCall ? `call ${day(x.fromCall.date)}` : x.isLead ? 'lead' : (x.sources || []).includes('linkedin') ? 'LinkedIn connection' : 'in your contacts';
    lines.push(`- ${x.name}${x.headline ? ` - ${x.headline}` : ''}${x.company && !String(x.headline || '').includes(x.company) ? ` (${x.company})` : ''}${x.location ? `, ${x.location}` : ''} [${where}]${x.email ? ` <${x.email}>` : ''}${x.linkedin ? ` ${x.linkedin}` : ''}`);
    if (x.fromCall) {
      if (x.fromCall.looking_for) lines.push(`    looking for: ${x.fromCall.looking_for}`);
      if (x.fromCall.offers) lines.push(`    offers: ${x.fromCall.offers}`);
    }
  }
  lines.push('', 'Before suggesting an introduction from this list, check the pair with wingguy_introductions action=met.');
  return { text: lines.join('\n') };
}

// ---------------------------------------------------------------------------------------------

const TOOL_DEFS = [
  {
    name: 'wingguy_introductions',
    description: 'INTRODUCTIONS - who the human has introduced to whom, who has introduced people TO them, whether two people have already been introduced, and suggested introductions from their own recent calls. Read from their own email (any email to two people that reads as an introduction, whether drafted through Wingguy or written by hand, and any email where someone introduced a person to them), plus ones logged by hand. action=list (default): every introduction both ways - "show me everyone I have introduced and everyone introduced to me" - or pass person to narrow to one person on either side: "who have I introduced Sarah to?", "who has Sarah introduced to me?", "show me Owen\'s introductions". action=met: have person_a and person_b already been introduced? - run it BEFORE suggesting or drafting any introduction. action=suggest: "who should I introduce?" - pairs from the people they have had a recorded call with in the last 90 days, each with why; draft only the ones they say yes to. action=skip: they said no to a suggested pair - never suggest it again. action=log: record one made outside email (LinkedIn, phone, in person) - person_a + person_b, or introducer + person_a for one made TO them. Introductions drafted with wingguy_create_draft record themselves - never log those again. This tracks THAT people were introduced, never whether they met - never ask how it went.',
    zodSchema: {
      action: z.enum(['list', 'met', 'suggest', 'skip', 'log']).optional().describe('list (default) | met | suggest | skip | log'),
      person: z.string().optional().describe('list: narrow to introductions involving this person (name or email)'),
      person_a: z.string().optional().describe('met / skip / log: one person, by name'),
      person_b: z.string().optional().describe('met / skip / log: the other person, by name'),
      email_a: z.string().optional().describe('optional: person_a\'s email, for a surer match'),
      email_b: z.string().optional().describe('optional: person_b\'s email, for a surer match'),
      introducer: z.string().optional().describe('log: who introduced person_a TO the human (an introduction made to them)'),
      date: z.string().optional().describe('log: YYYY-MM-DD it was made (default today)'),
      how: z.string().optional().describe('log: LinkedIn, phone, in person, at an event...'),
      note: z.string().optional().describe('skip / log: one line'),
      limit: z.number().optional().describe('suggest: how many (default and most 5). list: how many each way (default 40, most 200)'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'met', 'suggest', 'skip', 'log'], description: 'list (default) | met | suggest | skip | log' },
        person: { type: 'string', description: 'list: narrow to introductions involving this person (name or email)' },
        person_a: { type: 'string', description: 'met / skip / log: one person, by name' },
        person_b: { type: 'string', description: 'met / skip / log: the other person, by name' },
        email_a: { type: 'string', description: 'optional: person_a\'s email, for a surer match' },
        email_b: { type: 'string', description: 'optional: person_b\'s email, for a surer match' },
        introducer: { type: 'string', description: 'log: who introduced person_a TO the human (an introduction made to them)' },
        date: { type: 'string', description: 'log: YYYY-MM-DD it was made (default today)' },
        how: { type: 'string', description: 'log: LinkedIn, phone, in person, at an event...' },
        note: { type: 'string', description: 'skip / log: one line' },
        limit: { type: 'number', description: 'suggest: how many (default and most 5). list: how many each way (default 40, most 200)' },
      },
    },
    run: runIntroductions,
  },
  {
    name: 'wingguy_search_people',
    description: 'Find people the human KNOWS by ROLE, INDUSTRY or WHAT THEY DO - "who do I know in hospitality?", "any accountants in Brisbane?", "who do I know who is retiring?", "who could help a medical device startup?". Searches the LinkedIn headline and company of every connection and lead in their contacts, plus what people said they do, want and offer on recorded calls. Pass terms as a few words or short phrases meaning the same thing (e.g. ["hotel", "hospitality", "venue"]) - it matches any of them, so widen with synonyms rather than one long phrase. Optional location narrows by city or state. People they have had a call with come first, then leads, then other connections. Read-only. For ONE named person use wingguy_find_person instead.',
    zodSchema: {
      terms: z.array(z.string()).describe('Words or short phrases, any of which may match - e.g. ["accountant", "bookkeeper", "CPA"]'),
      location: z.string().optional().describe('Optional: a city, state or country to narrow to'),
      limit: z.number().optional().describe('Max people to show (default 15, max 40)'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        terms: { type: 'array', items: { type: 'string' }, description: 'Words or short phrases, any of which may match - e.g. ["accountant", "bookkeeper", "CPA"]' },
        location: { type: 'string', description: 'Optional: a city, state or country to narrow to' },
        limit: { type: 'number', description: 'Max people to show (default 15, max 40)' },
      },
      required: ['terms'],
    },
    run: runSearchPeople,
  },
];

/** SDK server (the /mcp2 path). `tenant` scopes every call to the caller's client. */
function registerWingguyIntroductionsTools(server, tenant = TENANT) {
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

/** Legacy endpoint (the /mcp path): tools/list entries. */
function legacyToolList() {
  return TOOL_DEFS.map((d) => ({ name: d.name, description: d.description, inputSchema: d.jsonSchema }));
}

/** Legacy endpoint: dispatch a tools/call. Returns the result payload, or null if not ours. */
async function legacyToolCall(toolName, args, tenant = TENANT) {
  const def = TOOL_DEFS.find((d) => d.name === toolName);
  if (!def) return null;
  try {
    const out = await def.run(args || {}, tenant);
    return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// Sentences clients are told to type (content/client-phrases.json) are stamped into the descriptions.
require('../utils/clientPhrases').applyClientPhrases(TOOL_DEFS);

module.exports = { registerWingguyIntroductionsTools, legacyToolList, legacyToolCall, TOOL_DEFS, runIntroductions, runSearchPeople, patternsFor, rankPeople };
