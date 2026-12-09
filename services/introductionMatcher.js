// services/introductionMatcher.js
// "Who should I introduce?" - suggested introductions from a client's own calls (Guy, 10 Dec 2026).
//
// David Gould built this by hand in Claude: a tracker of everyone from his last month of calls - what
// each is looking for, what they offer - and each morning five suggested introductions, oldest calls
// first, drafted only on his yes. Wingguy already holds the calls themselves (recall_meetings, every
// client's note-taker feed), so the tracker writes itself here:
//
//   PROFILES - one per person the client has had a call with in the last PROFILE_DAYS, read ONCE from
//              that call's transcript (Postgres wingguy_intro_profiles, rebuilt only when a newer call
//              with them lands): who they are, what they are looking for, what they offer.
//   SUGGEST  - on request, the model reads the profiles and proposes pairs where both people get
//              something; code then strikes out any pair already introduced (made, drafted, or one of
//              them introduced the other to the client) or turned down before (introductionsLog).
//
// Nothing here drafts or sends. The client says yes in chat and the introduction is drafted the usual
// way (wingguy_create_draft) - which records it, so it is never suggested again.

require('dotenv').config();
const { Pool } = require('pg');
const { noUpfrontThinking } = require('../config/wingguyThinking');
const introLog = require('./introductionsLog');

const PROFILE_DAYS = 90;
const TRANSCRIPT_CHARS = 40000;
const PROFILE_MODEL = process.env.INTRO_PROFILE_MODEL_ID || 'claude-haiku-5-5';
const SUGGEST_MODEL = process.env.WINGGUY_DRAFT_MODEL_ID || 'claude-sonnet-5-5';
const MAX_SUGGESTIONS = 5;

const lower = (v) => String(v || '').trim().toLowerCase();
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

let pool;
function getPool() {
  if (pool) return pool;
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
  return pool;
}
function _setPool(fake) { pool = fake; schemaReady = false; }

let schemaReady = false;
async function query(sql, params) {
  const p = getPool();
  if (!p) throw new Error('DATABASE_URL not set');
  const c = await p.connect();
  try {
    if (!schemaReady) {
      await c.query(`
        CREATE TABLE IF NOT EXISTS wingguy_intro_profiles (
          tenant_id TEXT NOT NULL,
          lead_id TEXT NOT NULL,
          name TEXT,
          email TEXT,
          linkedin_url TEXT,
          headline TEXT,
          meeting_id BIGINT,
          last_call DATE,
          about TEXT,
          looking_for TEXT,
          offers TEXT,
          not_a_fit BOOLEAN NOT NULL DEFAULT false,
          built_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (tenant_id, lead_id)
        );
      `);
      schemaReady = true;
    }
    return await c.query(sql, params);
  } finally { c.release(); }
}

// ---------------------------------------------------------------------------------------------
// Pure parts (tests/introduction-matcher.test.js)

