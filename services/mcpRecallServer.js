/**
 * Recall transcripts MCP server — modern Streamable HTTP transport for claude.ai chats.
 *
 * WHY THIS EXISTS (2026-07-03): the legacy hand-rolled JSON-RPC endpoint
 * (routes/recallWebhookRoutes.js POST /mcp/:token) registers fine in claude.ai settings but
 * chats never surface its tools — while a reference connector built on the official MCP SDK
 * (Cloudflare docs) works in the same chats. claude.ai's chat runtime now effectively
 * requires the real Streamable HTTP transport. This mounts the SAME three tools via the
 * official SDK (same pattern as services/mcpPersonalServer.js). The legacy endpoint stays
 * untouched as a fallback for older clients.
 *
 * URL: POST /mcp2/:token   where :token = MCP_CONNECTOR_TOKEN (URL-safe) or PB_WEBHOOK_SECRET.
 *
 * ⚠ NAMING: "recall" = the source-agnostic transcript STORE, not the Recall.ai service.
 */

const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const express = require('express');

const clientService = require('./clientService');
const { findLeadByEmail } = require('./inboundEmailService');
const { getMeetingsForLead, getParticipantsForMeeting, findMeetingsByFathomRecordingId, findMeetingsForCoach, getMeetingById } = require('./recallWebhookDb');
const { normalizeFathomApiTranscript } = require('./fathomIngestService');
const { registerWingguyRulesTools } = require('./wingguyRulesMcp');
const { registerWingguyBookingTools } = require('./wingguyBookingMcp');
const { registerWingguyMailTools } = require('./wingguyMailMcp');
const { registerWingguyLeadsTools } = require('./wingguyLeadsMcp');
const { registerWingguyScoringTools } = require('./wingguyScoringMcp');
const { registerWingguyReconnectTools } = require('./wingguyReconnectMcp');
const { registerWingguyGetStartedTools } = require('./wingguyGetStartedMcp');
const { registerRecallImportTools } = require('./recallImportMcp');
const { registerCaptureControlTools } = require('./captureControlMcp');
const { registerWingguyContactsTools } = require('./wingguyContactsMcp');
const { registerWingguyIntroductionsTools } = require('./wingguyIntroductionsMcp');
const { registerMachineClipboardTools } = require('./machineClipboardMcp');
const { registerWingguyInboxTools } = require('./wingguyInboxMcp');
const { registerWingguyTopUpTools } = require('./wingguyTopUpMcp');
const { registerWingguyCampaignSettingsTools } = require('./wingguyCampaignSettingsMcp');
const { registerWisprTools } = require('./wisprMcp');
const { registerWingguyCodeJobsTools } = require('./wingguyCodeJobsMcp');
const { registerWingguyEmailQueueTools } = require('./wingguyEmailQueueMcp');
const connectorSeen = require('./connectorSeenStore');

const BASE = '/mcp2';
const DEFAULT_COACH_CLIENT_ID = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();
const FATHOM_API_BASE = 'https://api.fathom.ai/external/v1';

function validTokens() {
  return [process.env.PB_WEBHOOK_SECRET, process.env.MCP_CONNECTOR_TOKEN]
    .map((t) => (t || '').trim())
    .filter(Boolean);
}

// THE SHARED "MASTER" CONNECTOR ADDRESS (14 Oct 2026). A shared secret cannot say who is calling,
// so it maps to the owner - Ashley Knowles' Claude ran as Guy on it for weeks. Every client and the
// owner now connect on a personal link (their Portal Token), so the shared secret can be switched
// off: CONNECTOR_SHARED_SECRET=off on Render and nothing maps to the owner by default any more.
// Read per call, so flipping the env var is the whole change. Default stays ON so nobody is cut
// off by a deploy.
function sharedSecretAllowed() {
  return String(process.env.CONNECTOR_SHARED_SECRET || '').trim().toLowerCase() !== 'off';
}
function isSharedSecret(token) {
  return validTokens().includes(String(token || ''));
}

// Multi-tenant connector auth (roadmap step 3). OFF by default: until this flag is on, ONLY the
// shared connector secrets authenticate and everything maps to Guy — byte-identical to before.
// Flip WINGGUY_CONNECTOR_MULTITENANT=1 (staging first) to also accept per-client Portal Tokens.
const CONNECTOR_MULTITENANT = String(process.env.WINGGUY_CONNECTOR_MULTITENANT || '').trim() === '1';

/**
 * Resolve the URL :token to the coach/tenant clientId whose data this call operates on.
 *   - a shared connector secret (PB_WEBHOOK_SECRET / MCP_CONNECTOR_TOKEN) => Guy (DEFAULT), unchanged.
 *   - else, when multi-tenant is ON, an ACTIVE client's Portal Token => that client's clientId.
 *   - otherwise null => 401 (fail closed; a lookup error is also treated as unauthorized).
 * The same Portal Token the Chrome extension already sends (x-portal-token) identifies the client here.
 */
async function resolveCoachClientId(token) {
  const t = String(token || '');
  if (!t) return null;
  if (isSharedSecret(t)) return sharedSecretAllowed() ? DEFAULT_COACH_CLIENT_ID : null;
  if (!CONNECTOR_MULTITENANT) return null;
  try {
    const client = await clientService.getClientByPortalToken(t);
    if (client && client.status === 'Active' && client.clientId) return client.clientId;
  } catch (_e) {
    // fail closed — an Airtable hiccup must not widen access
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tool executors (ported from the legacy /mcp/:token endpoint — same behaviour)
// ---------------------------------------------------------------------------

async function replaceParticipantLabels(text, meetingId) {
  if (!text || !meetingId) return text;
  let rows;
  try {
    rows = await getParticipantsForMeeting(meetingId);
  } catch {
    return text;
  }
  let result = text;
  for (const p of rows || []) {
    if (p.verified_name && p.speaker_label && String(p.speaker_label).startsWith('Participant ')) {
      const escaped = String(p.speaker_label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(new RegExp(escaped, 'g'), p.verified_name);
    }
  }
  return result;
}

// ── Wispr feed hooks ────────────────────────────────────────────────────────────────────────
// Both return "nothing to say" for a tenant the feed is off for or who never connected Wispr, and
// neither is allowed to break a transcript lookup: any failure in the feed is logged and ignored.
async function wisprPrepare(coachClientId) {
  try { return await require('./wisprFeedService').prepareForTranscriptRequest(coachClientId); }
  catch (e) { console.warn(`mcpRecallServer: wispr prepare failed for ${coachClientId}: ${e.message}`); return null; }
}
async function wisprDecide(ctx, q) {
  if (!ctx) return {};
  try { return await require('./wisprFeedService').decideTranscriptReply(ctx, q); }
  catch (e) { console.warn(`mcpRecallServer: wispr decide failed: ${e.message}`); return {}; }
}
/** A reply with nothing found: lead with what the feed has to say about why. */
function wisprLead(say, text) {
  const head = (say && (say.block || say.prefix)) || '';
  return head ? `${head}\n\n${text}` : text;
}

async function runRecallLatestTranscript({ email, after }, coachClientId = DEFAULT_COACH_CLIENT_ID) {
  let wisprNote = '';
  const clean = (email || '').trim().toLowerCase();
  if (!clean || !clean.includes('@')) return { text: 'Error: a valid email address is required.', isError: true };

  const coachClient = await clientService.getClientById(coachClientId);
  if (!coachClient?.airtableBaseId) return { text: 'Server config error: coach base not set.', isError: true };
  // WISPR FEED (13 Nov 2026): for a Wispr-connected tenant, check Wispr NOW so a call that ended a
  // minute ago is in the store before we look. null for everyone else - nothing below changes.
  const wispr = await wisprPrepare(coachClientId);
  const lead = await findLeadByEmail(coachClient, clean);
  // A miss is never silent (Rick Wong / Cynthia Lau, 2026-09-04): before saying "no lead" or
  // "no meetings", check the parked list and, if the person is there, say so and name the door.
  const { waitingHintForEmail, waitingHintForLead } = require('./pendingPeopleLookup');
  if (!lead?.id) {
    const hint = await waitingHintForEmail(coachClient, clean);
    const say = await wisprDecide(wispr, { person: { email: clean } });
    return { text: wisprLead(say, `No lead found for email: ${clean}${hint}`), isError: !hint && !say.block && !say.prefix };
  }

  const leadName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || clean;
  let rows = await getMeetingsForLead(lead.id, 100);
  if (after) {
    const afterMs = new Date(after).getTime();
    if (!isNaN(afterMs)) {
      rows = rows.filter((r) => {
        const t = r.meeting_start || r.created_at;
        return t && new Date(t).getTime() >= afterMs;
      });
    }
  }
  if (!rows || rows.length === 0) {
    const hint = await waitingHintForLead(coachClient, { name: leadName, email: lead.email || clean });
    const say = await wisprDecide(wispr, { person: { name: leadName, email: clean } });
    return { text: wisprLead(say, `No meetings found for ${leadName} (${clean}).${hint}`) };
  }

  // Prefer the newest meeting that actually HAS a transcript. A header-only row (capture failed,
  // or an auto-split child built from a calendar event with no utterances) otherwise wins on
  // recency and gets served as "the meeting" — a confident header with nothing in it, which reads
  // as coverage. If every row is empty, say so plainly rather than returning a hollow header.
  const hasBody = (r) => r && r.transcript_text && String(r.transcript_text).trim();
  const latest = rows.find(hasBody);
  if (!latest) {
    const newest = rows[0];
    const when = newest.meeting_start || newest.created_at;
    return {
      text:
        `A meeting record exists for ${leadName} (${clean}) — "${newest.title || 'Meeting'}" (#${newest.meeting_id})` +
        `${when ? ` on ${when}` : ''} — but it has NO transcript body${rows.length > 1 ? ` (nor do the other ${rows.length - 1} record(s) for them)` : ''}.\n\n` +
        `The meeting was booked and filed, but the recording never landed. Do NOT treat this as "nothing was discussed" — the transcript is missing, not empty. Check Fathom for the recording; if it's within retention it can be re-ingested.`,
      isError: true,
    };
  }
  const skipped = rows.indexOf(latest);
  {
    // Never serve an older call with this person while Wispr holds a newer one that is not ready
    // or has no name yet - say so instead (the reply names this call so it can still be asked for).
    const when = latest.meeting_start || latest.created_at;
    const say = await wisprDecide(wispr, {
      foundStartMs: when ? new Date(when).getTime() : null,
      person: { name: leadName, email: clean },
      foundLabel: `#${latest.meeting_id} "${latest.title || 'Meeting'}" with ${leadName}${when ? ` on ${new Date(when).toISOString()}` : ''}`,
    });
    if (say.block) return { text: say.block };
    if (say.prefix) wisprNote = `${say.prefix}\n\n`;
  }
  const transcript = await replaceParticipantLabels(latest.transcript_text || '', latest.meeting_id);
  const durMin = latest.duration_seconds ? Math.round(latest.duration_seconds / 60) : null;
  const header = [
    `Meeting: ${latest.title || 'Meeting'} (#${latest.meeting_id})`,
    `Lead: ${leadName} (${clean})`,
    latest.meeting_start || latest.created_at ? `Date: ${latest.meeting_start || latest.created_at}` : '',
    durMin ? `Duration: ${durMin} min` : '',
    skipped ? `⚠ NB: ${skipped} more recent record(s) for this lead have no transcript body — this is the newest one that does.` : '',
    '---',
    '',
  ].filter(Boolean).join('\n');
  return { text: wisprNote + header + transcript };
}

/**
 * "Get me the transcript of my last call with Guy" - find a stored call by name, title word or date,
 * across EVERY call this client has, not only calls filed under a lead. Serves the newest match in
 * full and lists the other matches so the model can ask for a different one by meeting_id.
 */
async function runRecallFindTranscript({ query, after, before, meeting_id }, coachClientId = DEFAULT_COACH_CLIENT_ID) {
  const includeUnowned = coachClientId === DEFAULT_COACH_CLIENT_ID;
  let pick = null;
  let others = [];
  let wisprNote = '';
  // An exact meeting number is an exact ask - nothing to check or second-guess.
  const exact = meeting_id != null && String(meeting_id).trim();
  const wispr = exact ? null : await wisprPrepare(coachClientId);
  const wisprQ = {
    person: String(query || '').trim() ? { name: String(query).trim() } : null,
    beforeMs: before && !isNaN(Date.parse(before)) ? Date.parse(before) : null,
  };
  if (meeting_id != null && String(meeting_id).trim()) {
    pick = await getMeetingById(meeting_id, coachClientId);
    const owned = pick && (pick.coach_client_id ? pick.coach_client_id === coachClientId : includeUnowned);
    if (!owned) {
      return { text: `No stored call #${meeting_id} for this client.`, isError: true };
    }
  } else {
    const words = String(query || '').split(/\s+/).filter((w) => w.length > 1);
    const rows = await findMeetingsForCoach(coachClientId, { words, after, before, limit: 10, includeUnowned });
    if (!rows.length) {
      const say = await wisprDecide(wispr, wisprQ);
      return {
        text: wisprLead(say, `No stored call matched${words.length ? ` "${words.join(' ')}"` : ''}${after || before ? ' in that date range' : ''}. `
          + 'Try fewer words (just a first name), a wider date range, or no query at all to see the most recent calls.'),
      };
    }
    pick = await getMeetingById(rows[0].id, coachClientId);
    others = rows.slice(1);
    const pickWhen = pick.meeting_start || pick.created_at;
    const say = await wisprDecide(wispr, {
      ...wisprQ,
      foundStartMs: pickWhen ? new Date(pickWhen).getTime() : null,
      foundMeetingId: pick.id,
      foundLabel: `#${pick.id} "${pick.title || 'Meeting'}"${pickWhen ? ` on ${new Date(pickWhen).toISOString()}` : ''}`,
    });
    if (say.block) return { text: say.block };
    if (say.prefix) wisprNote = `${say.prefix}\n\n`;
  }
  const when = pick.meeting_start || pick.created_at;
  const durMin = pick.duration_seconds ? Math.round(pick.duration_seconds / 60) : null;
  const transcript = await replaceParticipantLabels(pick.transcript_text || '', pick.id);
  const header = [
    `Meeting: ${pick.title || 'Meeting'} (#${pick.id})`,
    when ? `Date: ${new Date(when).toISOString()}` : '',
    durMin ? `Duration: ${durMin} min` : '',
    pick.source ? `Recorded by: ${pick.source}` : '',
    others.length
      ? `Other matching calls (ask again with meeting_id for one of these):\n${others.map((r) => `  - #${r.id} "${r.title || 'Meeting'}" ${new Date(r.meeting_start || r.created_at).toISOString()}`).join('\n')}`
      : '',
    '---',
    '',
  ].filter(Boolean).join('\n');
  return { text: wisprNote + header + (transcript || '(empty transcript)') };
}

async function fathomFetchMeetings(apiKey, { includeTranscript = false, createdAfter } = {}) {
  const u = new URL(`${FATHOM_API_BASE}/meetings`);
  u.searchParams.set('limit', '25');
  if (includeTranscript) u.searchParams.set('include_transcript', 'true');
  if (createdAfter) u.searchParams.set('created_after', createdAfter);
  const r = await fetch(u.toString(), { headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`Fathom API ${r.status} ${r.statusText}`);
  const data = await r.json();
  return data.items || data.meetings || data.data || [];
}

function fathomMeetingSummary(m) {
  const start = m.recording_start_time || m.scheduled_start_time || m.created_at || '';
  const end = m.recording_end_time || m.scheduled_end_time || '';
  let durMin = null;
  if (start && end) {
    const d = (Date.parse(end) - Date.parse(start)) / 60000;
    if (Number.isFinite(d) && d > 0) durMin = Math.round(d);
  }
  const invitees = (m.calendar_invitees || m.invitees || [])
    .filter((p) => p && p.is_external)
    .map((p) => `${p.name || '?'} <${p.email || '?'}>`);
  return {
    recordingId: String(m.recording_id ?? m.id ?? '?'),
    title: m.title || m.meeting_title || '(untitled)',
    start,
    durMin,
    invitees,
  };
}

function fathomMeetingMatches(m, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const s = fathomMeetingSummary(m);
  return s.title.toLowerCase().includes(q) || s.invitees.some((i) => i.toLowerCase().includes(q));
}

async function coachFathomKey(coachClientId = DEFAULT_COACH_CLIENT_ID) {
  const coachClient = await clientService.getClientById(coachClientId);
  if (!coachClient?.fathomApiKey) throw new Error('Server config error: no Fathom API key for the coach client.');
  return coachClient.fathomApiKey;
}

/**
 * What the STORE did with a raw Fathom recording, said in the raw tool's own output.
 * A back-to-back session is ONE lump in the Fathom API even after the splitter has filed it as
 * separate per-person meetings — on 2026-07-28 that lump was misread as "Rick is filed under
 * April" and a "repair" was offered against data that was already correct. The guard is
 * structural: every raw-feed response carries the filing verdict, so the wrong conclusion cannot
 * be drawn from the raw view alone. Distinguishes "not ingested" from "could not check".
 */
async function storeFilingStatus(fathomRecordingId) {
  let rows;
  try {
    rows = await findMeetingsByFathomRecordingId(fathomRecordingId);
  } catch {
    rows = null;
  }
  if (rows === null) {
    return 'Store cross-check UNAVAILABLE — could not reach the transcript store; do not draw filing conclusions either way.';
  }
  if (!rows.length) {
    return 'Store status: NOT in the transcript store yet (not ingested, or ingest failed) — the poller may still be coming.';
  }
  const parts = rows.map((m) => {
    const mins = m.duration_seconds ? `${Math.round(m.duration_seconds / 60)} min` : '?';
    return `#${m.id} "${m.title}" (${mins}${m.has_transcript ? '' : ', EMPTY'})`;
  });
  return `Store status: ALREADY FILED as ${rows.length} meeting(s): ${parts.join(' + ')}. `
    + 'The splitter has done its job — do NOT diagnose mis-filing from this raw lump. '
    + 'For a per-person transcript use recall_latest_transcript.';
}

async function runFathomListMeetings({ query, after }, coachClientId = DEFAULT_COACH_CLIENT_ID) {
  const key = await coachFathomKey(coachClientId);
  let items = await fathomFetchMeetings(key, { createdAfter: after });
  items = items.filter((m) => fathomMeetingMatches(m, query));
  if (!items.length) return { text: 'No Fathom recordings matched.' };
  const lines = await Promise.all(items.map(async (m) => {
    const s = fathomMeetingSummary(m);
    // Per-recording store verdict: a back-to-back lump lists under ONE title here even when the
    // store has already split it into several meetings — say what the store holds, per line.
    let filed = '';
    try {
      const rows = await findMeetingsByFathomRecordingId(s.recordingId);
      if (rows === null) filed = ' | store: could not check';
      else if (!rows.length) filed = ' | store: not ingested';
      else filed = ` | store: filed as ${rows.length} meeting(s) — ${rows.map((r) => `#${r.id} "${r.title}"`).join(' + ')}`;
    } catch { filed = ' | store: could not check'; }
    return `- recording_id=${s.recordingId} | "${s.title}" | start=${s.start}${s.durMin ? ` | ${s.durMin} min` : ''}${s.invitees.length ? ` | invitees: ${s.invitees.join(', ')}` : ''}${filed}`;
  }));
  return { text: `Fathom recordings (newest window, ${items.length} shown). NOTE: a raw recording can span back-to-back calls — the "store:" field on each line is the filing truth.\n${lines.join('\n')}` };
}

async function runFathomTranscript({ recording_id, query, after }, coachClientId = DEFAULT_COACH_CLIENT_ID) {
  if (!recording_id && !(query || '').trim()) {
    return { text: 'Provide recording_id (from fathom_list_meetings) or a query (title / invitee name / email).', isError: true };
  }
  const key = await coachFathomKey(coachClientId);
  const items = await fathomFetchMeetings(key, { includeTranscript: true, createdAfter: after });
  let meeting = null;
  if (recording_id) {
    meeting = items.find((m) => String(m.recording_id ?? m.id) === String(recording_id));
  } else {
    const matches = items.filter((m) => fathomMeetingMatches(m, query));
    matches.sort((a, b) => Date.parse(fathomMeetingSummary(b).start || 0) - Date.parse(fathomMeetingSummary(a).start || 0));
    meeting = matches[0] || null;
  }
  if (!meeting) return { text: 'No matching Fathom recording found in the recent window. Try fathom_list_meetings to see what is available.', isError: true };

  const transcript = normalizeFathomApiTranscript(meeting);
  if (!transcript) return { text: 'Recording found but its transcript is empty (Fathom may still be processing it).', isError: true };
  const s = fathomMeetingSummary(meeting);
  const header = [
    `Fathom recording: "${s.title}" (recording_id=${s.recordingId})`,
    `Start: ${s.start}${s.durMin ? ` | Duration: ${s.durMin} min` : ''}`,
    s.invitees.length ? `External invitees: ${s.invitees.join(', ')}` : '',
    'Source: Fathom API direct (raw recording — may span back-to-back calls; check timestamps/speakers)',
    await storeFilingStatus(s.recordingId),
    '---',
    '',
  ].filter(Boolean).join('\n');
  return { text: header + transcript };
}

function asMcpResult(out) {
  return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
}

// ---------------------------------------------------------------------------
// SDK server + Streamable HTTP mount
// ---------------------------------------------------------------------------

/**
 * Does this tenant record on Fathom? The two fathom_* tools only work with a Fathom key; offered to a
 * Fireflies or Wispr client they are a wrong turn that ends in "no Fathom API key" (Rick Wong,
 * 29 Sep 2026). A lookup failure keeps them on - hiding a working tool is the worse miss.
 */
async function tenantHasFathom(coachClientId) {
  try {
    const c = await clientService.getClientById(coachClientId);
    return !!(c && c.fathomApiKey);
  } catch {
    return true;
  }
}

function createRecallMcpServer(coachClientId = DEFAULT_COACH_CLIENT_ID, { hasFathom = true } = {}) {
  // Server-level instructions sit ABOVE every tool description - the one steer the model reads
  // before it has looked at a single tool. Added 19 Sep 2026 after "help me set up my Linked
  // Helper machine" (the sentence a client's email told them to type) was answered from the
  // model's own memory: wingguy_learn's description did not claim machine setup, and nothing
  // higher up said "this system has its own answers - ask it first". Now something does.
  const server = new McpServer(
    { name: 'recall-transcript', version: '2.0.0' },
    {
      instructions:
        "This is Wingguy - Guy Wilson's I Know A Guy system, plugged into this chat for one client. "
        + "For ANY question about how the method works, or about setting up, buying or fixing any part of the kit it "
        + "runs on (the Linked Helper machine and where to buy it, Linked Helper itself, the Chrome extension, the Claude "
        + "connection, the Anthropic key, scoring, campaigns, the portal), call wingguy_learn FIRST and present its answer "
        + "as Guy's own words. Never answer those from memory, from past chats, or from general knowledge about computers "
        + "or LinkedIn - Guy runs a specific setup with specific suppliers, and an answer that is right in general is wrong "
        + "for this client, and they cannot tell the difference. If wingguy_learn does not cover it, say so and point them to Guy. "
        + "One exception: when they want to OPEN, see or get into their Linked Helper machine (they may call it their VPS or "
        + "server), call wingguy_open_machine - it returns their own link, which is what they are asking for. "
        + "Likewise when they want to OPEN or find their Wingguy portal (the website where they work their leads), call "
        + "wingguy_open_portal - it returns their own portal link. "
        + "EMAIL: when they say \"send X an email\", \"email X\", \"email me\" or anything like it, that means WRITE A DRAFT with "
        + "wingguy_create_draft - never say you cannot send email and stop there. Wingguy never sends; the draft lands in their "
        + "own Drafts folder (Outlook, Gmail, whichever they connected) and they read it and press send themselves. Write the "
        + "draft, then tell them where it is. This applies even when the email is to themselves. "
        + "WRITING: before you write ANY message, email or LinkedIn reply for them - even a short one, even when you think "
        + "you already know how they like things written - call wingguy_rules_list, then wingguy_rule_get on the instructions "
        + "that apply, and follow them. They are this client's own instructions, they change, and anything you remember of "
        + "them may be out of date. Then make the draft with wingguy_create_draft. "
        // 14 Nov 2026: Meagan said never to use "leave it to me" / "leave it with me"; her Claude saved it to its own
        // memory and told her so. Claude's memory never reaches the drafts Wingguy writes in the portal and extension.
        + "BANNED WORDS AND HOW THEY LIKE THINGS WRITTEN: when they say a word or phrase must never be used (\"never use X\", "
        + "\"stop saying X\", \"don't write X\", \"I hate the word X\"), call wingguy_banned_words with it straight away. When "
        + "they tell you how they like things written (\"keep it shorter\", \"never sound salesy\"), use wingguy_rule_propose. "
        + "NEVER save these only to your own memory and NEVER just promise to remember them - your memory reaches only this "
        + "chat, while Wingguy writes their drafts in the portal and the extension too, and only Wingguy's own list and "
        + "instructions reach those. Then say back exactly what was added. "
        + "INBOX: when they ask to go through, check, sort or clear their inbox or their email (\"go through my inbox\", "
        + "\"what's in my email?\", \"anything I need to deal with?\"), call wingguy_inbox - never a Gmail or Outlook connector. "
        + "It is their own mailbox, it knows who their clients and contacts are, checks every to-do live before passing it "
        + "on, and archives only on their yes. A plain mail connector does none of that. "
        // 10 Nov 2026: "what can wingguy do" in a fresh chat got "Planning how to describe Wingguy's tools" - the chat
        // read the tool list and wrote its own feature summary (coach-only tools included). wingguy_vision was never called.
        + "WHAT IT CAN DO: when they ask what Wingguy can do, what they can do with it, what it is, how it works or what is "
        + "new (\"what can Wingguy do?\", \"what can I do with Wingguy?\", \"what is Wingguy?\"), call wingguy_vision and give "
        + "them its answer word for word, with its page link. NEVER answer by describing or listing these tools yourself - "
        + "the tool list is plumbing, it includes things this person cannot use, and Guy has written the answer he wants "
        + "them to get. It is five or six lines; add nothing to it.",
    },
  );

  server.registerTool(
    'recall_latest_transcript',
    {
      title: 'Latest transcript for a lead (reviewed store)',
      description:
        'Fetches the latest meeting transcript for a LEAD (by email) from the reviewed transcript STORE (meetings already filed and split per person). For "my last call", a call with someone who is not a lead (Guy, a colleague, a client), or a call you can only describe by name, title or date, use recall_find_transcript instead - it searches every stored call. If the result looks wrong (missing, empty, or contains a different person\'s call), try recall_find_transcript' + (hasFathom ? ', then fathom_transcript to pull the raw recording straight from Fathom' : '') + '. If it answers "no lead" or "no meetings" but adds a BUT line about a PARKED meeting, relay that to the human and offer the door it names (wingguy_create_lead or wingguy_update_lead with that email) - the meeting exists; only the address is missing. Never conclude the call was not recorded.',
      inputSchema: {
        email: z.string().describe('The lead\'s email address (must match their Airtable record)'),
        after: z.string().optional().describe('Optional ISO 8601 date — only return meetings on or after this date/time'),
      },
    },
    async (args) => {
      try { return asMcpResult(await runRecallLatestTranscript(args, coachClientId)); }
      catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }; }
    },
  );

  server.registerTool(
    'recall_find_transcript',
    {
      title: 'Find a stored call transcript (by name, title or date)',
      description:
        'Finds a call in this client\'s transcript STORE - every recorded call, whichever recorder captured it (Fathom, Fireflies, Wispr, imports), including calls with people who are not leads. Use for "the transcript of my last call", "my call with Guy on Friday", "what did we discuss yesterday". Returns the newest matching call in full, plus a list of other matches (ask again with meeting_id for one of those). query = a name or a word from the title (every word must match); leave it out to get the most recent call. Convert relative dates ("last Friday") to ISO dates for after/before.',
      inputSchema: {
        query: z.string().optional().describe('A person\'s name or a word from the call title, e.g. "Guy" or "Andrew McCallum". Omit for the most recent call.'),
        after: z.string().optional().describe('Optional ISO 8601 date - only calls on or after this'),
        before: z.string().optional().describe('Optional ISO 8601 date - only calls before this'),
        meeting_id: z.union([z.number(), z.string()]).optional().describe('A meeting number (#1234) from an earlier result, to fetch that exact call'),
      },
    },
    async (args) => {
      try { return asMcpResult(await runRecallFindTranscript(args, coachClientId)); }
      catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }; }
    },
  );

  if (hasFathom) {
  server.registerTool(
    'fathom_list_meetings',
    {
      title: 'List recent Fathom recordings',
      description:
        'Lists the most recent Fathom recordings (title, start time, duration, external invitees, recording_id) straight from the Fathom API — this is the RAW feed, NOT the filing truth. A back-to-back session appears as ONE recording under one title here even when the store has already split it into separate per-person meetings (each line carries a "store:" field with the actual filing state — trust that field). NEVER conclude a meeting is missing or mis-filed because its person does not appear in this list; check recall_latest_transcript first.',
      inputSchema: {
        query: z.string().optional().describe('Optional filter — matches meeting title or invitee name/email (case-insensitive)'),
        after: z.string().optional().describe('Optional ISO 8601 date — only recordings created on or after this date/time'),
      },
    },
    async (args) => {
      try { return asMcpResult(await runFathomListMeetings(args, coachClientId)); }
      catch (e) { return { content: [{ type: 'text', text: `Fathom API error: ${e.message}` }], isError: true }; }
    },
  );

  server.registerTool(
    'fathom_transcript',
    {
      title: 'Verbatim transcript direct from Fathom',
      description:
        'Fetches a verbatim meeting transcript DIRECTLY from Fathom — the RAW recording, NOT the filing truth. A back-to-back session comes back as ONE lump covering all its calls even when the store has already split it correctly (the header\'s "Store status" line reports what the splitter actually filed — trust that line). NEVER diagnose a filing/attribution problem from this output, and never propose repairing data based on it. Use when the user says to get it "from Fathom", or when recall_latest_transcript returns nothing/wrong content; use timestamps + speaker names to find the right portion.',
      inputSchema: {
        recording_id: z.string().optional().describe('Fathom recording_id (from fathom_list_meetings) — most precise'),
        query: z.string().optional().describe('Title or invitee name/email to match (most recent matching recording is returned)'),
        after: z.string().optional().describe('Optional ISO 8601 date — only consider recordings created on or after this date/time'),
      },
    },
    async (args) => {
      try { return asMcpResult(await runFathomTranscript(args, coachClientId)); }
      catch (e) { return { content: [{ type: 'text', text: `Fathom API error: ${e.message}` }], isError: true }; }
    },
  );
  }

  // Wingguy rules-store tools (the write-door from chat — "update my rules").
  // ⚠ First NON-transcript tools on this connector → the roadmap's rename-to-"Wingguy" trigger.
  registerWingguyGetStartedTools(server, coachClientId);
  registerWingguyRulesTools(server, coachClientId);
  registerWingguyBookingTools(server, coachClientId);
  registerWingguyMailTools(server, coachClientId);
  registerWingguyLeadsTools(server, coachClientId);
  // Scoring attributes ("rebuild my scoring" - read, propose, commit with backup, revert, test).
  registerWingguyScoringTools(server, coachClientId);
  // Reconnect setup ("set up my reconnect list" - description, sample, the two yeses).
  registerWingguyReconnectTools(server, coachClientId);
  // Contacts warehouse ("who is Bob, what's their email?" - one lookup across every feed).
  registerWingguyContactsTools(server, coachClientId);
  // Introductions (who I introduced to whom, who should I introduce, who do I know in X).
  registerWingguyIntroductionsTools(server, coachClientId);
  // Transcript-store import (the write-door for missed captures — Zoom AI Companion etc.).
  registerRecallImportTools(server, coachClientId);
  // Capture control (the client's hands on their own store — held queue, veto, real delete).
  registerCaptureControlTools(server, coachClientId);
  // Machine clipboard (paste into the Linked Helper machine - the connection cannot carry it).
  registerMachineClipboardTools(server, coachClientId);
  // Guy's own inbox ("go through my inbox" - sort, check live, archive on his yes). Coach only.
  registerWingguyInboxTools(server, coachClientId);
  // Campaign top-ups ("top up my campaign with this search" - the search goes to their machine).
  registerWingguyTopUpTools(server, coachClientId);
  // Campaign message + working hours ("change my campaign message" - preview, then the machine does it).
  registerWingguyCampaignSettingsTools(server, coachClientId);
  // Wispr feed: "who was this call with?" - only for tenants the feed is switched on for.
  registerWisprTools(server, coachClientId);
  // Claude Code jobs ("send that to Claude Code" - Chat's hand-off list for repo work). Guy only.
  registerWingguyCodeJobsTools(server, coachClientId);
  // The queue of emails to all clients ("where's my queue", "send that one next"). Guy only.
  registerWingguyEmailQueueTools(server, coachClientId);

  return server;
}