/** The other person's name from a call title: "Adam Nixon & David Gould" -> "Adam Nixon" for David. */
function nameFromTitle(title, selfName) {
  const self = lower(selfName);
  const selfFirst = self.split(' ')[0];
  const parts = String(title || '')
    .replace(/\s+-\s+.*$/, '')                      // "X & Y - VPS recovery" -> "X & Y"
    .replace(/^\s*\d+\s*min(ute)?s?\s+call\s+with\s+/i, '')
    .split(/\s*(?:&|\band\b|<>|\/|,|\|)\s*/i)
    .map((s) => s.replace(/[^\p{L}\p{M}' .-]/gu, '').trim())
    .filter(Boolean);
  if (parts.length < 2) return null;              // no "X & Y" shape - not a one-to-one title
  const others = parts.filter((p) => { const l = lower(p); return l !== self && !(selfFirst && l === selfFirst); });
  return others.length === 1 && others[0].split(' ').length <= 4 ? others[0] : null;
}

/** Parse the model's JSON answer, tolerating prose around it. */
function parseJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.parse(s.slice(a, b + 1).replace(/[\u0000-\u001f]/g, ' ')); } catch (_) { return null; }
}

/**
 * Keep the model's suggestions that are real and allowed: both people are on the profile list, they
 * are not the same person, the pair is not already introduced or turned down, and no person appears
 * in more than one suggestion (one introduction each at a time). Ordered as the model gave them.
 */
function filterSuggestions(raw, profiles, rows, max = MAX_SUGGESTIONS) {
  const byId = new Map(profiles.map((p, i) => [String(i + 1), p]));
  const used = new Set();
  const out = [];
  for (const s of (raw || [])) {
    const a = byId.get(String(s && s.a)); const b = byId.get(String(s && s.b));
    if (!a || !b || a === b) continue;
    if (used.has(a.lead_id) || used.has(b.lead_id)) continue;
    if (introLog.pairCovered(rows, { email: a.email, name: a.name }, { email: b.email, name: b.name })) continue;
    used.add(a.lead_id); used.add(b.lead_id);
    out.push({ a, b, why: String(s.why || '').trim(), for_a: String(s.for_a || '').trim(), for_b: String(s.for_b || '').trim() });
    if (out.length >= max) break;
  }
  return out;
}

function profileLine(p, i) {
  const bits = [`[${i + 1}] ${p.name}${p.headline ? ` - ${p.headline}` : ''} (last call ${day(p.last_call) || '?'})`];
  if (p.about) bits.push(`   Who: ${p.about}`);
  if (p.looking_for) bits.push(`   Looking for: ${p.looking_for}`);
  if (p.offers) bits.push(`   Offers: ${p.offers}`);
  return bits.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Profiles

/** The calls behind the profiles: the latest call with each linked lead in the window. */
async function recentCalls(tenant, days = PROFILE_DAYS) {
  const r = await query(
    `SELECT DISTINCT ON (l.airtable_lead_id) l.airtable_lead_id AS lead_id, m.id AS meeting_id, m.title, m.meeting_start
       FROM recall_meetings m JOIN recall_meeting_leads l ON l.meeting_id = m.id
      WHERE m.coach_client_id = $1 AND m.meeting_start > now() - ($2::int * interval '1 day')
        AND length(coalesce(m.transcript_text, '')) > 2000
      ORDER BY l.airtable_lead_id, m.meeting_start DESC, m.id DESC`,
    [tenant, days],
  );
  return r.rows;
}

const PROFILE_SYSTEM = [
  'You read the transcript of a one-to-one networking call and note what matters for introductions.',
  'Write about the OTHER person on the call, not the client whose call it is.',
  'Answer with ONE JSON object: {"about": "...", "looking_for": "...", "offers": "...", "not_a_fit": false}',
  '- about: one plain line - what they do, the industry, where they are based, career stage (e.g. retiring, just started a business).',
  '- looking_for: who or what they said they want to meet or need - specific (a bookkeeper in Brisbane, investors for a medical device, clients in aged care). Empty string if nothing was said.',
  '- offers: who they could help and how - what they are good at, who they know. Empty string if unclear.',
  '- not_a_fit: true only when this was not a real conversation with them (a group webinar, a sales demo to the client, a tech-support session).',
  'Facts said on the call only - never invent. Australian English. Short spaced dashes " - ", never an em dash.',
  'Refer to people by name or "they" - never he, she, his or her: a name never tells you their pronouns.',
].join('\n');

async function buildProfile(llm, { tenantName, personName, transcript }) {
  const clipped = String(transcript || '').slice(0, TRANSCRIPT_CHARS);
  const resp = await llm.messages.create({
    model: PROFILE_MODEL, max_tokens: 700, thinking: noUpfrontThinking(PROFILE_MODEL),
    system: PROFILE_SYSTEM,
    messages: [{ role: 'user', content: `The client is ${tenantName}. The other person is ${personName || 'named in the transcript'}.\n\nTRANSCRIPT:\n${clipped}` }],
  });
  const text = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return parseJson(text);
}

/**
 * Build or refresh profiles for this tenant's recent calls. Each call is read once: a profile is
 * rebuilt only when a newer call with the person lands. maxBuilds caps the model calls per run.
 */
async function refreshProfiles(tenant, { maxBuilds = 20 } = {}) {
  const out = { calls: 0, built: 0, cached: 0, failed: 0, blocked: null };
  const clientService = require('./clientService');
  const { resolveClientAnthropic } = require('../config/anthropicClient');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return out;

  const calls = await recentCalls(tenant);
  out.calls = calls.length;
  if (!calls.length) return out;
  const have = await query('SELECT lead_id, meeting_id FROM wingguy_intro_profiles WHERE tenant_id = $1', [tenant]);
  const built = new Map(have.rows.map((r) => [r.lead_id, String(r.meeting_id)]));
  const todo = calls.filter((c) => built.get(c.lead_id) !== String(c.meeting_id))
    .sort((x, y) => new Date(y.meeting_start) - new Date(x.meeting_start));
  out.cached = calls.length - todo.length;
  if (!todo.length) return out;

  const { llm, message } = resolveClientAnthropic(coach);
  if (!llm) { out.blocked = message || 'no Anthropic key'; return out; }

  // Who each lead is, from the contacts warehouse (one query, no Airtable round trips).
  const ids = todo.map((c) => c.lead_id);
  const people = new Map();
  try {
    const r = await query(
      `SELECT DISTINCT ON (lead_record_id) lead_record_id, name, email, headline, company, linkedin_slug
         FROM wingguy_contacts WHERE coach_client_id = $1 AND lead_record_id = ANY($2)
        ORDER BY lead_record_id, ('lead' = ANY(sources)) DESC`,
      [tenant, ids],
    );
    for (const row of r.rows) people.set(row.lead_record_id, row);
  } catch (e) { console.warn(`[introductionMatcher] contacts lookup failed (names from titles): ${e.message}`); }

  for (const c of todo.slice(0, maxBuilds)) {
    try {
      const who = people.get(c.lead_id) || {};
      const name = who.name || nameFromTitle(c.title, coach.clientName) || null;
      if (!name) { out.failed++; continue; }
      const t = await query('SELECT transcript_text FROM recall_meetings WHERE id = $1', [c.meeting_id]);
      const prof = await buildProfile(llm, { tenantName: coach.clientName, personName: name, transcript: t.rows[0] && t.rows[0].transcript_text });
      if (!prof) { out.failed++; continue; }
      const headline = [who.headline, who.company && !String(who.headline || '').includes(who.company) ? who.company : null].filter(Boolean).join(' - ') || null;
      await query(
        `INSERT INTO wingguy_intro_profiles (tenant_id, lead_id, name, email, linkedin_url, headline, meeting_id, last_call, about, looking_for, offers, not_a_fit, built_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (tenant_id, lead_id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email, linkedin_url = EXCLUDED.linkedin_url,
           headline = EXCLUDED.headline, meeting_id = EXCLUDED.meeting_id, last_call = EXCLUDED.last_call, about = EXCLUDED.about,
           looking_for = EXCLUDED.looking_for, offers = EXCLUDED.offers, not_a_fit = EXCLUDED.not_a_fit, built_at = now()`,
        [tenant, c.lead_id, name, who.email ? lower(who.email) : null,
          who.linkedin_slug ? `https://www.linkedin.com/in/${who.linkedin_slug}` : null, headline,
          c.meeting_id, day(c.meeting_start), String(prof.about || '').trim() || null,
          String(prof.looking_for || '').trim() || null, String(prof.offers || '').trim() || null, prof.not_a_fit === true],
      );
      out.built++;
    } catch (e) {
      out.failed++;
      const keyReason = require('../config/anthropicClient').anthropicKeyError(e);
      if (keyReason) { out.blocked = `Anthropic key ${keyReason}`; break; }
      console.warn(`[introductionMatcher] profile for lead ${c.lead_id} failed: ${e.message}`);
    }
  }
  return out;
}

async function listProfiles(tenant, days = PROFILE_DAYS) {
  const r = await query(
    `SELECT * FROM wingguy_intro_profiles WHERE tenant_id = $1 AND NOT not_a_fit
       AND last_call > now() - ($2::int * interval '1 day') ORDER BY last_call ASC`,
    [tenant, days],
  );
  return r.rows;
}

// ---------------------------------------------------------------------------------------------
// Suggestions

const SUGGEST_SYSTEM = [
  'You help someone who builds their network by introducing the people they meet to each other.',
  'You see everyone they have had a call with recently: who each person is, what they are looking for, what they offer.',
  `Suggest up to ${MAX_SUGGESTIONS} introductions - PAIRS only, never a group - where both people would clearly get something from meeting.`,
  'A pair can be a business fit (one needs what the other offers) or two good people likely to recommend each other once they know what the other does. A weak introduction costs the person making it credibility with both sides - when nothing is clearly worth it, suggest fewer, or none.',
  'Prefer people whose call was longer ago and who are still waiting for something useful - the list is oldest call first. Use each person in at most one pair.',
  'Never suggest a pair listed under ALREADY INTRODUCED.',
  'Answer with ONE JSON object: {"suggestions": [{"a": <number>, "b": <number>, "why": "<one sentence: why these two, now>", "for_a": "<what a gets>", "for_b": "<what b gets>"}]}',
  'Plain Australian English, facts from the profiles only, no hype, no exclamation marks, short spaced dashes " - " never an em dash.',
  'Refer to people by name or "they" - never he, she, his or her: a name never tells you their pronouns.',
].join('\n');

/**
 * Suggest introductions. Returns { suggestions, profiles, note } - never throws for a missing key or
 * an empty list; those come back as a note for the chat.
 */
async function suggestIntroductions(tenant, { limit = MAX_SUGGESTIONS, deps = {} } = {}) {
  const clientService = deps.clientService || require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { suggestions: [], profiles: [], note: 'client not found' };
  const profiles = await (deps.listProfiles || listProfiles)(tenant);
  if (profiles.length < 2) return { suggestions: [], profiles, note: 'not enough recent calls to match yet - suggestions come from the people you have had a recorded call with in the last 90 days' };
  const rows = await (deps.listRows || introLog.listRows)(tenant);

  // Pairs already done, named, so the model does not waste a suggestion on one.
  const done = [];
  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i]; const b = profiles[j];
      if (introLog.pairCovered(rows, { email: a.email, name: a.name }, { email: b.email, name: b.name })) done.push(`[${i + 1}] + [${j + 1}]`);
    }
  }

  let llm = deps.llm;
  if (!llm) {
    const { resolveClientAnthropic } = require('../config/anthropicClient');
    const r = resolveClientAnthropic(coach);
    if (!r.llm) return { suggestions: [], profiles, note: r.message || 'no Anthropic key on file' };
    llm = r.llm;
  }
  const material = [
    `Today is ${new Date().toISOString().slice(0, 10)}. The person making the introductions is ${coach.clientName}.`,
    '', 'PEOPLE (oldest call first):', ...profiles.map(profileLine),
    '', 'ALREADY INTRODUCED:', done.length ? done.join(', ') : '(none)',
  ].join('\n');
  const resp = await llm.messages.create({
    model: SUGGEST_MODEL, max_tokens: 1800, thinking: noUpfrontThinking(SUGGEST_MODEL),
    system: SUGGEST_SYSTEM,
    messages: [{ role: 'user', content: material }],
  });
  const text = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = parseJson(text);
  const suggestions = filterSuggestions(parsed && parsed.suggestions, profiles, rows, Math.min(limit || MAX_SUGGESTIONS, MAX_SUGGESTIONS));
  return { suggestions, profiles, note: suggestions.length ? null : 'no introduction among your recent calls is clearly worth making right now' };
}

module.exports = {
  PROFILE_DAYS,
  MAX_SUGGESTIONS,
  nameFromTitle,
  parseJson,
  filterSuggestions,
  profileLine,
  refreshProfiles,
  listProfiles,
  suggestIntroductions,
  _setPool,
};