function mountRecallMcp(app, log = console) {
  const tokens = validTokens();
  if (!tokens.length) {
    log.info && log.info('mcpRecallServer: skipping mount (no PB_WEBHOOK_SECRET / MCP_CONNECTOR_TOKEN)');
    return;
  }

  const hit = (req, note) => {
    const ua = String(req.headers['user-agent'] || '').slice(0, 60);
    console.log(`MCP2-CONNECTOR ${req.method} rpc=${req.body?.method || 'n/a'} ${note || ''} ua="${ua}"`);
  };

  app.post(`${BASE}/:token`, express.json({ limit: '2mb' }), async (req, res) => {
    const coachClientId = await resolveCoachClientId(req.params.token);
    // "via" says which kind of link the call came in on: a shared secret cannot say who is
    // calling (Ashley Knowles' Claude ran as Guy on one, 14 Oct 2026), a personal link can.
    const via = isSharedSecret(req.params.token) ? 'shared' : 'personal';
    // Which tool, and how long it took (Guy, 10 Dec 2026: an inbox run made ~50 calls back to back
    // and the log could not say which tools they were). Name and action only - never the arguments.
    const call = req.body && req.body.method === 'tools/call' ? (req.body.params || {}) : null;
    const action = call && call.arguments && typeof call.arguments.action === 'string' ? `:${call.arguments.action.slice(0, 20)}` : '';
    const toolNote = call ? ` tool=${String(call.name || '?').replace(/[^\w-]/g, '').slice(0, 60)}${action.replace(/[^\w:-]/g, '')}` : '';
    hit(req, coachClientId ? `auth=ok tenant=${coachClientId} via=${via}${toolNote}` : 'auth=BAD');
    if (!coachClientId) {
      return res.status(401).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32001, message: 'unauthorized' } });
    }
    if (call) {
      const t0 = Date.now();
      res.on('finish', () => console.log(`MCP2-TOOL-DONE${toolNote} tenant=${coachClientId} ms=${Date.now() - t0}`));
    }
    if (via === 'personal') connectorSeen.markSeen(coachClientId);
    const server = createRecallMcpServer(coachClientId, { hasFathom: await tenantHasFathom(coachClientId) });
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => { transport.close(); server.close(); });
    } catch (err) {
      log.error && log.error('mcpRecallServer streamable error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });

  // Legacy HTTP+SSE transport: some client surfaces open a GET stream on the endpoint URL
  // rather than POSTing streamable HTTP. Serve both (same dual-transport pattern as
  // mcpPersonalServer): GET opens the SSE stream, POST :token/messages carries the session.
  const sseTransports = {};
  app.get(`${BASE}/:token`, async (req, res) => {
    const coachClientId = await resolveCoachClientId(req.params.token);
    hit(req, coachClientId ? `GET-sse auth=ok tenant=${coachClientId}` : 'GET auth=BAD');
    if (!coachClientId) {
      return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } });
    }
    try {
      const transport = new SSEServerTransport(`${BASE}/${encodeURIComponent(req.params.token)}/messages`, res);
      sseTransports[transport.sessionId] = transport;
      res.on('close', () => { delete sseTransports[transport.sessionId]; });
      const server = createRecallMcpServer(coachClientId, { hasFathom: await tenantHasFathom(coachClientId) });
      await server.connect(transport);
    } catch (err) {
      log.error && log.error('mcpRecallServer SSE error:', err.message);
      if (!res.headersSent) res.status(500).end('MCP SSE error');
    }
  });
  app.post(`${BASE}/:token/messages`, express.json({ limit: '2mb' }), async (req, res) => {
    const coachClientId = await resolveCoachClientId(req.params.token);
    hit(req, coachClientId ? 'sse-message' : 'sse-message auth=BAD');
    if (!coachClientId) {
      return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } });
    }
    try {
      const transport = sseTransports[req.query.sessionId];
      if (!transport) {
        return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'No valid SSE session' } });
      }
      await transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      log.error && log.error('mcpRecallServer sse-message error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message } });
      }
    }
  });
  app.delete(`${BASE}/:token`, (req, res) => {
    hit(req, 'DELETE');
    res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed.' } });
  });

  log.info && log.info(`mcpRecallServer: mounted ${BASE}/:token (streamable POST, SDK) — recall_latest_transcript + recall_find_transcript + fathom tools (Fathom tenants only)`);
}

module.exports = {
  sharedSecretAllowed, isSharedSecret, mountRecallMcp, BASE,
  // The two transcript executors, for tests/wispr-transcript-tools.test.js.
  _runRecallLatestTranscript: runRecallLatestTranscript,
  _runRecallFindTranscript: runRecallFindTranscript,
};
