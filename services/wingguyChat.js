// services/wingguyChat.js
// Wingguy Slice 2 BIG half — the tool-using CHAT agent (2026-06-27). ONE place owns the agent loop
// so the route and the cloud test exercise the SAME code path. Guy chats with it in the LinkedIn
// panel; it checks his real calendar (check_availability), books (book_meeting → proven Nylas write),
// and keeps a LinkedIn message draft ready to send (propose_message). Stateless: the caller passes
// the running `messages` array each turn (including prior tool blocks).
//
// Model = Sonnet 5.5 by default (WINGGUY_DRAFT_MODEL_ID), with NO upfront thinking (CHAT_THINKING below,
// picked per model by config/wingguyThinking.js: `between_tools` on Sonnet 5.5, `disabled` on anything older).
// History (2026-07-01): the first 2026-06-30 swap to `claude-sonnet-5` broke the panel — Sonnet 5 thinks by
// default, and with tools + the small CHAT_MAX_TOKENS the turn returned no reply/no draft ("(No response —
// try rephrasing)"). Fix = disable thinking (this agentic booking chat is latency-sensitive and drafts/books
// rather than deep-reasons) + a firmer two-step confirm-before-booking instruction (Sonnet 5 is more eager).
// Verified on Sonnet 5 via the cloud test (scripts/wingguy-chat-test.js): full drafts, correct tool use, and
// the confirm-first flow holds. 2026-10-10: moved to Sonnet 5.5 (same price, faster output); it rejects
// `disabled`, hence the per-model seam. Roll back with WINGGUY_DRAFT_MODEL_ID=claude-sonnet-5 if ever needed.
// `deps` lets the test inject stubs (e.g. a no-op book) so it can prove the brain without creating
// real events.

const { getAnthropicClient } = require('../config/anthropicClient');
const { WINGGUY_VOICE, WINGGUY_AGENT_INSTRUCTIONS } = require('./../config/wingguyTemplates');
const { getBookingPrefsFor, describeBookingHours } = require('../config/wingguyBookingPrefs');
const { getVoicePrefs } = require('../config/wingguyVoicePrefs');
const wingguyCalendar = require('./wingguyCalendar');
const leadBookingLink = require('./wingguyLeadBookingLink');
const { resolveLeadTimezone } = require('./leadLocationResolver');
const { currentRoleLocation } = require('./leadJobLocation');
const { recordRoleLocation } = require('./leadRecordLocation');
const wingguyLeads = require('./wingguyLeads');
const { coachOwnEmails } = require('../utils/coachOwnEmails');
const wingguyRules = require('./wingguyRulesMcp');
const { noUpfrontThinking, stripThinkingBlocks } = require('../config/wingguyThinking');
const bannedWords = require('../utils/bannedWords');

// BANNED WORDS, ENFORCED (6 Nov 2026, David Gould's "folks"). The client's never_say_words list was
// only ever text in the rulebook; nothing checked the draft. Both draft doors now refuse a draft
// that uses a listed word and the model writes it again. At most MAX_BANNED_REFUSALS per turn, so
// a list that fights the client's own campaign wording costs two extra rounds, never a loop.
const MAX_BANNED_REFUSALS = 2;
/** The wording in force for the lines code writes (services/wingguyFixedLines.js). Never throws -
 * an unreachable store means the standard wording, never a broken draft. */
async function loadFixedLines(clientId, getVariablesFn) {
  try {
    const getVars = getVariablesFn || require('./wingguyRulesStore').getVariables;
    return fixedLines.resolveFixedLines(await getVars({ tenantId: clientId }));
  } catch (e) {
    console.warn(`WINGGUY-FIXED-LINES could not read the wording for ${clientId}: ${e.message}`);
    return fixedLines.STANDARD_LINES;
  }
}
/** The client's enforceable banned words. Never throws - no list is an empty list. */
async function loadBannedTerms(clientId, getVariablesFn) {
  try {
    const getVars = getVariablesFn || require('./wingguyRulesStore').getVariables;
    const rows = await getVars({ tenantId: clientId });
    const row = (rows || []).find((r) => r && r.var_key === 'never_say_words');
    return bannedWords.parseBannedList(row ? row.value : '');
  } catch (e) {
    console.warn(`WINGGUY-BANNED-WORD-GUARD could not read the list for ${clientId}: ${e.message}`);
    return [];
  }
}

const MODEL_ID = process.env.WINGGUY_DRAFT_MODEL_ID || 'claude-sonnet-5-5';
// No upfront thinking for this agentic booking chat: it's latency-sensitive (interactive panel) and the tool
// loop drafts/books rather than deep-reasons. Also the seam that makes thinking-by-default models usable
// here without the empty-turn failure. Sonnet 5.5 gets `between_tools` (its progress notes between tool
// calls come back as thinking blocks - the loop replays response.content whole, so they go back untouched).
const CHAT_THINKING = noUpfrontThinking(MODEL_ID);
// 3000 (was 1500, 2026-07-06): a rule_propose call has to carry a full edited rule BODY in its
// tool input — the old cap could truncate mid-proposal on the longer rules. A cap, not a target:
// ordinary draft/book turns are unaffected.
const CHAT_MAX_TOKENS = 3000;
const MAX_TOOL_ITERATIONS = 8;     // safety cap on the agent loop

// The rules-store tools the panel carries ("update my rules" from the drafting window).
const PANEL_RULE_TOOLS = new Set(['wingguy_rules_list', 'wingguy_rule_get', 'wingguy_rule_propose', 'wingguy_rule_commit', 'wingguy_rule_revert', 'wingguy_rule_reset_to_standard', 'wingguy_banned_words']);

const AGENT_TOOLS = [
  {
    name: 'check_availability',
    description: 'Look at Guy\'s real calendar and return open meeting slots (timezone-correct for both Guy and the lead). Call this before suggesting or booking times. Returns "window" (today\'s date + this-week/next-week boundaries in Guy\'s timezone — resolve "next week" and every relative date phrase against it, never a guess) and days, each with "meetingCount" (how many meetings Guy already has that day — prefer the lowest), possibly "busyDay": true (at/over Guy\'s preferred daily load — still offerable, but prefer lighter days, use these to keep options in this week/next before any fallbackWeek day, and tell Guy how loaded the day is), and "freeSlots"; each slot has "time" (ISO start — pass to book_meeting/propose_times), "display" (Guy\'s time), "leadDisplay" (the lead\'s time), and "label" (EXACTLY how that slot will read in the message, e.g. "Wed 8 July, 9:30 am"). The "time" ISO is opaque and every day has a look-alike slot, so ALWAYS pick a slot by matching its "label" to the day+time you intend, then pass THAT slot\'s "time" — this stops you grabbing the right time on the wrong day. Guy\'s lunch (12:00–12:45) is held back by default and won\'t appear.',
    input_schema: {
      type: 'object',
      properties: {
        rangeHint: { type: 'string', description: 'Optional note about what Guy asked for, e.g. "next week" or "mornings only". Informational; you still filter the returned days yourself.' },
        includeLunch: { type: 'boolean', description: 'Set true ONLY when Guy explicitly wants a lunch-time meeting — then the held-back 12:00–12:45 slots are included. Leave unset/false otherwise.' },
        includeSoon: { type: 'boolean', description: 'Set true ONLY when Guy explicitly asks for today or tomorrow (e.g. "tomorrow\'s fine") — then those days are included. Normally the system holds back everything before the day after tomorrow (his one-clear-day rule). Times already in the past never appear regardless.' },
        includeWeekends: { type: 'boolean', description: 'Set true ONLY when Guy explicitly wants a weekend meeting — weekdays-only is enforced otherwise.' },
        weekdays: { type: 'array', items: { type: 'string' }, description: 'Set when Guy names particular weekdays ("next Tuesday or Wednesday", "a Friday") - e.g. ["Tue","Wed"]. Only those weekdays come back, looking ahead about three weeks, so when next week\'s are full the following weeks\' are already there. Offer the FIRST clear one with a one-line reason (the result\'s "lookAhead" says which nearer days were full) - never stop to ask Guy whether to look further.' },
        includeFarWeeks: { type: 'boolean', description: 'Set true ONLY when Guy explicitly wants times beyond next week (e.g. "book her for when I\'m back from holidays") — normally the offer window is THIS week + NEXT week, with later days appearing only as flagged fallbacks when the near window can\'t fill the options.' },
      },
    },
  },
  {
    name: 'book_meeting',
    description: 'Create the real calendar invite and email the lead the standard invite (Guy\'s Zoom + reminders are added automatically). ONLY call this after Guy has explicitly confirmed the specific date and time in chat. Use an ISO start that came from check_availability (a slot\'s "time") OR from check_time (its "startISO") — never build the ISO yourself. If the time CLASHES with an existing meeting, this tool refuses unless you pass confirmDoubleBook:true — so first tell Guy about the clash, get his explicit yes, then re-call with confirmDoubleBook:true.',
    input_schema: {
      type: 'object',
      properties: {
        startISO: { type: 'string', description: 'The meeting start as an ISO timestamp — a slot\'s "time" from check_availability or "startISO" from check_time.' },
        durationMins: { type: 'number', description: 'Optional meeting length in minutes; omit to use Guy\'s default.' },
        confirmDoubleBook: { type: 'boolean', description: 'Set true ONLY after Guy has explicitly OK\'d booking over an existing meeting. Leave false/omitted normally — the tool will refuse a clashing time and tell you what it clashes with so you can ask Guy first.' },
        confirmEmail: { type: 'boolean', description: 'Set true ONLY after the tool refused the lead\'s email address (text glued to its front, or a mailbox the mail server says does not exist) AND Guy has explicitly confirmed that exact address. Normally omit.' },
        meetingLink: { type: 'string', description: 'ONE-OFF meeting link for THIS invite only ("book it on this link" / the lead asked for Teams instead of Zoom). Must be a full http(s) link GUY pasted in this conversation OR one of Guy\'s own standing links from his asset library (e.g. teams_room) that he has said yes to using — NEVER invent one, never use another lead\'s link. If Guy names a platform and no stored link for it exists, ask him for the link. Omit for Guy\'s standing meeting room (the normal case).' },
      },
      required: ['startISO'],
    },
  },
  {
    name: 'hold_time',
    description: 'HOLD one time in Guy\'s diary for THIS lead, without sending anyone an invite ("hold that time", "reserve it", "pencil him in", "block it out until he sends his email"). Use it when a time is agreed but the real invite cannot go yet - most often because there is no email for the lead. It puts a "HOLD: <lead name>" block in the diary: no guest, nobody emailed, and nothing else can be booked over it. book_meeting later treats it as this lead\'s reservation and clears it. Two cases only: Guy ASKS for a hold, or the lead has agreed a time that Guy is free for and there is no email for the invite anywhere - then hold it without being asked and draft the reply asking for their email. Never as part of offering times (a hold on every offered slot cluttered his diary and was switched off for that reason). One hold per lead: a new one replaces their earlier one. Use an ISO start from check_availability (a slot\'s "time") or check_time (its "startISO") - never build it. A clashing time is refused unless confirmDoubleBook:true after Guy\'s explicit yes. action:"release" removes this lead\'s holds. A hold is NOT an invite: tell Guy plainly nothing was sent to the lead, and never tell the lead an invite is on its way.',
    input_schema: {
      type: 'object',
      properties: {
        startISO: { type: 'string', description: 'The time to hold - a slot\'s "time" from check_availability or "startISO" from check_time. Not needed for action:"release".' },
        durationMins: { type: 'number', description: 'Optional length in minutes; omit to use Guy\'s default.' },
        action: { type: 'string', enum: ['hold', 'release'], description: '"hold" (default) puts the block in the diary; "release" removes this lead\'s holds.' },
        confirmDoubleBook: { type: 'boolean', description: 'Set true ONLY after Guy has explicitly OK\'d holding over a reported clash. Normally omit.' },
      },
    },
  },
  {
    name: 'check_time',
    description: 'Verify a SPECIFIC time Guy (or the lead) proposed — including off-grid times (e.g. 2:15) or times you didn\'t offer. Pass the calendar date + a clock time + whose timezone it\'s in; the system converts it correctly (never do timezone math yourself), then reports both-side display strings and any CLASH with an existing meeting. Use this whenever Guy names a particular time rather than picking one of your offered slots, THEN confirm with him before book_meeting. A clash does NOT block booking (Guy can choose to double-book) — it just must be surfaced.',
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'The calendar date in YYYY-MM-DD (work it out from the conversation / check_availability days).' },
        time: { type: 'string', description: 'The clock time, e.g. "14:00" or "2:15pm".' },
        side: { type: 'string', enum: ['coach', 'lead'], description: '"coach" if the time is in Guy\'s timezone (default), "lead" if Guy gave it in the lead\'s timezone.' },
        durationMins: { type: 'number', description: 'Optional meeting length in minutes; omit to use Guy\'s default.' },
      },
      required: ['date', 'time'],
    },
  },
  {
    name: 'list_events',
    description: 'Read what is actually ON Guy\'s calendar in a window - PAST or future - read-only. Use it for "have I already met X?", "did we have a call?", "is anything booked with X?", "when did I last see her?", "what\'s on Thursday?". Pass a range ("today", "tomorrow", "this_week", "next_week") or explicit dates (date = start YYYY-MM-DD, end_date = last day, inclusive; past dates are fine - work them out from TODAY IS in the context, e.g. the last 60 days for "have I met her"). Every event in the window is matched against THIS lead (their name and the invite email on file) and against "person" when you pass one; the result\'s "matches" lists the events with that person as an attendee or in the title. No matches means nothing in that window - say which window you looked at, and widen it if Guy\'s question needs more. Never tell Guy you cannot see past diary entries: this tool reads them.',
    input_schema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'this_week', 'next_week'], description: 'A named window in Guy\'s timezone. Ignored when date is set.' },
        date: { type: 'string', description: 'Start date YYYY-MM-DD (past or future).' },
        end_date: { type: 'string', description: 'Last date YYYY-MM-DD, inclusive. Defaults to date.' },
        person: { type: 'string', description: 'Optional name or email to look for besides this lead (e.g. someone else Guy names).' },
      },
    },
  },
  {
    name: 'propose_times',
    description: 'Use THIS (not propose_message) whenever you are offering the lead one or more meeting times. Pass intro + outro text in Guy\'s voice, plus slotTimes = the chosen slots\' "time" ISO values from check_availability (choose each slot by its "label", then pass that slot\'s "time"). The system SORTS them earliest-first, DROPS any outside Guy\'s booking hours or in his lunch hold, formats them in the lead\'s timezone, and assembles the final message — so you don\'t format or order the list yourself. It returns "offeredTimes": the exact date+time lines it wrote into the draft — when you tell Guy what you offered, QUOTE those, never restate the dates from memory (that is how the summary and the real draft drift apart). If it reports it dropped slots and too few remain, pick replacement slots and call again. It writes the "(all times are … time)" line and the closing invite line itself - add neither. It refuses when nobody in the thread has raised a call yet (a warm reply to a network note is a yes to the network, not a meeting - ask first with propose_message), unless Guy asks you for times. It also RE-READS GUY\'S CALENDAR and refuses the WHOLE list if he is not actually free at any of those times — so every slotTime must come from a check_availability result you can see, never a time you worked out yourself and never one just because the lead asked for that day. If it refuses, do NOT retry the same times or hand-pick around them: call check_availability again and offer what it actually returns, and if the lead\'s preferred day has nothing on it, say so plainly in your intro and offer the days Guy does have.',
    input_schema: {
      type: 'object',
      properties: {
        intro: { type: 'string', description: 'Opening line(s) before the times, in Guy\'s voice.' },
        slotTimes: { type: 'array', items: { type: 'string' }, description: 'ISO start times chosen from check_availability (the slot "time" field).' },
        laterSlotTimes: { type: 'array', items: { type: 'string' }, description: 'OPTIONAL second list, printed under the first with its own lead-in line (laterLine) - use it ONLY when the coach\'s instructions or words ask for a separate later group (e.g. near times before a break, then a few for after it). Same rules as slotTimes: ISO "time" values from check_availability, checked against his calendar, sorted. Leave empty for a normal single list - never split one ordinary offer into two.' },
        laterLine: { type: 'string', description: 'The lead-in line written on its own above the second list, in the coach\'s words, e.g. "Or if early in the new year suits better:". Only with laterSlotTimes. Default "Or if later suits better:".' },
        outro: { type: 'string', description: 'Optional extra closing words after the times - usually leave it empty. The system appends the invite line itself, in the client\'s own saved wording ("Let me know which suits, and I\'ll send a calendar invite with the Zoom link..." naming the on-file email, or asking for one) and drops any invite/which-suits line you write.' },
        includeLunch: { type: 'boolean', description: 'Set true ONLY when Guy explicitly wants to offer a lunch-time slot — otherwise lunch (12:00–12:45) is dropped from the list.' },
        includeSoon: { type: 'boolean', description: 'Set true ONLY when Guy explicitly asked for today/tomorrow — otherwise slots before the day after tomorrow are dropped (his one-clear-day rule). Past times are always dropped.' },
        includeWeekends: { type: 'boolean', description: 'Set true ONLY when Guy explicitly wants a weekend slot — otherwise weekend slots are dropped.' },
        leadTimezoneOverride: { type: 'string', description: 'IANA timezone (e.g. "Pacific/Auckland") — set it when the THREAD tells you where the lead is and the record does not, or is vaguer. TWO cases. (1) TRAVEL: they will be somewhere else at the meeting time ("I\'m in NZ from Tuesday for a week" and the offered days fall in that window) — where the lead will BE beats where they live. (2) VAGUE RECORD: the record holds only a country or something unmappable ("Australia") and the thread names an actual place ("happy to grab a coffee when you\'re in Melbourne") — the conversation beats a vague record, and this is the common one. The time list and its "(all times are … time)" line then render in THAT zone. ALWAYS tell Guy you took it from the thread, quote the line you took it from, and offer to save it to their record — never save it yourself off an inference. Leave unset when the record already pins them down.' },
      },
      required: ['slotTimes'],
    },
  },
  {
    name: 'propose_message',
    description: 'Set the LinkedIn message draft Guy will edit/accept and send — for any SINGLE message (thanks opener, warm-reply follow-up, a reply, the post-booking "invite\'s on its way" confirmation). For OFFERING TIMES use propose_times instead. Plain text only — no markdown.',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The LinkedIn message text, in Guy\'s voice, ready to send.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'create_lead',
    description: 'Create a NEW lead record in Guy\'s CRM (Airtable) for someone who ISN\'T there yet — use it when the context says this lead is NOT in the CRM (e.g. Guy just accepted a connection request from someone new) and Guy wants them saved. It files them the way inbound leads normally land: Connected, dated today, so they slot into Guy\'s pipeline. Pass whatever you know — at minimum a name or the LinkedIn URL. If their LinkedIn profile is NOT in view and you don\'t have their URL, ask Guy to paste it BEFORE creating — it\'s the dedup key and it lets Wingguy enrich and score the new record from their profile; only create on a bare name if Guy says he doesn\'t have the URL. Don\'t block on email: LinkedIn rarely shows one, so create the record now and file the email later with update_lead_email once it surfaces. Safe to call even if you\'re unsure they\'re new — it dedupes on the LinkedIn profile first, so it won\'t make a duplicate (it\'ll just point at the existing record). After a successful create you can update_lead_email / book_meeting for them in the same conversation. On a fresh create, Wingguy automatically starts reading the lead\'s LinkedIn Contact Info in Guy\'s browser to fill in their phone (and email, if you didn\'t already have one from the thread). That read finishes AFTER your reply and the panel posts the real result, so tell Guy their contact details are being pulled from LinkedIn now — do NOT claim a phone/email has already been filed, and do NOT ask him for the phone.',
    input_schema: {
      type: 'object',
      properties: {
        firstName: { type: 'string', description: 'The lead\'s first name.' },
        lastName: { type: 'string', description: 'The lead\'s last name.' },
        linkedinUrl: { type: 'string', description: 'The lead\'s LinkedIn profile URL (linkedin.com/in/...) — the strongest dedup key; include it whenever the profile is in view.' },
        email: { type: 'string', description: 'The lead\'s email, ONLY if they\'ve given one (e.g. in the thread). Omit if you don\'t have one — don\'t guess.' },
        location: { type: 'string', description: 'Where they\'re based (e.g. "Sydney, New South Wales") — only if the profile in view, the thread, or Guy stated it; never a guess. Drives the lead-timezone maths for meeting times.' },
        introducedBy: { type: 'string', description: 'When this person was INTRODUCED to Guy by someone else (a third name pulled into a thread): the introducer\'s name. Filed as the first line of Notes.' },
        notes: { type: 'string', description: 'Optional short context for the record (e.g. how they came in).' },
        connected: { type: 'boolean', description: 'true ONLY when this person is already a 1st-degree LinkedIn connection - Guy says he accepted their request / they are connected, or the page in view is a normal LinkedIn message thread with them. Leave it out for someone introduced in a thread, met on a call or at an event: a person who is not connected must not be dated as one.' },
      },
    },
  },
  {
    name: 'refresh_contact_info',
    description: 'Read THIS lead\'s email + phone from their LinkedIn Contact Info and file any that are MISSING on their CRM record. Use it when Guy asks to grab / update / refresh / pull a lead\'s contact details from LinkedIn (e.g. an older lead with no phone on file). NON-DESTRUCTIVE: it only fills blanks — it never overwrites an email or phone already on the record, so an address the lead gave in the thread is always safe (to CHANGE an email the lead named, use update_lead_email instead). Works on a lead already in the CRM; if they\'re not on file yet, use create_lead instead (a fresh create pulls their contact info automatically). Takes no input — it acts on the lead currently in context.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'update_lead_email',
    description: 'Update THIS lead\'s email in Guy\'s CRM (Airtable). Use it when the lead gives a better email in the thread — e.g. a work address the invite should go to. Set "primaryEmail" to make it the lead\'s main address: the current primary is automatically kept as one of their other emails (never lost), and book_meeting will then send the invite to the new primary. Use "otherEmails" to file extra addresses without changing the primary. Only THIS lead is affected, and ONLY the email fields — you cannot change any other CRM field. If it reports it couldn\'t find the lead\'s record, tell Guy to make the change in the Portal.',
    input_schema: {
      type: 'object',
      properties: {
        primaryEmail: { type: 'string', description: 'The address to make this lead\'s PRIMARY email (the invite address). The current primary is moved into their other emails.' },
        otherEmails: { type: 'array', items: { type: 'string' }, description: 'Extra addresses to file under this lead\'s other/alternate emails (without changing the primary).' },
        confirmOddShape: { type: 'boolean', description: 'Set true ONLY after the tool refused primaryEmail because text looked glued to its front (e.g. "iscraig.carolan@") AND Guy has explicitly confirmed that exact address. Normally omit.' },
      },
    },
  },
  // Wingguy rules-store door (list/get/propose/commit/revert/reset) — the SAME shared
  // executors the /mcp and /mcp2 connectors use (services/wingguyRulesMcp.js TOOL_DEFS), so the
  // panel can change its own rulebook instead of telling Guy "I can't" (his ask, 2026-07-06).
  // The propose→commit split keeps the human-confirm gate: commit needs a proposal's
  // expected_version, and the instructions require Guy's explicit yes in chat first.
  // ONLY the rule tools (2026-11-03): the rest of TOOL_DEFS (weekly emails, referrals, campaign
  // numbers, client settings, assets, edit review...) belongs to the claude.ai connector, never came
  // up in the drafting window, and rode along on every call - about 5.5k tokens each time.
  ...wingguyRules.TOOL_DEFS.filter((d) => PANEL_RULE_TOOLS.has(d.name)).map((d) => ({ name: d.name, description: d.description, input_schema: d.jsonSchema })),
];

// Pick the exact sign-off line for THIS draft (CODE — deterministic; the model just uses it verbatim).
// Default to the FULL tagline ("(I know a) Guy"); drop to the plain name ("Guy") only when the coach's
// PREVIOUS message in this thread was itself signed off plain (they'd already trimmed the tagline). This
// matches Guy's "trimming is easy, re-adding is laborious → err fuller" rule. Tenant-agnostic: the names
// and tagline all come from the per-tenant voice prefs — nothing hardcoded here.
function chooseSignoff(conversation, coachName, vp, campaignSignoff) {
  // The "full" sign-off: a campaign's OWN sign-off wins (e.g. `\tks` = "Talk soon / I know a (Guy)"),
  // else the tenant's STORE sign-off (vp.signoffFull — letter-for-letter from their setup page),
  // else the config voice-prefs tagline+name form. The trim-to-plain logic below still applies on
  // top of whichever "full" it is, so a thread where the coach already went plain stays plain.
  const full = campaignSignoff || vp.signoffFull || (vp.signoffTagline ? `${vp.signoffTagline} ${vp.signoffName}` : vp.signoffName);
  const plain = String(vp.signoffName || '').trim();
  const first = String(coachName || vp.signoffName || '').trim().split(/\s+/)[0].toLowerCase();
  const coachMsgs = (Array.isArray(conversation) ? conversation : [])
    .filter((m) => m && m.text && String(m.sender || '').toLowerCase().includes(first));
  if (!coachMsgs.length || !plain) return full;           // opener (or no name) → full
  const tail = String(coachMsgs[coachMsgs.length - 1].text || '').toLowerCase().slice(-60);
  // Trim-don't-re-add: stay plain ONLY if the coach's previous message signed off with just the name —
  // no tagline, no "talk soon", no "i know a", and none of THEIR full sign-off's extra words (covers
  // any tenant style, e.g. "Best, Jane"). Otherwise keep the full form. (Trimming is easy; re-adding
  // is laborious.)
  const extraWords = String(full).toLowerCase().replace(plain.toLowerCase(), '').replace(/[^a-z]+/g, ' ').trim();
  const usedExtras = /i know a|talk soon/.test(tail)
    || (vp.signoffTagline && tail.includes(vp.signoffTagline.toLowerCase()))
    || (extraWords.length >= 3 && tail.includes(extraWords));
  if (!usedExtras && tail.includes(plain.toLowerCase())) return plain;     // prev signed plain → stay plain
  return full;
}

// A multi-line sign-off (David Gould, 15 Oct 2026: "Warm regards" / "David" / a saying) must reach the
// draft with its line breaks. The model sometimes flattens it onto one line; when the draft holds the
// sign-off's words in order but with the breaks gone, put the exact sign-off back. Single-line
// sign-offs and drafts that don't contain it are returned untouched.
function restoreSignoffLayout(draft, signoff) {
  const text = String(draft == null ? '' : draft);
  const exact = String(signoff || '').trim();
  if (!text || !exact.includes('\n') || text.includes(exact)) return draft;
  const words = exact.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return draft;
  const flattened = new RegExp(words.join('\\s+'));
  return flattened.test(text) ? text.replace(flattened, () => exact) : draft;
}

// STORE-FIRST voice identity (2026-08-12 — the Julian "(I know a) Guy" leak): the /my-wingguy setup
// page saves each tenant's sign-off LETTER-FOR-LETTER as the store variable `signoff` (blank = "just
// use their first name"), plus `owner_first_name` — but this path only ever read
// config/wingguyVoicePrefs.js, a code-side file whose per-client map was never wired to the store,
// so every tenant's chat drafts signed off as Guy. The store now wins; the config file is the
// fallback when the store is unreachable or the tenant has no variables yet (mid-onboarding).
// Guy's own store values ("(I know a) Guy" / "Guy") render byte-identically to the old config path.
async function getVoiceIdentity(clientId, getVariablesFn) {
  const vp = { ...getVoicePrefs(clientId) };
  try {
    const getVars = getVariablesFn || require('./wingguyRulesStore').getVariables;
    const rows = await getVars({ tenantId: clientId });
    const val = (k) => {
      const row = (rows || []).find((r) => r && r.var_key === k);
      return row ? String(row.value || '').trim() : '';
    };
    const firstName = val('owner_first_name');
    const signoffFull = val('signoff') || firstName; // setup-page promise: blank sign-off -> just their first name
    if (signoffFull) {
      vp.signoffFull = signoffFull;
      if (firstName) vp.signoffName = firstName;
    }
  } catch (e) {
    // Store unreachable — never block a draft on voice lookup; config prefs carry the turn.
  }
  return vp;
}

// Compact, grounded context for the agent. `buildProfileBlock` / `buildConversationBlock` are passed
// in so the formatting stays identical to the rest of Wingguy (the route owns those helpers).
// WHO IS WHO (Matthew Bulat, 2026-09-28). The rulebook and the tool descriptions call the coach "Guy"
// throughout - written when Guy was the only coach. For any other client the model maps "Guy" onto the
// coach by itself, until the LEAD is called Guy: Matthew ran /wg on Guy Wilson's profile and got "Hi
// Matthew" in Guy's voice, twice, with every setting right. So the sender and the recipient are named
// first, from data, before anything else is read.
function whoIsWhoBlock(coachName, leadName) {
  const coach = String(coachName || 'Guy Wilson').trim();
  const coachFirst = coach.split(/\s+/)[0];
  const lead = String(leadName || '').trim();
  const leadFirst = lead.split(/\s+/)[0];
  let s = `WHO IS WHO: every draft is written AS ${coach} (the coach - the SENDER, who signs it). ` +
    `The RECIPIENT is ${lead ? `the lead, ${lead}` : 'the lead'}.`;
  if (coachFirst.toLowerCase() !== 'guy') {
    s += ` Wherever these instructions say "Guy", they mean the coach, ${coachFirst} - never the lead.`;
    if (leadFirst.toLowerCase() === 'guy') {
      s += ` ⚠ This lead happens to be called Guy as well. They are the RECIPIENT: greet them ("Hi ${leadFirst},"), and never open "Hi ${coachFirst}" - that is the sender's own name.`;
    }
  }
  return `${s}\n\n`;
}

function buildContext({ profileBlock, convoBlock, leadEmail, coachName, leadName = '', prefs, campaignTemplate, voice, onFile = true, window = null, profileThin = false, clockLine = '', stallLine = '' }) {
  const tplBlock = campaignTemplate && campaignTemplate.instructions
    ? `CAMPAIGN TEMPLATE — "${campaignTemplate.label || campaignTemplate.id}" (use this for the opener / warm-reply message; it's Guy's real structure & voice — match its beats and sign-off):\n${campaignTemplate.instructions}\n\n`
    : '';
  // Greeting + sign-off house style. Values come from the per-tenant voice prefs; the sign-off string is
  // already decided in code (chooseSignoff) so the model just uses it verbatim.
  const who = (coachName || 'Guy Wilson').split(/\s+/)[0];
  const voiceBlock = voice ? (
    `GREETING & SIGN-OFF — ${who}'s house style (keep it; the human trims it on a given message if they don't want it):\n` +
    (voice.greetWithFirstName
      ? `- OPEN every message with a warm greeting that uses the LEAD'S FIRST NAME, fitting the moment: "Hi <First>," on a first/cold touch; "Great, <First> —" / "Perfect, <First> —" / "Thanks, <First> —" when replying to something they said. Always work their first name in — people like seeing their name.\n`
      : '') +
    (String(voice.signoff).includes('\n')
      ? `- SIGN OFF with EXACTLY these closing lines, keeping every line break as shown (between the markers):\n<<<\n${voice.signoff}\n>>>\nUse them verbatim as the last lines; do not join them onto one line, and do not add or drop anything — that choice is already made for you.\n`
      : `- SIGN OFF with EXACTLY this closing line: "${voice.signoff}". Use it verbatim as the last line; do not add or drop the tagline yourself — that choice is already made for you.\n`) +
    `- When you OFFER TIMES (propose_times), put the greeting in the intro; the sign-off is appended automatically, so DON'T put a sign-off in the outro.\n\n`
  ) : '';
  // The model's DATE ANCHOR (2026-07-10, the Vikas mis-offer): without this the model has no idea
  // what today is and resolves "next week" by guessing — no rule text can fix that, only data.
  const dateBlock = window
    ? `TODAY IS ${window.today} (${window.timezone}). THIS week = ${window.thisWeek}; NEXT week = ${window.nextWeek}; anything later is a fallback week. Resolve EVERY relative date phrase — Guy's or the lead's ("next week", "Tuesday", "in a fortnight") — against this anchor; never guess today's date.\n\n`
    : '';
  // No-material guard (Julian/Vinit, 2026-08-12): with only a name + thread in view — no profile
  // page, no Portal match — the model tends to BLUFF a plausible industry onto the lead ("you're in
  // the RTO space") even though the rulebook forbids invention. Naming the gap loudly, right next to
  // the profile block, is what actually stops it; and telling the coach WHY the draft is generic
  // turns a silent quality drop into a two-second workaround (open their profile page, /wg there).
  const thinBlock = profileThin
    ? `⚠ NO PROFILE MATERIAL — the lines under LEAD PROFILE are ALL you know about this person. Their LinkedIn profile is not in view and no Portal record matched them.\n` +
      `- Do NOT attribute an industry, role, employer, specialty or situation to them — not even a likely-sounding one. If it isn't written above or said by THEM in the thread, it does not exist.\n` +
      `- Draft warm and generic instead; a short honest message beats a specific invented one.\n` +
      `- In your CHAT REPLY to ${(coachName || 'Guy').split(/\s+/)[0]} (never in the draft itself), say plainly: this person isn't in the Portal yet so the draft is generic — opening their LinkedIn profile page and typing /wg there gets a personalised one.\n\n`
    : '';
  return (
    `CONTEXT FOR THIS CHAT (you are helping ${who} with this lead):\n\n` +
    whoIsWhoBlock(coachName, leadName) +
    dateBlock +
    `${profileBlock ? `LEAD PROFILE:\n${profileBlock}\n\n` : ''}` +
    thinBlock +
    `${convoBlock ? `LINKEDIN CONVERSATION SO FAR (oldest first):\n${convoBlock}\n\n` : ''}` +
    `${stallLine ? `${stallLine}\n\n` : ''}` +
    `${tplBlock}` +
    `${voiceBlock}` +
    // The not-on-file wording used to send the model to Guy ("ask Guy to add it"), which is a dead end:
    // if the address were findable Guy would have it. The lead is the only one who has it, and the
    // message being drafted is already going to them - so the ask belongs IN that message, at the
    // offer-times turn (see THE INVITE ADDRESS IS PART OF THE OFFER in the agent instructions).
    `LEAD EMAIL FOR THE INVITE: ${leadEmail ? `${leadEmail}  [ON FILE - name this address in the message when you promise the invite, so the lead can correct it if it is wrong]` : '(NOT ON FILE - ask the LEAD for it in the message when you offer times; do NOT ask Guy, he almost never has it either. File what they give you with update_lead_email, then book.)'}\n` +
    `${clockLine ? `${clockLine}\n` : ''}` +
    `CRM RECORD: ${onFile ? 'this lead is already in Guy\'s CRM' : 'this lead is NOT in Guy\'s CRM yet — no record matched them (e.g. a new connection). If Guy wants them saved, use create_lead.'}\n` +
    `COACH NAME: ${coachName || 'Guy Wilson'}\n` +
    `GUY'S BOOKING PREFERENCES (JSON): ${JSON.stringify(prefs)}` +
    // A coach with their OWN hours (wingguy_booking_hours): the instructions' "10:00 start, 9:30 at a
    // pinch, weekdays only" is Guy's default and does not apply - check_availability already returns
    // only slots inside their hours (David Gould, 10 Nov 2026).
    (prefs && prefs.ownBookingHours ? `\nTHIS COACH'S OWN BOOKING HOURS (they replace any 10:00 / 9:30 / weekdays-only wording in your instructions; check_availability already applies them): ${describeBookingHours(prefs).replace(/\n/g, '; ')}` : '')
  );
}

// The offer-time helpers (bounds, lunch, past/too-soon, slot formatting) live in wingguyCalendar —
// ONE implementation shared with the claude.ai connector tools (the "one booking door", 2026-07-06).
const { inLunch, earliestOfferDate, dateStrInTz, fmtSlot, tzCity } = wingguyCalendar;
const fixedLines = require('./wingguyFixedLines');

// Message-level prompt caching (2026-07-15): each tool round-trip used to re-send the per-lead
// context block + the ENTIRE conversation at full input price — the dominant line on the API bill
// (Console showed ~2M uncached input/week, almost all from this loop). A moving cache_control
// marker on the last user message caches the whole request prefix (tools + system + convo so far),
// so the next round-trip re-reads it at 1/10 price and only the new tokens bill in full.
// Default 5m TTL is deliberate: re-reads land seconds later within the same turn (writes 1.25×
// vs 2× for 1h), and the stable rulebook prefix keeps its own 1h marker upstream — longer-TTL
// breakpoints must precede shorter ones, which this ordering satisfies. Only ever ONE marker in
// the messages (cleared then re-set each iteration), so we stay well under the 4-breakpoint cap.
// The marked message is always a USER message (initial turn or tool_results) — never an assistant
// message, whose thinking blocks can't carry cache_control.
function setConvoCacheMarker(convo) {
  for (const m of convo) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) { if (b && b.cache_control) delete b.cache_control; }
    }
  }
  const last = convo[convo.length - 1];
  if (!last || last.role !== 'user') return;
  if (typeof last.content === 'string') {
    if (!last.content.trim()) return;
    last.content = [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }];
    return;
  }
  if (Array.isArray(last.content) && last.content.length) {
    last.content[last.content.length - 1].cache_control = { type: 'ephemeral' };
  }
}

// HISTORY TRIM (Guy, 2026-11-03 - David Gould's bill, ~US$190/month on his own key). The panel resends
// the whole chat each turn, every earlier check_availability JSON included, and all of it went to
// Claude on every round-trip: a 44-message chat about one person billed its history again and again.
// What the MODEL sees of earlier turns is now trimmed; the full history still comes in, is still
// scanned by code (slotCandidates, priorLeadLinkRead, coachAskedForTimes) and still goes back to the
// panel untouched - only the copy sent to Claude is smaller.
// - Keeps the last MAX_HISTORY_TURNS exchanges (an exchange = one coach message and everything the
//   agent did answering it), same cap as the Follow-Ups Ask. Older ones drop as whole exchanges, so a
//   tool_use never loses its tool_result. The window moves in steps of HISTORY_DROP_STEP so the cached
//   prefix survives several turns instead of shifting (and re-billing) on every one.
// - Always keeps the exchange that set the current draft and the one that booked, however old -
//   "make it warmer" and "move the meeting" need them.
// - Earlier exchanges' big tool results are shrunk: check_availability keeps each slot's label and
//   ISO (enough to book "the Tuesday one"), anything else over the size limit keeps its short fields.
//   Rule-tool results stay whole (rare, and a commit needs the proposal's exact id and text).
// The current turn's own tool loop is never touched.
const MAX_HISTORY_TURNS = 12;
const HISTORY_DROP_STEP = 6;
const TOOL_RESULT_KEEP_CHARS = 1500;
const DRAFT_TOOLS = new Set(['propose_message', 'propose_times']);

function isCoachTextMessage(m) {
  if (!m || m.role !== 'user') return false;
  if (typeof m.content === 'string') return true;
  return Array.isArray(m.content) && !m.content.some((b) => b && b.type === 'tool_result');
}

function splitExchanges(history) {
  const out = [];
  for (const m of history) {
    if (isCoachTextMessage(m) || !out.length) out.push([]);
    out[out.length - 1].push(m);
  }
  return out;
}

function exchangeToolUses(ex) {
  const uses = [];
  for (const m of ex) {
    if (m && m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) if (b && b.type === 'tool_use') uses.push(b);
    }
  }
  return uses;
}

function exchangeToolResult(ex, id) {
  for (const m of ex) {
    if (m && m.role === 'user' && Array.isArray(m.content)) {
      for (const b of m.content) if (b && b.type === 'tool_result' && b.tool_use_id === id) return b;
    }
  }
  return null;
}

function resultOk(block) {
  try { return !!(block && JSON.parse(block.content).ok); } catch (_) { return false; }
}

function compactToolResult(toolName, content) {
  if (typeof content !== 'string' || /^wingguy_/.test(toolName || '')) return content;
  let r = null;
  try { r = JSON.parse(content); } catch (_) { /* plain text */ }
  if (toolName === 'check_availability' && r && Array.isArray(r.days)) {
    const out = {
      trimmed: 'Earlier calendar read, shortened to save cost: each slot as "label = time". Call check_availability again for fresh detail before offering new times.',
      window: r.window,
      days: r.days.map((d) => ({
        date: d && d.date,
        ...(d && d.meetingCount != null ? { meetingCount: d.meetingCount } : {}),
        ...(d && d.busyDay ? { busyDay: true } : {}),
        slots: ((d && d.freeSlots) || []).map((s) => `${s.label || s.display || ''} = ${s.time}`),
      })),
    };
    if (r.leadLink) out.leadLink = { read: r.leadLink.read, url: r.leadLink.url, provider: r.leadLink.provider };
    return JSON.stringify(out);
  }
  if (content.length <= TOOL_RESULT_KEEP_CHARS) return content;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const out = { trimmed: 'Earlier tool result, shortened to save cost - call the tool again if you need the detail.' };
    for (const [k, v] of Object.entries(r)) {
      const j = JSON.stringify(v);
      if (j && j.length <= 300) out[k] = v;
    }
    return JSON.stringify(out);
  }
  return `${content.slice(0, 600)} ... [rest of this earlier result left out to save cost]`;
}

function compactExchange(ex) {
  const names = new Map(exchangeToolUses(ex).map((tu) => [tu.id, tu.name]));
  return ex.map((m) => {
    if (!m || m.role !== 'user' || !Array.isArray(m.content) || !m.content.some((b) => b && b.type === 'tool_result')) return m;
    return {
      ...m,
      content: m.content.map((b) => {
        if (!b || b.type !== 'tool_result') return b;
        const c = compactToolResult(names.get(b.tool_use_id), b.content);
        return c === b.content ? b : { ...b, content: c };
      }),
    };
  });
}

/** The model's view of the history BEFORE this turn (see HISTORY TRIM above). Pure: same input,
 * same output, so the cached prefix holds across the turn's round-trips. */
function trimHistoryForModel(history = []) {
  const exchanges = splitExchanges(Array.isArray(history) ? history : []);
  const n = exchanges.length;
  const drop = n > MAX_HISTORY_TURNS ? Math.ceil((n - MAX_HISTORY_TURNS) / HISTORY_DROP_STEP) * HISTORY_DROP_STEP : 0;
  const keep = new Set();
  for (let i = drop; i < n; i++) keep.add(i);
  let lastDraft = -1;
  let lastBooking = -1;
  exchanges.forEach((ex, i) => {
    for (const tu of exchangeToolUses(ex)) {
      if (DRAFT_TOOLS.has(tu.name) && resultOk(exchangeToolResult(ex, tu.id))) lastDraft = i;
      if (tu.name === 'book_meeting' && resultOk(exchangeToolResult(ex, tu.id))) lastBooking = i;
    }
  });
  if (lastDraft >= 0) keep.add(lastDraft);
  if (lastBooking >= 0) keep.add(lastBooking);
  const kept = [...keep].sort((a, b) => a - b);
  const out = [];
  for (const i of kept) out.push(...compactExchange(exchanges[i]));
  const left = n - kept.length;
  if (left > 0 && out.length && isCoachTextMessage(out[0])) {
    const note = { type: 'text', text: `(${left} earlier exchange${left === 1 ? '' : 's'} in this chat left out to keep it short. The latest draft and any booking are still below.)` };
    const first = out[0];
    out[0] = { ...first, content: [note, ...(typeof first.content === 'string' ? [{ type: 'text', text: first.content }] : first.content)] };
  }
  return out;
}

// The model occasionally double-escapes newlines inside tool-call arguments, so the draft text
// arrives with literal backslash-n characters instead of line breaks (first seen live 2026-08-08,
// the Elmar times draft — it also defeated the split('\n') sign-off strip below, doubling the
// sign-off). Nobody ever wants a visible "\n" in a message, so normalise unconditionally at the
// seams where model-written draft text enters.
function unescapeModelNewlines(s) {
  return String(s || '').replace(/\\n/g, '\n');
}

// STAGE-1 OPENER GUARD (CODE, 2026-09-15 — Daniela Cavalletti, the THIRD time). A lead who accepted
// the connection request and said nothing owes the coach nothing, so the first real message must
// never open "following on from my note" / "in case it got buried". That ban is written three times
// in prose (the stage list below, the store's stage-reading rule, the frac post-connection rule) and
// the model still did it — Luke Watson 9 Aug, Alix Simpson 21 Aug, Daniela 15 Sep — and Dean sent
// one to a real lead on 9 Sep. Same lesson as sign-offs, dates and time lists: a must-never-happen
// is a code check, not a request. The guard reads the STAGE from data (no message from the lead,
// no meeting ask from the coach = handshake only) and refuses the draft with the reason, so the
// model redrafts. It fails OPEN: an unattributable sender, a group thread, or a coach message that
// already asked for a call (stage 2, where a light "got buried" nudge is legitimate) all skip it.
const STAGE1_BANNED_OPENER = /\b(following (up|on)( from| on)?|follow(ing)?[- ]up (properly|on|to)|my (earlier |previous |connection |last )?(note|message|request)|got buried|circling back|bumping this|floating this|in case (it|this) (got|slipped|was)|(i )?imagine you get a lot of these)\b/i;
// The coach's real opener always ends on a call ask; the handshake note never mentions one.
const MEETING_ASK = /\b(zoom|teams|google meet|meet\b|meeting|call|chat|catch[- ]?up|coffee)\b/i;

function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function senderIs(sender, name) {
  const s = normName(sender);
  const n = normName(name);
  if (!s || !n) return false;
  const first = n.split(' ')[0];
  return s === n || s === first || (first.length > 2 && s.startsWith(`${first} `));
}

/** Has the LEAD said anything? Unattributable senders count as "yes" so the guard fails open. */
function leadHasSpoken(conversation = [], coachName = '', leadName = '') {
  return (Array.isArray(conversation) ? conversation : []).some((m) => {
    if (!m || !String(m.text || '').trim()) return false;
    const s = normName(m.sender);
    if (!s || s === 'unknown') return true;
    if (senderIs(s, leadName)) return true;
    if (senderIs(s, coachName) || s === 'you' || s === 'me') return false;
    return true; // a named third party - not the handshake-only case
  });
}

/** Has the COACH already asked for a call in this thread? (= the real opener has gone out, stage 2.) */
function coachHasAskedToMeet(conversation = [], coachName = '') {
  return (Array.isArray(conversation) ? conversation : []).some((m) =>
    m && senderIs(m.sender, coachName) && MEETING_ASK.test(String(m.text || '')));
}

/** The banned phrase found in the draft's OPENING (greeting line + the next ~240 chars), else null. */
function bannedStage1Opener(draft) {
  const lines = String(draft || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const greeting = /^(hi|hey|hello|g'day|dear|morning|afternoon)\b/i.test(lines[0]) && lines[0].length < 40;
  const head = (greeting ? lines.slice(1) : lines).join(' ').slice(0, 240);
  const m = head.match(STAGE1_BANNED_OPENER);
  return m ? m[0] : null;
}

// WRONG-WAY GREETING GUARD (Matthew Bulat, 2026-09-28 - see whoIsWhoBlock). A draft that greets the
// COACH by name is written to the wrong person: the sender never opens a message with their own name.
// Prose (the WHO IS WHO line) asks for the right direction; this refuses the wrong one. Reads only the
// greeting - the first line's opening words - so the coach's name further down ("Matthew here") and a
// lead who shares the coach's first name both pass. Returns the offending line, or null.
function wrongWayGreeting(draft, coachName, leadName) {
  const coachFirst = normName(coachName).split(' ')[0];
  const leadFirst = normName(leadName).split(' ')[0];
  if (!coachFirst || coachFirst.length < 2 || coachFirst === leadFirst) return null;
  const firstLine = String(draft || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const opening = normName(firstLine).split(' ').slice(0, 4);
  if (!opening.includes(coachFirst)) return null;
  if (leadFirst && opening.includes(leadFirst)) return null;
  return firstLine;
}
function wrongWayRefusal(line, coachName, leadName) {
  const coachFirst = String(coachName || '').trim().split(/\s+/)[0];
  const lead = String(leadName || '').trim() || 'the lead';
  return `REJECTED - draft NOT set. It opens "${line}", greeting ${coachFirst} - but ${coachFirst} is the SENDER of this message (the coach). The recipient is ${lead}. Redraft as ${coachFirst} writing TO ${lead.split(/\s+/)[0]}: greet ${lead.split(/\s+/)[0]}, speak in ${coachFirst}'s voice, and read the thread with ${coachFirst}'s messages as the coach's own. Then call the tool again.`;
}

// CV-tally hook guard (Johnidy Ong, 2026-09-26 - the third strike). With his three posts in the
// profile block, profile-hook-craft v4 in the rulebook AND a HOOK CHECK planted under the posts,
// the draft still hooked on "20+ years architecting... across banking, government and telco" -
// a near-verbatim clone of the frac rule's About-hook worked example. Instructions lose to
// examples; what the opener guard proved (Daniela 2026-09-15) is that the move that wins is a
// refusal at the chokepoint. When the lead's recent posts are in hand, a draft whose hook counts
// years of experience is refused once, with the redraft path spelled out.
const CV_TALLY_HOOK = /\b\d{1,2}\s*\+?\s*(?:years?|yrs)['’]?\b|\bdecades?\b/i;

/** The CV-tally phrase in the draft's HOOK - the first non-greeting paragraph - else null. Only the
 * hook is judged: a years mention further down (the network line, an anecdote) is not the hook. A
 * short opener line ("Glad that landed, Sam." / "Thanks for connecting.") is skipped; a long first
 * line is the hook itself even when it starts warm ("Great, Sam - your post..."). */
function cvTallyHook(draft) {
  const lines = String(draft || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  while (lines.length && lines[0].length < 60
      && /^(hi|hey|hello|g'day|dear|morning|afternoon|great|perfect|thanks|glad)\b/i.test(lines[0])) {
    lines.shift();
  }
  if (!lines.length) return null;
  const m = lines[0].slice(0, 400).match(CV_TALLY_HOOK);
  return m ? m[0] : null;
}

// WHO SPOKE LAST (Anton Yuan, 2026-10-06). He said "Sure let's do it" on 15 Sep, Guy offered three
// September times the same day, and Anton never answered. Three weeks later the panel drafted
// "Great, Anton - let's lock something in" - a reply to a yes that had already been answered, with
// fresh times as if the old ones never went out. Stage 6 ("they asked to meet") matched on his old
// yes and nothing in the context said the ball was in HIS court. So: who spoke last is read from
// DATA and named in the context, and a reply-style opener ("Great, Anton") is refused once when
// there is nothing new to reply to. Fails OPEN: an unattributable sender or a group thread skips it.
function isCoachSender(sender, coachName) {
  const s = normName(sender);
  return senderIs(s, coachName) || s === 'you' || s === 'me';
}
function lastSpoken(conversation = []) {
  const list = Array.isArray(conversation) ? conversation : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && String(list[i].text || '').trim()) return { msg: list[i], index: i };
  }
  return null;
}
/** The newest message is the coach's own - the lead has not answered it. */
function coachSpokeLast({ conversation, coachName, group }) {
  if (group) return false;
  const last = lastSpoken(conversation);
  if (!last) return false;
  const s = normName(last.msg.sender);
  if (!s || s === 'unknown') return false;
  return isCoachSender(s, coachName);
}
const TIMES_OFFER = /would any of the following times work|(^|\n)\s*[-•*]\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s+\d{1,2}/i;
/** Coach offered times AFTER the lead's last message and the lead hasn't answered. Returns
 * { day } (the offer's day label, may be '') or null. */
function unansweredTimesOffer({ conversation, coachName, group, lines }) {
  if (!coachSpokeLast({ conversation, coachName, group })) return null;
  const list = Array.isArray(conversation) ? conversation : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || !String(m.text || '').trim()) continue;
    if (!isCoachSender(m.sender, coachName)) return null; // reached the lead's last message
    // The standard phrases, then the client's own wording and the list itself (11 Nov 2026 - the
    // wording became per-client, so a guard that knew one sentence would go blind on a reworded one).
    if (TIMES_OFFER.test(String(m.text)) || fixedLines.looksLikeTimesOffer(m.text, lines)) return { day: String(m.day || '').trim() };
  }
  return null;
}
const REPLY_WORDS = 'great|perfect|awesome|brilliant|fantastic|excellent|lovely|wonderful|sounds good|happy days|good stuff|love it|love that|glad to hear|thanks|thank you|cheers';
/** The draft opens as a REPLY ("Great, Anton -", "Hi Anton, Perfect -"). Returns the line, else
 * null. "Thanks for connecting." is not a reply opener - only a reply word aimed at the lead's name,
 * or a bare one ("Perfect -") straight after the greeting, counts. */
function replyStyleOpener(draft, leadName) {
  const lines = String(draft || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const first = (normName(leadName).split(' ')[0] || '').replace(/[^a-z]/g, '');
  const atLead = first ? new RegExp(`^(${REPLY_WORDS})\\s*[,!.\\-–—:]*\\s*${first}\\b`, 'i') : null;
  const bare = new RegExp(`^(${REPLY_WORDS.replace('|thanks|thank you|cheers', '')})\\s*[,!.\\-–—:]`, 'i');
  if (atLead && atLead.test(lines[0])) return lines[0];
  if (bare.test(lines[0])) return lines[0];
  const greeting = /^(hi|hey|hello|g'day|dear|morning|afternoon)\b/i.test(lines[0]) && lines[0].length < 40;
  if (greeting) {
    // "Hi Anton, great - ..." on one line, or the reply word opening the next line.
    const rest = lines[0].replace(/^(hi|hey|hello|g'day|dear|morning|afternoon)\s+[^,\-–—]*[,\-–—]\s*/i, '');
    if (rest && rest !== lines[0] && bare.test(rest)) return lines[0];
    if (lines[1] && bare.test(lines[1])) return lines[1];
  }
  return null;
}
function replyOpenerRefusal(line, leadName, offer, withdrawn = null) {
  const first = String(leadName || 'the lead').trim().split(/\s+/)[0];
  return `REJECTED - draft NOT set. It opens "${line}", which reads as a reply - but the newest message in this thread is the coach's own and ${first} has not answered it, so there is nothing new to react to.`
    + (withdrawn ? ` And the ball is with the coach: ${first} ACCEPTED a time ("${withdrawn.accepted}") and the coach pulled it. Open "Hi ${first} -", own the bump with a short sorry for moving a time they had already said yes to, then fresh times. Nothing that implies ${first} went quiet.`
    : offer ? ` The coach already offered times${offer.day ? ` (${offer.day})` : ''} and they went unanswered. This is a light RE-OFFER: "Hi ${first} -", one warm line that makes it easy to come back (things get buried, no stress), then fresh times. Do not pretend they just agreed, and do not say the old times "came and went".`
      : ` This is a light nudge: "Hi ${first} -" and an easy reason to reply.`)
    + ' Then call the tool again.';
}

/**
 * The LEAD's own booking link, if one of THEIR messages carries one (Candace 2026-09-15: "here's a
 * link to my calendar"). The coach's own links never count. Found from DATA so the read happens
 * whether or not the model passes leadBookingLink - the instruction moved the odds and the panel
 * still offered three of Guy's times, two inside her trip, the same afternoon it shipped.
 */
function detectLeadBookingLink(conversation = [], coachName = '') {
  for (const m of (Array.isArray(conversation) ? conversation : [])) {
    if (!m || !m.text) continue;
    const s = normName(m.sender);
    if (senderIs(s, coachName) || s === 'you' || s === 'me') continue;
    const url = leadBookingLink.findBookingLink(m.text);
    if (url) return url;
  }
  return null;
}

/**
 * detectLeadBookingLink, plus short links (Steve Brossman, 2026-10-14: "https://bit.ly/StevePPcall",
 * a TimeTrade page behind bit.ly). Only when no plain booking link is found are the lead's short links
 * followed - and one counts only when it lands on a booking page, so an article link never sets off
 * the booking-link guards. Returns the booking page's own address.
 */
async function detectLeadBookingLinkResolved(conversation = [], coachName = '', { fetchImpl } = {}) {
  const direct = detectLeadBookingLink(conversation, coachName);
  if (direct) return direct;
  for (const m of (Array.isArray(conversation) ? conversation : [])) {
    if (!m || !m.text) continue;
    const s = normName(m.sender);
    if (senderIs(s, coachName) || s === 'you' || s === 'me') continue;
    if (!leadBookingLink.findShortLinks(m.text).length) continue;
    const url = await leadBookingLink.findBookingLinkResolved(m.text, fetchImpl ? { fetchImpl } : {});
    if (url) return url;
  }
  return null;
}

/**
 * A phrase in a draft that promises the lead we will book through THEIR link or page ("I'll grab a
 * slot through your link now", "I'll book via your Calendly", "find a time on your TidyCal"). Guy
 * never does that - his own invite is the one booking door (Sam Trattles, 2026-10-09: the panel
 * drafted exactly that line over a TidyCal link it could not read, and left Guy booking by hand).
 * Returns the offending phrase, or null.
 */
const LINK_PROMISE_RE = /\b(grab|grabbing|book|booking|pick|picking|take|taking|snag|lock(?:ing)?(?: in)?|schedule|scheduling|secure|choose|select|find|reserve|jump|jumping)\b[^.!?\n]{0,80}?\b(through|via|using|on|off|from|with)\s+(your|the|that)\s+(?:booking\s+|scheduling\s+|calendar\s+|tidycal\s+|calendly\s+|timetrade\s+|oncehub\s+|(?:microsoft\s+)?bookings\s+)?(link|calendly|tidycal|timetrade|oncehub|bookings|page|calendar|site|scheduler)\b/i;
// And a draft must never CONFESS to the lead that their link could not be read ("I wasn't able to
// pull your diary link in from here", Sam Trattles 2026-10-09, third run). The lead learns nothing
// from that except that something is off on Guy's side; the times go out as if no link was sent.
const LINK_FAIL_RE = /\b(couldn't|could not|can't|cannot|wasn't able|was not able|unable|not able|didn't manage|failed|struggled|having trouble|had trouble|trouble)\b[^.!?\n]{0,60}?\b(link|calendly|tidycal|timetrade|oncehub|bookings|page|diary link|calendar link|booking page|scheduler)\b/i;
// Fourth run, same day: "thanks for the diary link. Couldn't quite get it to load on my end" - the
// noun sat in the sentence before, so the pattern above missed it. While the thread holds a lead's
// link (the only time this guard runs), any "couldn't load / open / get it to work / on my end"
// sentence is about that link, whatever it is called.
const LINK_FAIL_VERB_RE = /\b(couldn't|could not|can't|cannot|wasn't able|was not able|unable|not able|didn't|did not|failed|struggled|having trouble|had trouble)\b[^.!?\n]{0,40}?\b(load|open|access|pull|read|reach|resolve|work|get (?:it|that|this|the \w+)(?: to)?)\b|\b(?:on|at|from) (?:my|our) end\b/i;
function linkBookingPromise(text) {
  const s = String(text || '');
  const m = s.match(LINK_PROMISE_RE) || s.match(LINK_FAIL_RE) || s.match(LINK_FAIL_VERB_RE);
  return m ? m[0].trim() : null;
}

/**
 * The message that follows a booking made off the LEAD's own link (Guy, 2026-10-09). They handed the
 * link over to make this easy, and "tell the lead it is booked" produced drafts that never mentioned
 * it. So the draft acknowledges the link: it names the time seen open on their page, says the invite
 * has been SENT to their email (Guy's invite is a request they accept - never "booked, you'll see it
 * in your calendar"), and gives the meeting length when their page offers shorter slots than Guy's
 * usual (TidyCal 15-minute slots vs his 30: "I've put 30 minutes on it, happy to keep it to 15 if that
 * suits better"). Returns null when the draft passes, else the plain-English reason it does not.
 */
const LINK_MENTION_RE = /\b(link|page|calendar|diary|calendly|tidycal|timetrade|oncehub|bookings)\b/i;
const INVITE_SENT_RE = /\b(sent|on its way|heading your way|coming through)\b/i;
const IN_YOUR_CALENDAR_RE = /\b(in|into|on)\s+your\s+(calendar|diary)\b/i;
const NAMES_A_TIME_RE = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b(today|tomorrow)\b/i;
function linkBookedDraftProblem(text, { leadSlotMins = 0, coachMins = 0 } = {}) {
  const s = String(text || '');
  // "I noticed Friday 11am was free on your calendar" (Guy's wording, 4 Nov 2026) is the
  // acknowledgement, not a claim the meeting sits in their diary - only the sentence that says the
  // MEETING is in their calendar is refused.
  const diarySentence = s.split(/(?<=[.!?])\s+|\n+/).find((x) => IN_YOUR_CALENDAR_RE.test(x) && !/\b(free|open|available|noticed|saw|spotted)\b/i.test(x));
  const diary = diarySentence ? diarySentence.match(IN_YOUR_CALENDAR_RE) : null;
  if (diary) return `it says "${diary[0]}" - Guy's invite is a request the lead accepts, not an entry on their diary. Say the invite has been SENT to their email ("I've sent you a calendar invite for then. It's gone to <email>.")`;
  if (!LINK_MENTION_RE.test(s)) return 'it never mentions the link the lead sent. They handed it over to make this easy, so acknowledge it: name the time you saw free on their calendar ("I noticed Friday 11am was free on your calendar, and I\'m free then too - so ...")';
  if (!NAMES_A_TIME_RE.test(s)) return 'it never names the day and time that was open on their link';
  if (!INVITE_SENT_RE.test(s)) return 'it never says the invite has been SENT to their email ("so to make it easy, I\'ve sent you a calendar invite for then. It\'s gone to <email>.")';
  if (leadSlotMins && coachMins && leadSlotMins < coachMins) {
    const coachLen = new RegExp('\\b' + coachMins + '\\s*-?\\s*min', 'i');
    const leadLen = new RegExp('\\b' + leadSlotMins + '\\b');
    if (!coachLen.test(s) || !leadLen.test(s)) return `their page offers ${leadSlotMins}-minute slots and Guy's invite is ${coachMins} minutes, so give the length: "I've put ${coachMins} minutes on it, happy to keep it to ${leadSlotMins} if that suits better"`;
  }
  return null;
}

/**
 * What a readable lead link said on an EARLIER turn of this chat. The read (check_availability) and
 * the booking (Guy's yes, then book_meeting) usually land a turn apart, and the panel resends the
 * running messages each turn, so the tool_result from the read is still here to scan. Latest wins.
 */
function priorLeadLinkRead(messages = []) {
  let found = null;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== 'tool_result' || typeof b.content !== 'string' || !b.content.includes('"leadLink"')) continue;
      try {
        const r = JSON.parse(b.content);
        if (r && r.leadLink && r.leadLink.read === true) found = r.leadLink;
      } catch (_) { /* not JSON - not one of ours */ }
    }
  }
  return found;
}

// THE COACH'S OWN CLOCK IS WRITTEN BY CODE (Sam Trattles, 2026-10-09). Sydney lead, Brisbane coach,
// NSW daylight saving on since 4 Oct. check_availability said "Sydney is 1h ahead of Brisbane", the
// slot carried "(coach: 10:00 am)", the booking used the right ISO - and the panel's note to Guy still
// read "Fri 16 October, 11:00 am (Brisbane/Sydney same clock this time of year)". Right diary entry,
// wrong time in Guy's head. The time list, the invite line and the sign-off all went to code for the
// same reason: a fact that must be right is written from data, never asked of the model. So the line
// that names a chosen or booked slot to the coach is built here from the slot's ISO and the two
// zones (coachSlotLine), and a model aside claiming the clocks match while they do not is dropped
// from the reply (scrubSameClockClaims) - in the spirit of withInviteLine above: the model's version
// goes, code's version stays.
function coachTimeOnly(iso, tz) {
  return new Date(iso).toLocaleString('en-AU', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).toLowerCase();
}
/** "Fri 16 October, 11:00 am Sydney (10:00 am your time, Brisbane)" - the slot on the lead's clock,
 * then the coach's own. Same clock on that date: says so, from the real offsets for that date. The
 * coach's side carries its own day when the date differs across the two zones (a US lead). No lead
 * zone: the coach's time only, and says the lead's clock is not on file. */
function coachSlotLine(iso, coachTz, leadTz) {
  const coachCity = tzCity(coachTz);
  if (!leadTz) return `${fmtSlot(iso, coachTz)} ${coachCity} (your time - the lead's clock is not on file)`;
  if (leadTz === coachTz) return `${fmtSlot(iso, coachTz)} ${coachCity} (your time - the lead is on the same clock)`;
  const leadCity = tzCity(leadTz);
  const gap = wingguyCalendar.clockGapMins(iso, coachTz, leadTz);
  if (gap === 0) return `${fmtSlot(iso, leadTz)} ${leadCity} (${coachTimeOnly(iso, coachTz)} your time, ${coachCity} - same clock on this date)`;
  const sameDay = dateStrInTz(iso, leadTz) === dateStrInTz(iso, coachTz);
  const coachSide = sameDay ? coachTimeOnly(iso, coachTz) : fmtSlot(iso, coachTz);
  return `${fmtSlot(iso, leadTz)} ${leadCity} (${coachSide} your time, ${coachCity})`;
}

/** A model claim that the two clocks agree. "same time as last week" is not one. */
const SAME_CLOCK_CLAIM = /\b(same (clock|time ?zone)s?|same time(?! as\b)|no (time|clock|hour) difference|no difference (in|between) (the )?(time|clock)s?|(clocks|times) (are|read) the same|(clocks|times|time zones) (match|line up)|identical clocks?|no (daylight[- ]saving|dst) (gap|difference)|no (time |clock )?offset)/i;
/** Drops every parenthetical and every sentence that claims the clocks agree. Returns the text and
 * what was dropped, so the turn can log it. Text with no claim comes back untouched. */
function scrubSameClockClaims(text) {
  const dropped = [];
  let s = String(text || '');
  // Asides first: "(Brisbane/Sydney same clock this time of year)".
  s = s.replace(/\s*\(([^()]*)\)/g, (m, inner) => { if (!SAME_CLOCK_CLAIM.test(inner)) return m; dropped.push(m.trim()); return ''; });
  // Then any whole sentence that carries the claim, line by line.
  s = s.split('\n').map((line) => {
    if (!SAME_CLOCK_CLAIM.test(line)) return line;
    // A sentence ends at . ! ? followed by a space or the end - "sam@example.com" is not two sentences.
    const parts = line.match(/.+?(?:[.!?]+(?=\s|$)\s*|$)/g) || [line];
    return parts.filter((p) => { if (!SAME_CLOCK_CLAIM.test(p)) return true; dropped.push(p.trim()); return false; }).join('').trim();
  }).join('\n');
  return { text: s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), dropped };
}

/** Does the text name this slot - its day + month and its clock time - on the given zone's clock?
 * Lenient on the model's spelling ("Fri 16 October, 11:00 am", "Friday 16 Oct at 11am", "October 16"). */
function mentionsSlot(text, iso, tz) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return false;
  const day = d.toLocaleString('en-AU', { day: 'numeric', timeZone: tz });
  const monLong = d.toLocaleString('en-AU', { month: 'long', timeZone: tz });
  const mon = `${monLong.slice(0, 3)}(?:${monLong.slice(3)})?`;
  const dateRe = new RegExp(`\\b${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${mon}\\b|\\b${mon}\\s+${day}\\b`, 'i');
  const t = coachTimeOnly(iso, tz).match(/(\d{1,2}):(\d{2})\s*(am|pm)/);
  if (!t) return false;
  const timeRe = new RegExp(`\\b${t[1]}${t[2] === '00' ? '(?:[:.]00)?' : `[:.]${t[2]}`}\\s*${t[3]}\\b`, 'i');
  return dateRe.test(text) && timeRe.test(text);
}
/** The ONE candidate slot the reply names (on either clock), else null - a reply that names several
 * is a list, not a pick, and a reply that names none gets no line. */
function chosenSlotFromReply(reply, candidates, coachTz, leadTz) {
  const text = String(reply || '');
  if (!text.trim()) return null;
  const hits = [...new Set(candidates)].filter((iso) => mentionsSlot(text, iso, leadTz || coachTz) || mentionsSlot(text, iso, coachTz));
  return hits.length === 1 ? hits[0] : null;
}
/** Every slot ISO the tools have put in front of the model in this chat: check_availability days
 * (this turn or earlier - the panel resends the running messages) and check_time results. */
function slotCandidates(messages = []) {
  const out = [];
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== 'tool_result' || typeof b.content !== 'string') continue;
      if (!b.content.includes('"freeSlots"') && !b.content.includes('"clockRule"')) continue;
      try {
        const r = JSON.parse(b.content);
        if (r && r.clockRule && r.startISO) out.push(r.startISO);
        for (const d of (r && Array.isArray(r.days) ? r.days : [])) {
          for (const s of (d && Array.isArray(d.freeSlots) ? d.freeSlots : [])) if (s && s.time) out.push(s.time);
        }
      } catch (_) { /* not JSON - not one of ours */ }
    }
  }
  return out;
}
/**
 * The reply the coach actually reads, with the clock facts owned by code. A booking this turn gets a
 * "Booked:" line for its slot; a reply that names exactly one slot the tools returned, while the
 * lead's zone differs from the coach's by name, gets an "On both clocks:" line. Either way a model
 * claim that the clocks agree is dropped first when the real offsets say they do not. A line the
 * model already quoted word for word is not repeated.
 */
function coachClockReply(reply, { bookedISO = null, candidates = [], coachTz, leadTz, skipConfirmLine = false } = {}) {
  const iso = bookedISO || chosenSlotFromReply(reply, candidates, coachTz, leadTz);
  const gapAt = (when) => wingguyCalendar.clockGapMins(when, coachTz, leadTz) !== 0;
  const differ = !!leadTz && leadTz !== coachTz && (iso
    ? gapAt(iso)
    : [Date.now(), Date.now() + 35 * 864e5].every((ms) => gapAt(new Date(ms).toISOString())));
  let text = String(reply || '');
  let dropped = [];
  if (differ) ({ text, dropped } = scrubSameClockClaims(text));
  if (!iso) return { reply: text, dropped, line: null };
  if (!bookedISO && (skipConfirmLine || !leadTz || leadTz === coachTz)) return { reply: text, dropped, line: null };
  const line = coachSlotLine(iso, coachTz, leadTz);
  if (text.includes(line)) return { reply: text, dropped, line };
  return { reply: [text.trim(), `${bookedISO ? 'Booked:' : 'On both clocks:'} ${line}`].filter(Boolean).join('\n\n'), dropped, line };
}

/** Stage 1 by DATA: nobody but the coach has spoken, and the coach never asked for a call. */
function isHandshakeOnly({ conversation, coachName, leadName, group }) {
  if (group) return false;
  return !leadHasSpoken(conversation, coachName, leadName) && !coachHasAskedToMeet(conversation, coachName);
}

// AN OLD CONNECTION IS NOT A NEW ONE (Guy, 27 Nov 2026 - Steve Nelson's existing connections). /wg
// picked the opener from the thread alone: no message from the lead = "thanks for connecting". For
// someone the coach connected with five years ago and never wrote to, that is plainly wrong - and to a
// CEO it reads as a mail-merge. The connected date decides it: connected this long ago or more, and the
// lead has never written, = an ESTABLISHED connection, and the first message is a reconnect.
const ESTABLISHED_CONNECTION_DAYS = 30;

/** When the coach and this lead connected, from the CRM record or Linked Helper's payload. ISO or ''. */
function connectedDateOf(profile = {}) {
  const fromRecord = String((profile && profile._dateConnected) || '').trim();
  if (fromRecord && !Number.isNaN(Date.parse(fromRecord))) return fromRecord;
  try {
    const raw = typeof profile.rawProfileData === 'string' ? JSON.parse(profile.rawProfileData) : (profile.rawProfileData || {});
    const v = raw && (raw.connected_at_iso || raw.connected_at);
    if (!v) return '';
    const t = typeof v === 'number' || /^\d{10,13}$/.test(String(v)) ? Number(v) : Date.parse(v);
    const ms = t < 1e11 ? t * 1000 : t;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  } catch (_) { return ''; }
}

/**
 * { days, date } when this is an established connection the lead has never written on, else null.
 * Never for a group thread, never once the lead has said anything, never without a real date (an
 * unknown date keeps the old behaviour - we cannot tell, so we do not guess). Pure.
 */
function establishedConnection({ conversation, coachName, leadName, group, connectedAt, now = Date.now() }) {
  if (group) return null;
  if (leadHasSpoken(conversation, coachName, leadName)) return null;
  const t = Date.parse(String(connectedAt || ''));
  if (Number.isNaN(t)) return null;
  const days = Math.floor((now - t) / 86400000);
  if (days < ESTABLISHED_CONNECTION_DAYS) return null;
  return { days, date: new Date(t).toISOString().slice(0, 10) };
}

function connectedAgo(days) {
  if (days >= 730) return `about ${Math.floor(days / 365)} years ago`;
  if (days >= 365) return 'about a year ago';
  const months = Math.max(1, Math.round(days / 30));
  return months === 1 ? 'about a month ago' : `about ${months} months ago`;
}

/** The context line that overrides the thanks-for-connecting framing for an established connection. */
function establishedConnectionLine(est, leadName = '') {
  if (!est) return '';
  const first = String(leadName || 'the lead').trim().split(/\s+/)[0] || 'the lead';
  const when = est.date ? `on ${est.date} - ${connectedAgo(est.days)} -` : 'some time ago (they came from the coach\'s search of their own connections) -';
  return `⚠ NOT A NEW CONNECTION: ${first} and the coach connected on LinkedIn ${when} and ${first} has never written to the coach. ` +
    `So any instruction to draft a "thanks for connecting" opener does NOT apply here, and neither does the campaign's connection-message wording below. ` +
    `Never thank ${first} for connecting or accepting, never "great to connect", "glad we connected" or "now that we're connected". ` +
    `Write it the way the "First message to an existing connection" instruction says - or, if the coach has none, the "Reconnecting after a gap" instruction, with one difference: there is no past conversation, so there are no old words or memories to quote. ` +
    `The anchor is something current of theirs - a recent post first, else one specific, true thing from their profile. ` +
    `A light touch that it has been a while since you connected is fine; never pretend you have spoken before. Then one small ask. Keep the coach's greeting and sign-off. ` +
    `In your chat reply to the coach, say in a few words that you wrote it as a first message to an existing connection${est.date ? ` (connected ${est.date})` : ''}, not a thanks-for-connecting.`;
}

// WHY THE COACH PICKED THIS PERSON (Guy, 27-28 Nov 2026 - docs/CONNECTIONS-SEARCH-BUILD-PLAN.md step 4).
// Someone brought in from a search of the coach's own connections carries the coach's one-sentence
// reason ("accountants I'd like to swap referrals with") and maybe a link to share. The reason becomes
// the small ask at the end of the first message; the link is held back until the person says yes -
// it never goes in a first message (Guy: a link from someone you haven't heard from in years reads as
// an advert). There is deliberately no setting to change that.

/**
 * Where the thread stands for a lead from a search (review 29 Nov 2026 - "ever wrote anything" is not
 * "said yes": an old "thanks!" from 2021 must not count). 'first' = nothing in the thread, or nobody we
 * can name spoke last; 'nudge' = the coach spoke last; 'replied' = the LEAD spoke last. Only 'replied'
 * lets the share link through - and even then only on a yes, judged from what they said. Pure.
 */
function searchThreadPhase({ conversation, coachName, leadName }) {
  const last = lastSpoken(conversation);
  if (!last) return 'first';
  const s = normName(last.msg.sender);
  if (s && s !== 'unknown' && isCoachSender(s, coachName)) return 'nudge';
  if (s && s !== 'unknown' && senderIs(s, leadName)) return 'replied';
  return 'first';
}

/** The context line for a lead from a search. '' when they did not come from one. Pure. */
function searchReasonLine({ reason, shareLink, leadName, spoken, phase }) {
  if (!reason) return '';
  const first = String(leadName || 'the lead').trim().split(/\s+/)[0] || 'the lead';
  const stage = phase || (spoken ? 'replied' : 'first');
  if (stage === 'nudge') {
    return `${first.toUpperCase()} CAME FROM THE COACH'S SEARCH: "${reason}". The coach has already written and ${first} has not answered - this is a follow-up, not a first message. ` +
      `Keep it short, do not repeat the earlier ask word for word, and still end with one small ask that fits the reason. ` +
      (shareLink ? `The coach's share link (${shareLink}) must NOT go in - ${first} has not said yes yet.` : '');
  }
  if (stage === 'first') {
    return `WHY THE COACH PICKED ${first.toUpperCase()}: ${first} came from a search of the coach's own connections. The coach's reason, in their words: "${reason}". ` +
      `End this first message with ONE small ask that fits that reason - an offer to tell ${first} more or to talk about it, never the details themselves and never a pitch. ` +
      (shareLink
        ? `The coach has a link to share with the people who say yes (${shareLink}). It must NOT go in this message - not the link, not the address, not "here's a link". It goes in the reply once ${first} says yes. `
        : '') +
      `In your chat reply to the coach, say in a few words that the ask came from their search reason.`;
  }
  return `${first.toUpperCase()} CAME FROM THE COACH'S SEARCH: "${reason}". ` +
    `If the coach has NOT yet made an offer about that in this thread (an old exchange from before the search does not count), treat this as the first message for it: answer what ${first} last said if it still needs answering, then end with ONE small ask that fits the reason${shareLink ? ' - and no link' : ''}. ` +
    (shareLink
      ? `Only if ${first}'s newest message says yes to the coach's offer - they want the details, the link, to know more - put this link in the reply, once, with a line on what it is: ${shareLink}. If they said anything else, do NOT send the link; answer what they said.`
      : `There is no link to share - if ${first} wants details, answer in the message or offer a short call.`);
}

/** Does the draft carry the share link (any spelling of the address)? Returns the hit or null. Pure. */
function carriesShareLink(draft = '', shareLink = '') {
  const link = String(shareLink || '').trim();
  if (!link) return null;
  // host + path, without the query or fragment (the model may drop them), protocol, www or a trailing /
  const core = link.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[?#]/)[0].replace(/\/+$/, '');
  if (!core) return null;
  const esc = core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bareHome = !core.includes('/');
  // A bare homepage ("example.com") only counts written as a link (http or www) - otherwise it would
  // catch the coach's own email address or the site in their sign-off. Never inside a longer domain.
  const lead = bareHome ? '(?:https?:\\/\\/|www\\.)(?:www\\.)?' : '(?:https?:\\/\\/)?(?:www\\.)?';
  const rx = new RegExp(`(?:^|[^a-z0-9@.\\-])${lead}${esc}(?=$|[/?#\\s)\\].,;:!'"])`, 'i');
  return rx.test(String(draft || '')) ? link : null;
}

// The words that give a "thanks for connecting" away. Refused once per turn on an established connection.
const THANKS_FOR_CONNECTING = /\b(?:thanks|thank you|cheers)(?:\s+so\s+much)?\s+for\s+(?:connecting|the\s+connection|accepting|the\s+connect)\b|\b(?:great|good|nice|lovely|glad|pleased|delighted)\s+(?:to\s+|we\s+|we've\s+)?(?:have\s+)?(?:connect|connected|be\s+connected)\b|\bnow\s+(?:that\s+)?we(?:'re|\s+are)\s+connected\b/i;
function thanksForConnectingPhrase(text = '') {
  const m = String(text || '').match(THANKS_FOR_CONNECTING);
  return m ? m[0] : null;
}

// NO TIME LIST BEFORE ANYONE HAS RAISED A CALL (Guy, 2026-10-07 — Andrew Wheater). The coach's
// handshake note ("I'm building a network…") asked for nothing; Andrew replied "would love to be
// involved, anything I can do to help" — a yes to the NETWORK, not to a meeting — and the panel went
// straight to three times. Stage 3 in the rulebook already says "don't push specific times unless they
// asked to meet"; the model read the warm yes as stage 6 anyway. So, in code: propose_times refuses
// until a call has been mentioned by EITHER side (any sender, so group threads and odd sender names
// fail open). The one other door is Guy himself asking for times in the panel chat — the hidden
// kickoff starts with "(" and never counts.
// A time list already in the thread counts too - older offers carried no call word (Anton, 15 Sep).
const TIMES_OFFERED = /(all times are|following times|times work for you)/i;
function meetingRaisedInThread(conversation = [], lines = null) {
  return (Array.isArray(conversation) ? conversation : []).some((m) => {
    const t = String((m && m.text) || '');
    return MEETING_ASK.test(t) || TIMES_OFFERED.test(t) || fixedLines.looksLikeTimesOffer(t, lines);
  });
}
const COACH_TIMES_ASK = /\b(times?|book|booking|zoom|teams|call|meet|meeting|slots?|availability|calendar|diary|today|tomorrow|next week|mon(day)?|tue(s(day)?)?|wed(nesday)?|thu(rs(day)?)?|fri(day)?|\d{1,2}(:\d{2})?\s?(am|pm))\b/i;
function coachAskedForTimes(messages = []) {
  return (Array.isArray(messages) ? messages : []).some((m) => {
    if (!m || m.role !== 'user' || typeof m.content !== 'string') return false;
    const t = m.content.trim();
    return !!t && !t.startsWith('(') && COACH_TIMES_ASK.test(t);
  });
}

// CODE-OWNED invite line under a time list (Guy, 2026-10-07 — Andrew Wheater). The rulebook's
// on-file example was a fragment ("...and I'll send a calendar invite ... to jane@company.com"), the
// model copied it verbatim, and the draft read "(all times are Sydney time)" followed by a line
// starting "and I'll send". Same fix as the connecting line above the list: code writes the sentence,
// from the address it actually holds. Any invite/which-suits line the model wrote is dropped so the
// draft never promises the invite twice; anything else in its outro stays, above this line.
const INVITE_PROMISE = /(calendar invite|send (you )?(an? |the )?(invite|zoom|teams|link)|which (one )?suits|what suits|let me know which|best email)/i;
// The WORDING is the client's own since 11 Nov 2026 (services/wingguyFixedLines.js) - code still
// writes the line and fills in the address; `lines` omitted = the standard wording.
function inviteLine(email, lines = null) {
  return email
    ? fixedLines.renderFixedLine('invite_line', lines, { email })
    : fixedLines.renderFixedLine('invite_line_no_email', lines);
}
function withInviteLine(outro, email, lines = null) {
  const kept = String(outro || '').split('\n').filter((l) => !INVITE_PROMISE.test(l)).join('\n').trim();
  return [kept, inviteLine(email, lines)].filter(Boolean).join('\n\n');
}

// When the record's location can't be pinned to one timezone, the current role on the LinkedIn page
// usually can. Twice on 2026-09-16 Guy answered "which city?" himself by scrolling to Experience and
// reading the location under the current job — an explicit field, so this turns the cold question
// into an offer he can confirm in one word.
//
// Deliberately an OFFER, never a silent write: {Location} on the record is the standing truth and
// anything read off the page has to earn its place (the same rule enrichProfileFromPortal's
// pickLocation follows, after a scraped string was reported to Guy as though it were his CRM —
// Wayne Merry, 2026-08-27). Guy confirms, then it gets saved.
//
// Only fires when the job location resolves to a timezone the record's own location could not, so a
// second vague string ("Australia" again) stays out of the way. pageText is only present on /wg
// extension turns; from the connector there is nothing to read and the old ask stands.
// Where the Experience text comes from. experienceText is the section on its own, added to the
// extension 2026-09-17 after prod logging showed pageText hitting its 6000-char cap on EVERY profile
// without once reaching the Experience heading — the parser was fine, the haystack was empty.
// pageText stays as the fallback so an extension that hasn't updated yet behaves exactly as before.
function roleText(profile) {
  return (profile && (profile.experienceText || profile.pageText)) || '';
}

function jobLocationOffer(profile) {
  // Record first (see leadClockLine STEP TWO), page second - the same order the clock line uses,
  // so the booking-tool error path never contradicts the per-turn context.
  const rec = String((profile && profile.location) || '').trim();
  const fromRecord = recordRoleLocation(profile && profile.rawProfileData, rec);
  if (fromRecord) {
    const where = fromRecord.source === 'current' ? `their current role at ${fromRecord.org}` : `their role at ${fromRecord.org}, which ended ${fromRecord.endYear} (an inference - say so)`;
    return ` BEFORE asking, note the JOB HISTORY on their record gives "${fromRecord.location}" → ${fromRecord.timezone} (${where}).`
      + ` Call again with leadTimezoneOverride="${fromRecord.timezone}", tell Guy the city came from the job history on the record since its Location only says "${rec || '(nothing)'}", and ask him to save it to the record so it sticks - do not write it there yourself.`;
  }
  const found = currentRoleLocation(roleText(profile));
  if (!found) return '';
  const resolved = resolveLeadTimezone(found.location);
  if (!resolved.detected || !resolved.timezone) return '';
  const role = found.title ? ` (${found.title})` : '';
  return ` BEFORE asking, note their CURRENT ROLE on the page${role} gives its location as "${found.location}" → ${resolved.timezone}.`
    + ` OFFER that to Guy rather than asking cold — say it came from the current role in their LinkedIn job history, since the record itself only says "${String((profile && profile.location) || '').trim() || '(nothing)'}".`
    + ` If he confirms, call again with leadTimezoneOverride="${resolved.timezone}" and ask him to save that location to the lead's record so it sticks. Do NOT treat it as confirmed until he says so, and do not write it to the record yourself.`;
}

// THE CLOCK LINE (Guy, 2026-09-17 — Helia Bidad). jobLocationOffer above is only reachable from
// INSIDE two booking-tool errors: propose_times' hard stop and check_time's unknown-timezone
// warning. A turn that never calls a booking tool therefore never learns the city — and that is
// exactly what went wrong. With nothing usable on the record, Wingguy wrote "which city are you
// based in?" straight to the lead while "Greater Perth Area" sat in the Experience section of the
// page it had already scraped. The read worked; it was wired to fire only after the model had
// already decided to ask.
//
// A fact the model needs BEFORE it decides what to do belongs in the per-turn context, not in the
// error it gets back for deciding wrong — the same reasoning as LEAD EMAIL FOR THE INVITE.
//
// The role's location is USED, not merely offered: it is an explicit LinkedIn field, and the
// alternative when the record is vague is a silent fall back to Guy's own clock, which is a guess.
// The CRM write stays behind Guy's yes (pickLocation's rule, after Wayne Merry 2026-08-27) — what
// changes is that nobody has to be asked which city before times can go out.
function leadClockLine(profile) {
  const rec = String((profile && profile.location) || '').trim();
  const recResolved = resolveLeadTimezone(rec);
  if (recResolved.detected) {
    return `LEAD LOCATION FOR THE CLOCK: "${rec}" → ${recResolved.timezone}  [ON FILE - the booking tools already handle it; nothing to ask anyone]`;
  }
  const why = rec
    ? ((recResolved.candidates && recResolved.candidates.length)
      ? `the record says "${rec}", which is AMBIGUOUS (${recResolved.candidates.map((c) => `${c.place} (${c.timezone})`).join(' or ')})`
      : `the record says "${rec}", which pins no timezone`)
    : 'there is NO location on the record';
  // STEP TWO - the job history already on the record (Guy, 2026-09-17). Linked Helper writes
  // per-role locations into {Raw Profile Data} on import, and in a 60-lead sample of the 786
  // "Australia" leads, 97% had a usable city here. Read BEFORE the page: it is on the server, it
  // is deterministic, and the page scrape failed four ways in one day. A 'past' hit is an
  // inference and is said to be one.
  const fromRecord = recordRoleLocation(profile && profile.rawProfileData, rec);
  if (fromRecord) {
    const where = fromRecord.source === 'current'
      ? `their CURRENT role at ${fromRecord.org}`
      : `their role at ${fromRecord.org}, which ended ${fromRecord.endYear}`;
    const caveat = fromRecord.source === 'past'
      ? ` This is an INFERENCE from a past role - a person can move. Say so to Guy in one clause ("worked there until ${fromRecord.endYear}") so he can catch it if it is stale.`
      : '';
    return `LEAD LOCATION FOR THE CLOCK: ${why} — BUT their JOB HISTORY on the record gives "${fromRecord.location}" → ${fromRecord.timezone} (${where}).`
      + ` USE that as their clock: pass leadTimezoneOverride="${fromRecord.timezone}" to propose_times / check_time.${caveat}`
      + ` Do NOT ask the lead which city they are in, and do NOT ask Guy cold — the answer is already on their record.`
      + ` In your CHAT REPLY to Guy (never in the draft) say you took the city from the job history on their record because the record's Location ${rec ? `only says "${rec}"` : 'is empty'}, and ask him to put it on their record in the Portal so it sticks — do NOT write it there yourself.`;
  }
  const found = currentRoleLocation(roleText(profile));
  const roleTz = found ? resolveLeadTimezone(found.location) : null;
  if (!found || !roleTz || !roleTz.detected) {
    return `LEAD LOCATION FOR THE CLOCK: ${why}, their job history on the record has no usable city, and their CURRENT ROLE on the page gives nothing either.`
      + ` Ask GUY where they are based (for an introduction, suggest asking whoever made it) — never guess a clock, and write no lead-side time until you know.`;
  }
  const role = found.title ? ` (${found.title})` : '';
  return `LEAD LOCATION FOR THE CLOCK: ${why} — BUT their CURRENT ROLE on the page${role} gives "${found.location}" → ${roleTz.timezone}.`
    + ` USE that as their clock: pass leadTimezoneOverride="${roleTz.timezone}" to propose_times / check_time.`
    + ` Do NOT ask the lead which city they are in, and do NOT ask Guy cold — it is an explicit field on the profile already in front of you, and asking for something you can already see reads as though nobody looked.`
    + ` In your CHAT REPLY to Guy (never in the draft) say you took the city from the current role in their LinkedIn job history because the record ${rec ? `only says "${rec}"` : 'has nothing on it'}, and ask him to put it on their record in the Portal so it sticks — do NOT write it there yourself.`;
}

// THE PANEL'S DIARY READ (list_events). Compact, model-facing: each event's day and time on the
// coach's clock, its title and guests, past or not - and "matches": the events with this lead (name
// or invite email) or the named person in them. Name match = every word of the name appears in a
// guest's name/email or the title, so "Meagan Smith" finds "Meagan Smith <meagan@x.com>" and a
// "Guy / Meagan" title, but never a bare "Meagan" someone else.
const MAX_PANEL_EVENTS = 60;
function personMatcher(nameOrEmail) {
  const raw = String(nameOrEmail || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes('@')) return (hay) => hay.includes(raw);
  const words = normName(raw).split(' ').filter((w) => w.length > 1);
  if (!words.length) return null;
  return (hay) => words.every((w) => new RegExp(`\\b${w}\\b`).test(hay));
}
function summariseEventsForPanel(r, { leadName = '', leadEmail = '', person = '', now = Date.now() } = {}) {
  if (!r || !r.ok) return { ok: false, error: `Couldn't read the calendar${r && r.provider ? ` (${r.provider})` : ''}: ${(r && r.error) || 'unknown error'}` };
  const tz = r.timezone || 'Australia/Brisbane';
  const matchers = [leadName, leadEmail, person].map(personMatcher).filter(Boolean);
  const events = (r.events || []).map((ev) => {
    const guests = (ev.attendees || []).filter((a) => a && !a.self && (a.email || a.displayName))
      .map((a) => (a.displayName && a.email ? `${a.displayName} <${a.email}>` : (a.displayName || a.email)));
    const hay = `${ev.summary || ''} ${guests.join(' ')}`.toLowerCase();
    return {
      date: dateStrInTz(ev.start, tz),
      when: ev.allDay ? 'all day' : `${fmtSlot(ev.start, tz)} ${tzCity(tz)}`,
      title: ev.summary || '(No title)',
      with: guests,
      past: new Date(ev.end || ev.start).getTime() < now,
      match: matchers.some((m) => m(hay)),
    };
  });
  const matches = events.filter((e) => e.match).map(({ match, ...e }) => e);
  const window = r.startDate === r.endDate ? r.startDate : `${r.startDate} to ${r.endDate}`;
  const who = [leadName, leadEmail, person].filter(Boolean).join(' / ') || 'nobody named';
  return {
    ok: true,
    window,
    timezone: tz,
    lookedFor: who,
    matches,
    note: matches.length
      ? `${matches.length} event(s) in ${window} with ${who}. Quote their dates and titles to Guy.`
      : `Nothing in ${window} with ${who}. Tell Guy which window you checked; widen it if his question needs more.`,
    eventCount: events.length,
    events: events.slice(0, MAX_PANEL_EVENTS).map(({ match, ...e }) => e),
    ...(events.length > MAX_PANEL_EVENTS ? { truncated: `showing the first ${MAX_PANEL_EVENTS} of ${events.length} - "matches" covers them all` } : {}),
  };
}

// A TIME THE LEAD ACCEPTED AND THE COACH PULLED (Meagan Smith, 2026-10-19). Guy offered Wed 7, Thu 8
// and Fri 9 Oct; she took Wed 7 Oct 12pm; Guy withdrew it. The panel read the thread as "offered
// three times, no reply" and drafted "these things slip down the inbox, no stress" - telling her she
// had dropped a ball that was Guy's. Stage 6b's nudge assumes the lead went quiet; here the lead did
// everything right. Read from DATA: the lead's newest message accepts a time, and a coach message
// after it moves or cancels it, with nothing from the lead since. Fails open like the stall guard.
const ACCEPTS_TIME = /\b(works?( (well|great|perfect|fine|for me))?|suits?( me)?|sounds (good|great|perfect)|perfect|great|that'?s? (fine|good)|happy with|good for me|see you (then|on)|lock (it|that) in|book (it|me|that)|i'?ll take|let'?s (do|go with|lock)|count me in|yes)\b/i;
const NAMES_TIME = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}(st|nd|rd|th)\b|\b(first|second|third|last|1st|2nd|3rd) (one|option|time)\b|\bthat (time|one|slot)\b|\b(midday|noon|morning|afternoon)\b/i;
const WITHDRAWS_TIME = /\b(something('s| has| have)? (come|cropped) up|can(no|')?t (make|do) (it|that|then|the|our|wed|thu|fri|mon|tue|\d)|cannot (make|do)|won'?t be able to make|unable to make|need to (move|shift|change|push|reschedule|cancel|pull|bump)|have to (move|shift|change|push|reschedule|cancel|pull|bump)|(re-?schedul|postpon)\w*|withdraw\w*|cancel\w*|pull(ed|ing)? (out|that|it|our|the)|double[- ]?booked|clash\w*|rain ?check|move (our|the|that|it)|push (it|that|our|the) (back|out)|bump (it|that|our|the))\b/i;
// A confirmation often offers the lead the door ("if you need to move it, just say") - that is not
// the coach pulling the time, so a sentence that hands the move to the lead does not count.
const LEAD_MAY_MOVE = /\b(if (you|that|it|anything|need be)|should you|feel free|happy to|let me know if|no problem if|any time you)\b/i;
function coachPullsTime(text) {
  const sentences = String(text || '').split(/(?<=[.!?])\s+|\n+/);
  return sentences.some((s) => WITHDRAWS_TIME.test(s) && !LEAD_MAY_MOVE.test(s));
}
function withdrawnAcceptance({ conversation, coachName, group }) {
  if (!coachSpokeLast({ conversation, coachName, group })) return null;
  const list = Array.isArray(conversation) ? conversation : [];
  let withdrawal = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || !String(m.text || '').trim()) continue;
    if (isCoachSender(m.sender, coachName)) {
      if (coachPullsTime(m.text)) withdrawal = m; // keep walking: the earliest pull-back wins
      continue;
    }
    // The lead's newest message: did it accept a time, and did the coach then pull it?
    const s = normName(m.sender);
    if (!s || s === 'unknown' || !withdrawal) return null;
    const text = String(m.text);
    if (!ACCEPTS_TIME.test(text) || !NAMES_TIME.test(text)) return null;
    return {
      accepted: text.replace(/\s+/g, ' ').trim().slice(0, 160),
      acceptedDay: String(m.day || '').trim(),
      withdrawnDay: String(withdrawal.day || '').trim(),
    };
  }
  return null;
}
/** Wording that tells the lead THEY let it slide - wrong when the coach pulled the time. */
const LEAD_DROPPED_IT = /\b(slip(s|ped|ping)? (down|through)|got buried|gets? buried|no stress|no pressure|no worries if|in case (it|this|my|one|any)|haven'?t heard|didn'?t hear|not heard back|circling back|bumping this|floating this|just checking (in|you)|things get busy|(inbox|inboxes) (get|gets|can get)|busy (time|week|period)|fell through the cracks|dropped off)\b/i;
function leadBlamingLine(draft) {
  const m = String(draft || '').match(LEAD_DROPPED_IT);
  return m ? m[0] : null;
}
function withdrawnRefusal(phrase, leadName, w) {
  const first = String(leadName || 'the lead').trim().split(/\s+/)[0];
  return `REJECTED - draft NOT set. It says "${phrase}", which tells ${first} they let this slide. They did not: ${first} ACCEPTED a time ("${w.accepted}") and the coach then pulled it. The ball is with the coach. Redraft owning the bump: "Hi ${first} -", a short sorry for moving the time they had already said yes to, then fresh times (propose_times) or the next step. No "slip down the inbox", no "no stress", no "in case", nothing that implies ${first} went quiet. Then call the tool again.`;
}

// Run one chat turn (which may involve several tool round-trips) to completion.
// Returns { ok, reply, draft, booked, messages, model }.
async function runWingguyChatTurn({ coach, profile = {}, conversation = [], messages = [], leadEmail, airtableBaseId = null, leadRecordId = null, profileBlock = '', convoBlock = '', campaignTemplate = null, systemPrefixBlocks = null, profileThin = false, deps = {} }) {
  const client = deps.client || getAnthropicClient();
  const getAvailability = deps.getAvailabilityForCoach || wingguyCalendar.getAvailabilityForCoach;
  const bookMeeting = deps.createBookingEvent || wingguyCalendar.createBookingEvent;
  const checkProposedTime = deps.checkProposedTime || wingguyCalendar.checkProposedTime;
  const getClashesForISO = deps.getClashesForISO || wingguyCalendar.getClashesForISO;
  const clashingSlots = deps.clashingSlots || wingguyCalendar.clashingSlots;
  const updateLeadEmails = deps.updateLeadEmails || wingguyLeads.updateLeadEmails;
  const createLead = deps.createLead || wingguyLeads.createLead;
  const deleteOfferHolds = deps.deleteOfferHolds || wingguyCalendar.deleteOfferHolds;
  const listEvents = deps.listEventsForCoach || wingguyCalendar.listEventsForCoach;
  // Mutable so update_lead_email can re-point the invite at a new primary within this turn.
  let currentLeadEmail = leadEmail;
  // Mutable so create_lead can make a record mid-turn and the SAME turn's update_lead_email / book_meeting
  // then act on it (create → set email → book, all in one go).
  let currentLeadRecordId = leadRecordId;
  // The coach's OWN hours when they saved some (wingguy_booking_hours), else the defaults.
  const prefs = await (deps.getBookingPrefsFor || getBookingPrefsFor)(coach.clientId);
  // Per-tenant greeting + sign-off house style (VARIABLE), with the exact sign-off decided in code
  // (CODE) from this thread's previous coach message. Identity comes STORE-FIRST from the tenant's
  // own variables (their setup-page sign-off), config voice prefs as fallback — see getVoiceIdentity.
  const vp = await getVoiceIdentity(coach.clientId, deps.getVariables);
  // Banned words (see loadBannedTerms). A word in the lead's own name, headline or company is
  // allowed through - banning "solutions" must not stop a message to someone at Acme Solutions.
  const bannedTerms = await loadBannedTerms(coach.clientId, deps.getVariables);
  // The client's own wording for the lines code writes under a time list (standard when unset).
  const ownLines = await loadFixedLines(coach.clientId, deps.getVariables);
  const bannedExempt = [profile.name, profile.headline, profile.company, profile.companyName].filter(Boolean).join('\n');
  let bannedRefusals = 0;
  const bannedWordCheck = (text, where) => {
    if (!bannedTerms.length || bannedRefusals >= MAX_BANNED_REFUSALS) return null;
    const hit = bannedWords.findBannedWord(text, bannedTerms, { exempt: bannedExempt });
    if (!hit) return null;
    bannedRefusals += 1;
    console.warn(`WINGGUY-BANNED-WORD-GUARD refused "${hit.found}"${where ? ` (${where})` : ''} for ${coach.clientId} → ${profile.name || 'lead'} [${bannedRefusals}/${MAX_BANNED_REFUSALS}]`);
    return { ok: false, error: bannedWords.bannedWordRefusal(hit, String(coach.clientName || 'the coach').trim().split(/\s+/)[0]) };
  };
  // Sign-off: a campaign's own sign-off (e.g. `\tks` = "Talk soon / I know a (Guy)") is the "full" form; the
  // trim-don't-re-add logic in chooseSignoff still applies on top (a thread where Guy already went plain stays
  // plain). `\frac` has no template signoff, so it uses the voice-prefs "(I know a) Guy" full form. Guy's call 2026-07-01.
  const campaignSignoff = campaignTemplate && campaignTemplate.signoff;
  const voice = { greetWithFirstName: vp.greetWithFirstName, signoff: chooseSignoff(conversation, coach.clientName, vp, campaignSignoff), name: vp.signoffName };

  // System prefix normally comes from the rules-source seam (routes pass it): config mode =
  // [voice, agent instructions] exactly as before; store mode = [rendered rulebook, agent
  // instructions]. The inline default keeps direct callers (the cloud test) working unchanged.
  // ONE diagnostic line per turn for the clock decision. This area has failed silently twice now -
  // first the read wired to a trigger that never fired (2026-09-17), then Wingguy still asking Helia
  // Singh for her city with the fix live - and the panel gives no way to see WHICH branch ran. Facts
  // only: lengths and yes/no. The page text itself is never logged.
  const clock = (() => {
    const line = leadClockLine(profile);
    const pt = String((profile && profile.pageText) || '');
    const ex = roleText(profile);
    const found = currentRoleLocation(ex);
    console.log('[Wingguy clock]',
      `lead="${(profile && profile.name) || '?'}"`,
      `record="${(profile && profile.location) || ''}"`,
      `pageText=${pt.length}ch`,
      // absent = an extension too old to send the field at all; 0ch = it looked and found nothing.
      // Telling those two apart is the difference between "reload the extension" and "my read is wrong".
      `experienceText=${(profile && profile.experienceText === undefined) ? 'absent' : `${String((profile && profile.experienceText) || '').length}ch`}`,
      `[${(profile && profile.experienceDiag) || 'no diag'}]`,
      `experienceHeading=${/^experience$/im.test(ex) ? 'yes' : 'NO'}`,
      `presentRole=${/\bpresent\b/i.test(ex) ? 'yes' : 'NO'}`,
      `roleLocation=${found ? JSON.stringify(found.location) : 'none'}`,
      // The record's job history, read server-side - the primary fallback from 2026-09-17.
      (() => { const r = recordRoleLocation(profile && profile.rawProfileData, (profile && profile.location) || ''); return `recordRole=${r ? `${JSON.stringify(r.location)}/${r.source}${r.endYear ? '@' + r.endYear : ''}` : (profile && profile.rawProfileData ? 'none' : 'no-raw')}`; })(),
      `branch=${/ON FILE/.test(line) ? 'record' : /JOB HISTORY on the record/.test(line) ? 'record-history' : /USE that as their clock/.test(line) ? 'page' : 'ask-guy'}`);
    return { line };
  })();

  // Who spoke last, from DATA (see coachSpokeLast above). Named in the context so the stage is not
  // guessed from an old yes further up the thread.
  const stallArgs = { conversation, coachName: coach.clientName, group: profile.group, lines: ownLines };
  const timesStall = unansweredTimesOffer(stallArgs);
  const ballWithLead = coachSpokeLast(stallArgs);
  const leadFirst = String(profile.name || 'the lead').trim().split(/\s+/)[0];
  // Accepted-then-pulled outranks "times offered, no answer": the coach's newest message may carry
  // fresh times, but the lead is not the one who went quiet (see withdrawnAcceptance).
  const withdrawn = withdrawnAcceptance(stallArgs);
  const stallLine = withdrawn
    ? `⚠ ${leadFirst} ACCEPTED A TIME AND THE COACH PULLED IT: ${leadFirst}'s newest message took a time ("${withdrawn.accepted}"${withdrawn.acceptedDay ? `, ${withdrawn.acceptedDay}` : ''}) and the coach then moved or cancelled it${withdrawn.withdrawnDay ? ` (${withdrawn.withdrawnDay})` : ''}. ${leadFirst} did nothing wrong and has NOT gone quiet - the ball is with the coach. When you sum up the thread for Guy, say exactly that (${leadFirst} accepted, the coach withdrew it), never "offered times, no reply". Any nudge OWNS the bump: "Hi ${leadFirst} -", a short sorry for moving a time they had already said yes to, then fresh times via propose_times. Never "slip down the inbox", "no stress", "in case", "haven't heard back" - those tell ${leadFirst} they dropped it. Never open "Great/Perfect/Thanks, ${leadFirst}".`
    : timesStall
    ? `⚠ TIMES ALREADY OFFERED, NO ANSWER: the newest message in the thread is the coach's own time offer${timesStall.day ? ` (${timesStall.day})` : ''}, and ${leadFirst} has not replied to it. Any yes from ${leadFirst} further up is OLD and was already answered by that offer - you are NOT replying to anything. Draft a RE-OFFER NUDGE (stage 6b): "Hi ${leadFirst} -", one warm line that makes coming back easy, then fresh times via propose_times. Never open "Great/Perfect/Thanks, ${leadFirst}".`
    : ballWithLead
      ? `NOTE: the newest message in the thread is the coach's own and ${leadFirst} has not answered it - there is nothing new to react to, so never open as a reply ("Great/Perfect/Thanks, ${leadFirst}").`
      : '';
  // An established connection the lead has never written on: the first message is a reconnect, not a
  // thanks-for-connecting (see establishedConnection). Named in the context, guarded on the draft.
  let established = establishedConnection({ conversation, coachName: coach.clientName, leadName: profile.name, group: profile.group, connectedAt: connectedDateOf(profile) });
  // Someone from a search of the coach's OWN connections is an existing connection by definition, even
  // when no connected date came through - never a "thanks for connecting" (review 29 Nov 2026).
  if (!established && profile._searchReason && !profile.group && !connectedDateOf(profile)
      && !leadHasSpoken(conversation, coach.clientName, profile.name)) {
    established = { days: null, date: null, fromSearch: true };
  }
  if (established) console.log(`[Wingguy] established connection: ${profile.name || 'lead'} connected ${established.date || 'earlier (from a search)'}${established.days != null ? ` (${established.days} days)` : ''}, never written - drafting a reconnect, not a thanks`);
  const fromSearch = !!profile._searchReason && !profile.group;
  const searchPhase = fromSearch ? searchThreadPhase({ conversation, coachName: coach.clientName, leadName: profile.name }) : null;
  const searchLine = fromSearch ? searchReasonLine({ reason: profile._searchReason, shareLink: profile._shareLink, leadName: profile.name, phase: searchPhase }) : '';
  if (searchLine) console.log(`[Wingguy] search reason for ${profile.name || 'lead'} (${searchPhase}): "${profile._searchReason}"${profile._shareLink ? (searchPhase === 'replied' ? ' (link only on a yes)' : ' (link held back)') : ''}`);
  const contextStallLine = [stallLine, establishedConnectionLine(established, profile.name), searchLine].filter(Boolean).join('\n\n');
  let shareLinkGuardFired = false; // the share link in a first message: refused once per turn
  let replyOpenerGuardFired = false; // refuses at most ONCE per turn, like the hook guard
  let withdrawnGuardFired = false; // same: once per turn
  let thanksGuardFired = false; // same: once per turn

  const system = [
    ...(systemPrefixBlocks || [
      { type: 'text', text: WINGGUY_VOICE },
      { type: 'text', text: WINGGUY_AGENT_INSTRUCTIONS, cache_control: { type: 'ephemeral', ttl: '1h' } },
    ]),
    { type: 'text', text: buildContext({ profileBlock, convoBlock, leadEmail, coachName: coach.clientName, leadName: profile.name, prefs, campaignTemplate, voice, onFile: !!leadRecordId, window: wingguyCalendar.offerWindowInfo(coach.timezone || coach.timeZone || 'Australia/Brisbane'), profileThin, clockLine: clock.line, stallLine: contextStallLine }) },
  ];

  // The panel resends the whole history each turn; previous turns' thinking blocks are bound to a
  // system prompt that no longer exists (see stripThinkingBlocks) and would 400 the request.
  const convo = stripThinkingBlocks(messages).map((m) => ({ role: m.role, content: m.content }));
  let currentDraft = null;
  let bookedEvent = null;
  let cvGuardFired = false; // the hook guard refuses at most ONCE per turn - a visible bad draft beats a stuck one
  // The "enrich contact" signal → passed back to the extension, which reads this lead's LinkedIn Contact
  // Info (email + phone — only the logged-in browser tab can see them) and patches any MISSING ones on
  // (updateLeadContact is fill-blanks-only, never clobbers). Set in exactly two places, never on an
  // ordinary turn: (a) create_lead makes a FRESH record — the create → enrich handshake; (b) Guy asks to
  // refresh an existing lead's details via refresh_contact_info. `manual` distinguishes the two so the
  // panel can speak up on "nothing to add" only when Guy explicitly asked. (Guy, 2026-07-08.)
  let enrichContact = null;
  let availTz = {}; // { yourTimezone, leadTimezone } captured from check_availability, used by propose_times
  // The lead's own booking link, from THEIR messages (data, not the model), and what reading it gave.
  const threadBookingLink = await detectLeadBookingLinkResolved(conversation, coach.clientName, { fetchImpl: deps.fetchImpl });
  let leadLinkState = null; // { url, ok, reason } once check_availability has read one
  // The coach's own clock line (see coachSlotLine above). coachTz in the same order the offer window
  // uses; the lead's zone from this turn's check_availability when it ran, else the record, else
  // unknown - never a silent Brisbane. A thread override passed to propose_times this turn wins.
  const coachTz = coach.timezone || coach.timeZone || 'Australia/Brisbane';
  let overrideTz = null;
  let timesListed = false; // propose_times wrote a list this turn - offeredTimes already carries both clocks
  // THE ONE LOCATION THE CLOCK MATHS USE. The record's Location when it pins a zone; else the city on
  // the record's job history (recordRoleLocation - the same fallback the model is TOLD about in
  // leadClockLine). Sam Trattles, 2026-10-09, fifth run: Location "Australia" (ambiguous), job history
  // "Greater Sydney Area". check_availability and the coach clock line were still fed "Australia", so
  // the slots were labelled on Guy's clock, the clock guard had no lead zone and stayed quiet, and the
  // model told Guy "11:00 am Brisbane - same clock for Sam, no offset" during Sydney daylight saving.
  // Code resolves it once here; the model only ever adds a thread override on top (propose_times).
  const leadClockLocation = (() => {
    const rec = String((profile && profile.location) || '').trim();
    if (resolveLeadTimezone(rec).detected) return rec;
    const fromHistory = recordRoleLocation(profile && profile.rawProfileData, rec);
    return fromHistory && fromHistory.location ? fromHistory.location : rec;
  })();
  const leadTzForLine = () => {
    if (overrideTz) return overrideTz;
    if (availTz.leadTzDetected !== undefined) return availTz.leadTzDetected ? (availTz.leadTimezone || null) : null;
    const r = resolveLeadTimezone(leadClockLocation);
    return r.detected ? r.timezone : null;
  };

  const runTool = async (name, input) => {
    if (name === 'check_availability') {
      const avail = await getAvailability(coach.clientId, leadClockLocation);
      availTz = { yourTimezone: avail.yourTimezone, leadTimezone: avail.leadTimezone, leadTzDetected: avail.leadTzDetected, leadTzCandidates: avail.leadTzCandidates, leadTzAssumedNote: avail.leadTzAssumedNote };
      // The shared pipeline (wingguyCalendar.filterAvailability) enforces ALL the offer rules in one
      // place — hours bounds, lunch hold, no past/too-soon days (includeSoon lifts notice only), the
      // daily meeting cap — and labels each slot exactly as it will read in the lead's timezone.
      const notBefore = /^\d{4}-\d{2}-\d{2}$/.test(String(input.notBefore || '')) ? String(input.notBefore) : '';
      let filtered = wingguyCalendar.filterAvailability(avail, prefs, { includeLunch: input.includeLunch, includeSoon: input.includeSoon, includeWeekends: input.includeWeekends, includeFarWeeks: input.includeFarWeeks || !!notBefore, weekdays: input.weekdays });
      if (notBefore) filtered = { ...filtered, days: filtered.days.filter((d) => String(d.date) >= notBefore), notBefore };
      // The lead sent their OWN booking link (Candace, 2026-09-15): read the slots their page shows
      // and keep only the times both can make. Booking still goes through book_meeting (Guy's invite).
      // The THREAD's link (data) wins over the one the model passes. The model retypes the address
      // and gets it wrong: Sam Trattles, 2026-10-09, fourth run - it passed ".../thepowertoach/..."
      // for ".../thepowertoask/...", the page 404'd, and the panel fell to the give-up path with a
      // correct link sitting in the thread the whole time. The model's link is used only when the
      // thread holds none.
      const linkUrl = String(threadBookingLink || input.leadBookingLink || '');
      if (input.leadBookingLink && threadBookingLink && String(input.leadBookingLink) !== threadBookingLink) {
        console.log(`WINGGUY-LEAD-LINK ${coach.clientId} → ${profile.name || 'lead'}: model passed ${input.leadBookingLink}, thread has ${threadBookingLink} - using the thread's`);
      }
      if (linkUrl) {
        const reader = deps.readBookingLink || leadBookingLink.readBookingLink;
        const lead = await reader(linkUrl, { timezone: avail.yourTimezone || 'Australia/Brisbane', rangeStart: notBefore || undefined });
        leadLinkState = { url: linkUrl, ok: !!lead.ok, reason: lead.reason || null };
        // One line per read so a "didn't resolve" in the panel can be traced in the server logs
        // (Sam Trattles, 2026-10-09: the second run gave nothing to go on).
        const source = threadBookingLink ? 'thread' : 'model';
        console.log(`WINGGUY-LEAD-LINK ${coach.clientId} → ${profile.name || 'lead'}: ${source} ${linkUrl} → ${lead.ok ? `ok (${lead.slots.length} lead slots)` : `FAILED: ${lead.reason}`}`);
        // "Calendly" / "TidyCal" / "booking" - from the reader when it says, else from the link itself.
        const label = leadBookingLink.providerLabel(lead.provider || leadBookingLink.parseBookingLink(linkUrl).provider);
        if (lead.ok) {
          const coachMins = prefs.meetingLengthMins || 30;
          filtered = leadBookingLink.intersectAvailability(filtered, lead, { meetingMins: coachMins });
          // Shorter slots on the lead's page (TidyCal 15-minute islands, Sam Trattles 2026-10-09): a
          // match means the lead is free at that START; Guy's invite keeps his usual length.
          const slotNote = filtered.leadSlotsShorter
            ? ` The lead's page offers ${filtered.leadSlotMins}-minute slots, shorter than Guy's usual ${coachMins} minutes: a slot below means the lead is free at that START time. book_meeting still sends Guy's usual length - the message after the booking gives the length ("I've put ${coachMins} minutes on it, happy to keep it to ${filtered.leadSlotMins} if that suits better").`
            : '';
          // TimeTrade never shows its meeting length (Steve Brossman, 2026-10-14): say the fit used Guy's.
          const lengthNote = lead.durationMins ? '' : ` Their ${label} page does not show a meeting length, so each start time on it was taken as free for Guy's usual ${coachMins} minutes.`;
          leadLinkState.leadSlotMins = filtered.leadSlotMins; // the ack guard below needs it on a same-turn booking
          // Each surviving slot carries "both": the slot on the lead's clock and the coach's own, from
          // code for that date (Sam Trattles, 2026-10-09 - the confirm question told Guy 11:00 am when
          // his own clock said 10:00). The model quotes it; the reply guard below writes it anyway.
          const leadTzNow = avail.leadTzDetected ? (avail.leadTimezone || null) : null;
          filtered = { ...filtered, days: filtered.days.map((d) => ({ ...d, freeSlots: d.freeSlots.map((s) => ({ ...s, both: coachSlotLine(s.time, avail.yourTimezone || coachTz, leadTzNow) })) })) };
          filtered.leadLink = { read: true, url: linkUrl, source, provider: label, owner: lead.ownerName, event: lead.eventName, eventChosen: lead.eventChosen || undefined, durationMins: lead.durationMins || null, leadSlots: lead.slots.length, leadSlotMins: filtered.leadSlotMins, coachMins, note: filtered.days.length ? `The days below are ONLY the times BOTH Guy and the lead are free.${slotNote}${lengthNote} Do not offer a list (propose_times will refuse) - pick ONE slot (lightest day, mid-morning first), tell Guy which and why, and on his yes call book_meeting. When you ask Guy to confirm, quote the slot's "both" value word for word - it gives his own clock for that date, worked out in code. Never tell Guy the clocks match unless "both" says so. The message that follows the booking ACKNOWLEDGES their ${label} link (propose_message checks for this): name the time you saw open on their link and say the invite has been SENT to ${currentLeadEmail || 'their email'} - never "booked, you'll see it in your calendar", Guy's invite is a request they accept. Shape: "I noticed Friday 11am was free on your calendar, and I'm free then too - so to make it easy, I've sent you a calendar invite for then. It's gone to ${currentLeadEmail || '<email>'}. Look forward to seeing you then."` : `No time in the window where both are free - tell Guy plainly and let him choose which side bends (lunch, an earlier day, a wider window), then run check_availability again with that. Do not promise the lead a booking through their ${label} page - Guy's own invite is the only booking door.` };
        } else {
          // The give-up path (Sam Trattles, 2026-10-09): an unreadable link means Guy's OWN times go
          // out in the normal list. The old note ("or suggest he books through the link by hand")
          // produced a draft promising "I'll grab a slot through your link now" and a booking Guy had
          // to make by hand on a page Wingguy cannot see. propose_message now refuses that wording.
          filtered.leadLink = { read: false, url: linkUrl, source, provider: label, reason: lead.reason, note: `The lead's ${label} link could not be read (${lead.reason}) - the slots below are Guy's only. Offer Guy's own times exactly as usual: call propose_times with slots from below (it writes the list and its timezone line). Tell Guy in chat, in one plain line, that the lead's ${label} link could not be read. NEVER write into the draft that Guy will book through their link or page - propose_message refuses that wording; Guy's own invite is the only booking door.` };
        }
      }
      return filtered;
    }
    if (name === 'propose_times') {
      // NO TIME LIST when the lead sent their own booking link (Candace, 2026-09-15). They handed over
      // a link to skip exactly this round trip, and the panel offered three of Guy's times anyway - two
      // inside her trip, none on her page. Code, not prose: a readable link means ONE slot from the
      // intersection, booked via book_meeting. An unreadable link falls open to the normal list.
      if (threadBookingLink && !leadLinkState) {
        return { ok: false, error: `STOPPED - the lead sent their own booking link (${threadBookingLink}). Call check_availability first: it reads that page and returns only the times BOTH are free. Then pick ONE slot and confirm it with Guy - no list.` };
      }
      if (leadLinkState && leadLinkState.ok) {
        return { ok: false, error: `STOPPED - the lead sent their own booking link (${leadLinkState.url}) and Wingguy read it, so a list of times is the wrong move. check_availability already returned only the times BOTH are free: pick ONE (lightest day, mid-morning first), tell Guy which and why, and on his yes call book_meeting. If that result had no days, say so and let Guy choose which side bends.` };
      }
      if (!meetingRaisedInThread(conversation, ownLines) && !coachAskedForTimes(messages)) {
        console.warn(`WINGGUY-NO-ASK-GUARD refused a time list for ${coach.clientId} → ${profile.name || 'lead'} (no call raised in the thread)`);
        return { ok: false, error: `STOPPED - nobody has raised a call in this thread yet, so NO time list was built and the draft was NOT touched. ${leadFirst} said yes to the network (or replied warmly), not to a meeting - offering times now books them into something they never agreed to. Draft the warm reply instead with propose_message (stage 3): react to what they actually said, then end on the meeting ask from the campaign template, e.g. "Would you be up for a quick Zoom in the next couple of weeks to talk about potential two-way collaboration?" Tell Guy in one line that you asked first rather than sending times, and that if he wants to offer times anyway he only has to say so.` };
      }
      {
        const wrongWay = wrongWayGreeting(unescapeModelNewlines(input && input.intro), coach.clientName, profile.name);
        if (wrongWay) {
          console.warn(`WINGGUY-DIRECTION-GUARD refused "${wrongWay}" (times intro) for ${coach.clientId} → ${profile.name || 'lead'}`);
          return { ok: false, error: wrongWayRefusal(wrongWay, coach.clientName, profile.name) };
        }
        const replyLine = ballWithLead && !replyOpenerGuardFired ? replyStyleOpener(unescapeModelNewlines(input && input.intro), profile.name) : null;
        if (replyLine) {
          replyOpenerGuardFired = true;
          console.warn(`WINGGUY-STALL-GUARD refused "${replyLine}" (times intro) for ${coach.clientId} → ${profile.name || 'lead'}`);
          return { ok: false, error: replyOpenerRefusal(replyLine, profile.name, timesStall, withdrawn) };
        }
        const blame = withdrawn && !withdrawnGuardFired ? leadBlamingLine(unescapeModelNewlines(input && input.intro)) : null;
        if (blame) {
          withdrawnGuardFired = true;
          console.warn(`WINGGUY-WITHDRAWN-GUARD refused "${blame}" (times intro) for ${coach.clientId} → ${profile.name || 'lead'}`);
          return { ok: false, error: withdrawnRefusal(blame, profile.name, withdrawn) };
        }
        const banned = bannedWordCheck(`${unescapeModelNewlines(input && input.intro)}\n${unescapeModelNewlines(input && input.laterLine)}\n${unescapeModelNewlines(input && input.outro)}`, 'times intro');
        if (banned) return banned;
      }
      // CODE-OWNED time list: enforce order + Guy's hours + soft lunch-skip + lead-timezone formatting,
      // so none of those depend on the model getting it right.
      // BOTH clocks come from the RECORD when check_availability did not run in THIS turn (Dean /
      // Reena, 2026-09-21). availTz is per chat turn: the panel called check_availability in one turn
      // and propose_times in the next, so both sides fell through to the Brisbane default - a Sydney
      // coach offered a "Greater Perth Area" lead three times marked "(all times are Brisbane time)".
      // Right numbers for him only because Sydney and Brisbane read the same until 4 Oct; after that
      // every offered time would have been an hour out. So: coach clock from his client record (same
      // order as the offer window above), lead clock from their resolved location - Brisbane is the
      // last resort, never the first.
      const tz = availTz.yourTimezone || coach.timezone || coach.timeZone || 'Australia/Brisbane';
      const upfrontLoc = leadClockLocation;
      const upfront = availTz.leadTzDetected !== undefined
        ? { detected: !!availTz.leadTzDetected, candidates: availTz.leadTzCandidates || [], timezone: availTz.leadTimezone || null }
        : resolveLeadTimezone(upfrontLoc);
      let leadTz = availTz.leadTimezone || (upfront.detected && upfront.timezone) || tz;
      // Thread-level override: where the lead will BE beats where they live (Sam-in-NZ, 2026-07-15 —
      // a Sydney lead travelling in NZ on the meeting day must see NZ times, not "(Sydney time)").
      // Only the model can know this (it read the thread), so it passes the zone; we validate it and
      // silently keep the profile-derived zone if the string isn't a real IANA timezone.
      if (input.leadTimezoneOverride) {
        try {
          new Intl.DateTimeFormat('en-AU', { timeZone: String(input.leadTimezoneOverride) });
          leadTz = String(input.leadTimezoneOverride);
          overrideTz = leadTz; // the coach's clock line (coachClockReply) follows the same zone the draft used
        } catch (_) { /* invalid zone — profile-derived stands */ }
      }
      // HARD STOP when the lead's clock is unknown (Guy, 2026-09-02 — twice in a week a time list
      // went out on a guessed clock: Paul, then Dimitri). The warning under the draft was not enough;
      // the draft simply got sent. So: no recognised location and no explicit override → NO time
      // list and NO draft. The override is the one door: the thread named a place, Guy named a
      // place, or Guy said in so many words to use his own clock.
      const overrideOk = !!(input.leadTimezoneOverride && leadTz === String(input.leadTimezoneOverride));
      if (!upfront.detected && !overrideOk) {
        const why = (upfront.candidates && upfront.candidates.length)
          ? `their location "${upfrontLoc}" is AMBIGUOUS — ${upfront.candidates.map((c) => `${c.place} (${c.timezone})`).join(' or ')}`
          : (upfrontLoc ? `their location "${upfrontLoc}" can't be mapped to a timezone` : 'no location is on file for them');
        return {
          ok: false,
          error: `STOPPED — ${profile.name || 'this lead'}'s timezone is UNKNOWN (${why}). No time list was built and the draft was NOT touched. Do NOT write times into a draft yourself, and do not pick a clock for them. In order: (1) re-read the thread — if they named where they are or will be, call propose_times again with leadTimezoneOverride set to that IANA zone and tell Guy you took it from the thread; (2) otherwise ask Guy where they're based (for an introduction, suggest asking the person who introduced them) and, when he answers, call again with leadTimezoneOverride for that place and ask him to put the location on their record in the Portal so it sticks; (3) only if Guy explicitly says to use his own clock, call again with leadTimezoneOverride="${tz}".${jobLocationOffer(profile)}`,
        };
      }
      const len = prefs.meetingLengthMins || 30;
      const dropped = [];
      const kept = [];
      const nowMs = Date.now();
      const earliestDate = earliestOfferDate(tz, prefs, input.includeSoon);
      // OPTIONAL SECOND LIST (Guy, 12 Dec 2026 - Nathan Turner): "three times before Christmas, then
      // two for the new year under their own line". The list is code-built, so an instruction alone
      // merged all five into one sorted block. Later slots go through exactly the same filters and
      // calendar check; they are only split off at render time.
      const laterSet = new Set(Array.isArray(input.laterSlotTimes) ? input.laterSlotTimes.map(String) : []);
      const allSlotTimes = [...(Array.isArray(input.slotTimes) ? input.slotTimes : []), ...laterSet];
      for (const iso of allSlotTimes) {
        if (isNaN(Date.parse(iso))) { dropped.push({ iso, why: 'invalid' }); continue; }
        if (Date.parse(iso) <= nowMs) { dropped.push({ iso, why: 'already in the past' }); continue; }
        if (dateStrInTz(iso, tz) < earliestDate) { dropped.push({ iso, why: 'too soon - Guy gives at least one clear day\'s notice (set includeSoon only if he explicitly asked for today/tomorrow)' }); continue; }
        if (!input.includeWeekends && prefs.excludeWeekends && wingguyCalendar.isWeekendInTz(iso, tz)) { dropped.push({ iso, why: 'weekend - weekdays only unless Guy explicitly asks' }); continue; }
        const hoursProblem = wingguyCalendar.bookingHoursProblem(iso, tz, prefs);
        if (hoursProblem) { dropped.push({ iso, why: hoursProblem }); continue; }
        if (!input.includeLunch && inLunch(iso, tz, prefs, len)) { dropped.push({ iso, why: 'lunch hold' }); continue; }
        kept.push(iso);
      }
      // THE CALENDAR BACKSTOP (Guy, 2026-09-17 — Tammie Lee). Every filter above is arithmetic on the
      // ISO itself: hours, lunch, weekend, notice, past. None of them opens the diary. So a time the
      // model invented to match what the lead had asked for ("Friday PM suits me") sailed through and
      // was rendered into the draft as a real offer, on a day Guy was blocked out all day. Slots are
      // supposed to come from check_availability, which never returns a busy time — but "supposed to"
      // is an instruction, and this is the surface where an instruction becomes a message Guy sends.
      // Anything the calendar says is taken is dropped here with the clash named, so the model can
      // see it picked a time that does not exist and choose again.
      let clashMap = new Map();
      try {
        clashMap = await clashingSlots(coach.clientId, kept, len);
      } catch (e) {
        // A calendar read that FAILS must not silently become "no clashes" — that is the same hole
        // wearing a different hat. Refuse the list and say why.
        return { ok: false, error: `STOPPED — couldn't read your calendar to check those times are still free (${e.message}). No time list was built and the draft was NOT touched. Tell Guy the calendar read failed and try again; do not write times into a draft yourself.` };
      }
      // A clash is not the same kind of problem as a lunch hold, so it doesn't get the same
      // treatment. Hours and lunch drop ONE slot from a list that was otherwise real. A clash means
      // that slot was never on offer at all — the model either invented it or is working from a
      // check_availability result that has gone stale — so quietly dropping it would send Guy a
      // thinner list built on the same bad picking. The whole list goes back.
      if (clashMap.size) {
        const busy = [...clashMap.entries()]
          .sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]))
          .map(([iso, c]) => `${fmtSlot(iso, tz)} — ${c.map((x) => `${x.summary} (${x.display})`).join('; ')}`);
        return {
          ok: false,
          error: `STOPPED — Guy is NOT free at ${clashMap.size === 1 ? 'one of those times' : `${clashMap.size} of those times`}, so NO time list was built and the draft was NOT touched:\n${busy.map((b) => `- ${b}`).join('\n')}\nThese are his times, not the lead's. This happens when a slot didn't come from check_availability — never write a time into a draft because the lead suggested it or because it sounds free. Call check_availability NOW, pick slots by their "label" from what it actually returns, and call propose_times again. If the lead asked for a specific day and that day has nothing, say so plainly in the intro and offer the days he does have.`,
          dropped,
        };
      }
      const ordered = [...new Set(kept)].sort((a, b) => Date.parse(a) - Date.parse(b)); // earliest-first, deduped
      if (!ordered.length) {
        return { ok: false, error: 'None of those slots are valid (all outside your hours / in lunch). Pick different slots from check_availability.', dropped };
      }
      // ONE timezone line under the list saying whose time it is — ALWAYS, even when the clocks
      // match (Guy's call, 2026-07-15: the lead doesn't know Guy's timezone, so the reassurance
      // always earns its place; upgraded from differ-only after the 2026-07-13 Marianne mis-read).
      // One line, not a tag on every slot. leadTz falls back to Guy's tz when unknown, which
      // matches the rulebook's "can't work out the lead's clock → coach's clock" fallback.
      // Real clocks, not names (Farhad, 2026-09-03): Sydney vs Brisbane only differ in daylight
      // saving. "Both clocks" in offeredTimes / leadBase only when at least one offered slot
      // actually reads differently on the two sides.
      const tzDiffer = ordered.some((iso) => wingguyCalendar.clockGapMins(iso, tz, leadTz) !== 0);
      const firstGroup = ordered.filter((iso) => !laterSet.has(iso));
      const laterGroup = ordered.filter((iso) => laterSet.has(iso));
      const listOf = (isos) => isos.map((iso) => `- ${fmtSlot(iso, leadTz)}`).join('\n');
      // Two lists only when both have something in them - a lone later group is just the list.
      const laterLine = unescapeModelNewlines(input.laterLine).trim() || 'Or if later suits better:';
      const bullets = (firstGroup.length && laterGroup.length
        ? `${listOf(firstGroup)}\n\n${laterLine}\n\n${listOf(laterGroup)}`
        : listOf(ordered))
        + `\n\n${fixedLines.renderFixedLine('times_zone_line', ownLines, { city: tzCity(leadTz) })}`;
      // CODE-OWNED connecting line above the list (Guy, 2026-07-15 — drafts kept jumping from the
      // intro straight into bare dates; rulebook prose couldn't fix it because the model never
      // writes the list). If the model already ended its intro with its own "do these work"-style
      // question, strip that line so the draft doesn't ask twice.
      const CONNECTING_LINE = fixedLines.renderFixedLine('times_question_line', ownLines);
      let intro = unescapeModelNewlines(input.intro).trim();
      {
        const lines = intro.split('\n');
        const last = (lines[lines.length - 1] || '').trim();
        if (/(work for you|suit you|works for you|any of (these|the following))/i.test(last) && /[?:]\s*$/.test(last)) {
          lines.pop();
          intro = lines.join('\n').trim();
        }
      }
      intro = intro ? `${intro}\n\n${CONNECTING_LINE}` : CONNECTING_LINE;
      let outro = unescapeModelNewlines(input.outro).trim();
      // Code owns the sign-off on a times message (the model composes intro/outro but often omits it, or
      // adds the wrong variant). Strip any trailing sign-off line the model tacked on, then append the
      // tenant's chosen sign-off (chooseSignoff already decided tagline vs plain).
      if (voice && voice.name) {
        const esc = voice.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const parts = outro.split('\n');
        while (parts.length) {
          const last = parts[parts.length - 1].trim();
          if (last === '' || (last.length <= 18 && new RegExp('\\b' + esc + '\\b', 'i').test(last))) { parts.pop(); continue; }
          break;
        }
        outro = parts.join('\n').trim();
      }
      outro = withInviteLine(outro, currentLeadEmail, ownLines);
      currentDraft = [intro, bullets, outro].filter(Boolean).join('\n\n') + (voice && voice.signoff ? `\n\n${voice.signoff}` : '');
      // Echo back the EXACT lines written into the draft so the model's chat summary to Guy is grounded in
      // what was actually rendered — not re-derived from memory (which is how the summary said "Wed 8 July"
      // while the draft said "Thu 9 July", 2026-07-02). The agent must quote these, not restate dates itself.
      // Both sides when the timezones differ, so Guy's chat summary shows HIS clock too — lead-tz-only
      // echoes had Guy himself reading "12:00 pm" (Perth) as his own Brisbane time.
      const offeredTimes = ordered.map((iso) => tzDiffer
        ? `${fmtSlot(iso, leadTz)} ${tzCity(leadTz)} (${fmtSlot(iso, tz)} ${tzCity(tz)})`
        : fmtSlot(iso, leadTz));
      // Beyond-next-week BACKSTOP (2026-07-10, the Vikas mis-offer: fallback days written up as
      // "next week"): code tells the model exactly which offered times fall past the near window,
      // so neither the draft nor the chat summary can honestly call them "this week"/"next week".
      const farStart = wingguyCalendar.firstFarWeekDate(tz);
      const beyondNextWeek = ordered.filter((iso) => dateStrInTz(iso, tz) >= farStart).map((iso) => fmtSlot(iso, leadTz));
      // leadBase: where the lead is based + which timezone the draft used, ALWAYS present (Guy's
      // "can Wingguy always say where the recipient is based?", 2026-07-13). The dangerous case is
      // the SILENT fallback — location missing/unrecognised means the times quietly assume Guy's
      // own timezone, so that variant is a warning the agent must relay, not bury.
      const leadLoc = String(profile.location || '').trim();
      const fromAvail = availTz.leadTzDetected !== undefined;
      const profileResolved = fromAvail ? null : resolveLeadTimezone(leadLoc);
      const profileTzKnown = fromAvail ? availTz.leadTzDetected : profileResolved.detected;
      const tzCandidates = (fromAvail ? availTz.leadTzCandidates : profileResolved.candidates) || [];
      const tzAssumedNote = fromAvail ? availTz.leadTzAssumedNote : profileResolved.assumedNote;
      // Report the zone the times were ACTUALLY rendered in. This used to be derived from
      // profile.location alone, so a thread override drafted (say) Melbourne times while telling Guy
      // it had assumed Brisbane — confident and wrong in the same breath (2026-08-27).
      const overrode = leadTz !== (availTz.leadTimezone || tz);
      const leadBase = overrode
        ? `Lead's record says ${leadLoc ? `"${leadLoc}"` : 'nothing about where they are'}, but the THREAD puts them in ${tzCity(leadTz)} — the draft is written in ${tzCity(leadTz)} time. Tell Guy you took that from the conversation rather than the record, quote the line you took it from, and ask whether to save it to their record (wingguy_update_lead) so every future draft gets it right. Do NOT save it yourself off an inference — that is Guy's call.`
        : profileTzKnown
          ? `Lead is based in ${leadLoc} — ${tzDiffer ? `draft times are ${tzCity(leadTz)} time (both clocks shown in offeredTimes)` : `same clock as Guy on every offered date — no daylight-saving gap, so show ONE time and never add an hour (the draft's "${fixedLines.renderFixedLine('times_zone_line', ownLines, { city: tzCity(leadTz) })}" line covers it)`}. Tell Guy where the lead is based when you present the draft.${tzAssumedNote ? ` Note: ${tzAssumedNote}.` : ''}`
          : tzCandidates.length
            ? `⚠ Lead's location "${leadLoc}" is AMBIGUOUS — could be ${tzCandidates.map((c) => `${c.place} (${c.timezone})`).join(' or ')} — so the draft ASSUMES Guy's own timezone (${tzCity(tz)}). Do NOT send it like that: check the thread for a clue to which one, otherwise ask Guy WHICH place it is, get it saved to the record (wingguy_update_lead), then redo the times.`
            : `⚠ Lead's location is ${leadLoc ? `"${leadLoc}", which I can't map to a timezone` : 'missing from the record'} — the draft ASSUMES Guy's own timezone (${tzCity(tz)}). BEFORE you tell Guy that, re-read the thread: if the lead named a place they are in or near (a city, a suburb, "when you're in Melbourne"), call propose_times AGAIN with leadTimezoneOverride set to that zone — the conversation beats a vague record. Only if the thread says nothing about where they are, say this to Guy plainly and ask him to confirm where the lead is based before sending.`;
      // THREAD-POISON GUARD (Shira, 2026-08-27): a junk location once made Wingguy tell a Melbourne
      // lead "9am your time (Bunbury) … which is 11am for me". The record was fixed, but that wrong
      // conversion now sits in the thread IN GUY'S OWN VOICE — and the next draft harmonised with it
      // (kept the +2h maths, swapped the label to Melbourne: an impossible sentence). Earlier thread
      // messages are HISTORY, not facts; the tool result above is the only source of time truth.
      const poisonGuard = ' OVERRIDES THE THREAD: if any earlier message in this conversation states a different location or a different time conversion for this lead — even one Guy himself sent (a wrong city in brackets, a wrong "which is Xpm for me") — that message was WRONG. Never repeat it, never blend the draft with its arithmetic, and never average the two. Use ONLY the times in this tool result, and tell Guy plainly that the earlier message mis-stated the lead\'s timezone so he can clear it up with the lead.';
      // NO automatic holds (Guy's call, 2026-07-06 — the auto-hold experiment shipped and was pulled
      // the same afternoon: 8 HOLD blocks incl. duplicates piled up within half an hour and made the
      // diary unreadable). Guy places "HOLD: <lead name>" events MANUALLY when a promise is worth
      // protecting; book_meeting still respects and clears them (see below).
      timesListed = true;
      return {
        ok: true, offered: ordered.length, offeredTimes, leadBase: leadBase + poisonGuard, dropped,
        ...(beyondNextWeek.length ? { beyondNextWeek, warning: `These offered times fall BEYOND next week (fallback weeks): ${beyondNextWeek.join('; ')}. Never describe them as "this week" or "next week" in the draft or to Guy, and only offer them because nearer days couldn't fill the options — say that plainly.` } : {}),
      };
    }
    if (name === 'check_time') {
      const r = await checkProposedTime(coach.clientId, {
        date: input.date,
        time: input.time,
        side: input.side || 'coach',
        leadLocation: profile.location || '',
        durationMins: input.durationMins,
      });
      if (!r.ok) return r;
      // Soft, overridable flags (bounds + lunch are Guy's prefs, not hard rules) — surfaced so the
      // agent can warn, NOT to block.
      const tz = r.yourTimezone || 'Australia/Brisbane';
      const hoursProblem = wingguyCalendar.bookingHoursProblem(r.startISO, tz, prefs);
      const withinHours = !hoursProblem;
      const hitsLunch = inLunch(r.startISO, tz, prefs, r.durationMins);
      // CODE-OWNED clock facts (Shira, 2026-08-27): display/leadDisplay alone didn't stop the model
      // writing its own conversion in prose — it echoed a wrong "+2h" from an earlier thread message
      // even though both strings here said the clocks matched. So the result now states the
      // relationship in words and forbids model arithmetic outright.
      // The "clocks are IDENTICAL" claim is only honest when the lead's timezone was actually
      // DETECTED — with no recognised location the fallback made both displays match and this rule
      // then insisted a Hong Kong lead shared Guy's clock (Pedro, 2026-08-28).
      const sameClock = r.display === r.leadDisplay;
      const whichAsk = (r.leadTzCandidates && r.leadTzCandidates.length)
        ? { where: `"${profile.location}" is AMBIGUOUS (could be ${r.leadTzCandidates.map((c) => `${c.place} (${c.timezone})`).join(' or ')})`, ask: 'WHICH place it is' }
        : { where: profile.location ? `"${profile.location}", which can't be mapped to a timezone` : 'empty', ask: 'where the lead is based' };
      const clockRule = (!r.leadTzDetected
        ? `⚠ The lead's timezone is UNKNOWN — their record's location is ${whichAsk.where} — so ONLY the Guy-side time is real: ${r.display} (${tzCity(r.yourTimezone)}). Do NOT claim the clocks match and do NOT write any lead-side time. Ask Guy ${whichAsk.ask} (if the thread already names a place, say so), get the location saved to the lead's record, then re-run check_time.${jobLocationOffer(profile)}`
        : sameClock
          ? `${r.display} for Guy IS the same wall-clock time for the lead — their clocks are IDENTICAL right now. Any draft or chat line must show ONE time, the same for both sides.`
          : `${r.display} for Guy = ${r.leadDisplay} for the lead (${tzCity(r.leadTimezone)}). Quote these exact strings.`)
        + (r.leadTzDetected && r.leadTzAssumedNote ? ` Note: ${r.leadTzAssumedNote} — relay that to Guy.` : '')
        + ' NEVER derive a timezone conversion yourself. If any earlier message in this thread states a different conversion for this lead — even one Guy himself sent — that message was WRONG: use only these code-computed times, and tell Guy plainly the earlier message mis-stated the lead\'s timezone.';
      return {
        ok: true,
        startISO: r.startISO,
        durationMins: r.durationMins,
        display: r.display,
        leadDisplay: r.leadTzDetected ? r.leadDisplay : 'UNKNOWN (lead timezone not detected — see clockRule)',
        clockRule,
        free: r.clashes.length === 0,
        clashes: r.clashes,
        withinHours,
        hitsLunch,
      };
    }
    if (name === 'list_events') {
      // Read-only diary (Meagan Smith, 2026-10-19: "have I already met her?" got "I can't search past
      // diary entries" - the panel simply had no tool for it). Same provider seam as the connector's
      // wingguy_list_events; the person match is done here, in code, so the model never eyeballs a
      // long list for a name.
      const r = await listEvents(coach.clientId, { range: input.range, date: input.date, endDate: input.end_date || input.date });
      return summariseEventsForPanel(r, { leadName: profile.name, leadEmail: currentLeadEmail, person: input.person });
    }
    if (name === 'create_lead') {
      // GROUP threads (2026-09-02): creating a DIFFERENT participant must not inherit the person-in-
      // view's URL or location — that would stamp Dimitri's link onto Ann's record. The page values
      // are only a fallback when the name being created IS the person in view.
      const inFirst = String((input && input.firstName) || '').trim().split(/\s+/)[0].toLowerCase();
      const profFirst = String(profile.name || '').trim().split(/\s+/)[0].toLowerCase();
      const sameAsProfile = !inFirst || !profFirst || inFirst === profFirst;
      const leadUrl = (input && input.linkedinUrl) || (sameAsProfile ? profile.profileUrl : '') || '';
      const r = await createLead(airtableBaseId, {
        firstName: (input && input.firstName) || profile.firstName || '',
        lastName: (input && input.lastName) || (sameAsProfile ? profile.lastName : '') || '',
        linkedinUrl: leadUrl,
        email: (input && input.email) || '',
        location: (input && input.location) || (sameAsProfile ? profile.location : '') || '',
        introducedBy: (input && input.introducedBy) || '',
        notes: (input && input.notes) || '',
        connected: !!(input && input.connected === true),
        ownEmails: coachOwnEmails(coach),
      });
      // Whether we created the record or matched an existing one, this turn's later tools
      // (update_lead_email / book_meeting) should now act on it.
      if (r && r.ok && r.leadRecordId) {
        currentLeadRecordId = r.leadRecordId;
        const createdEmail = r.fields && r.fields['Email'];
        if (createdEmail && !currentLeadEmail) currentLeadEmail = createdEmail;
      }
      // PENDING-MEETING RESOLUTION: a recording made BEFORE this person was a lead is parked with
      // their email (recall_meetings.pending_leads). Attach any that were waiting, and tell the
      // agent so it can mention it. Non-fatal — never fails the create.
      if (r && r.ok && r.leadRecordId) {
        const em = String(((r.fields && r.fields['Email']) || (input && input.email)) || '').trim().toLowerCase();
        if (em) {
          try {
            const { resolvePendingLeadByEmail } = require('./recallWebhookDb');
            const pr = await resolvePendingLeadByEmail({ email: em, airtableLeadId: r.leadRecordId, coachClientId: coach.clientId, source: 'lead-created' });
            if (pr.linked && pr.linked.length) {
              r.waitingMeetingsAttached = pr.linked.length;
              r.note = `${pr.linked.length} earlier meeting transcript(s) were waiting on ${em} and are now attached to this lead — worth mentioning to Guy.`;
            }
          } catch (_) { /* linkage is a bonus, not part of the create contract */ }
        }
      }
      // ONLY on a fresh create (not an existing match) with a profile to read: flag the extension to
      // pull the lead's LinkedIn Contact Info and patch email/phone onto the new record.
      if (r && r.ok && r.created && r.leadRecordId && /\/in\//i.test(leadUrl)) {
        enrichContact = { leadRecordId: r.leadRecordId, profileUrl: leadUrl, manual: false };
      }
      // PROFILE WRITE-BACK AT BIRTH (Guy, 2026-08-29): the scrape in `profile` is the richest view
      // of this person we may ever get without Linked Helper — persist it onto the brand-new record
      // now (About/headline/JSON, fill-blanks vs what createLead just wrote) and score on the spot
      // when the material clears the bar, so a referred lead is born enriched + scored instead of
      // waiting for the next /wg visit. Fresh creates only: for an existing match we don't hold the
      // record's fields here, and the route-level hook covers them on the next matched turn.
      // Fire-and-forget — the create's reply never waits on it and a failure is non-fatal.
      if (r && r.ok && r.created && r.leadRecordId && (profile.about || profile.headline)) {
        const enrichScrape = deps.enrichLeadFromScrape || wingguyLeads.enrichLeadFromScrape;
        const scoreInstant = deps.scoreLeadInstant || wingguyLeads.scoreLeadInstant;
        enrichScrape(airtableBaseId, r.leadRecordId, profile, r.fields || {})
          .then((er) => (er && er.scoreNow ? scoreInstant(coach.clientId, r.leadRecordId) : null))
          .catch(() => { /* enrichment is a bonus, not part of the create contract */ });
      }
      return r;
    }
    if (name === 'refresh_contact_info') {
      // Guy asked to grab an EXISTING lead's contact details from LinkedIn. Same enrich signal as a
      // create, pointed at the lead already in context. Fill-blanks-only on the extension side, so it
      // never overwrites an email/phone already on the record.
      if (!currentLeadRecordId) {
        return { ok: false, error: "This lead isn't in the CRM yet — use create_lead first (a fresh create pulls their contact info automatically)." };
      }
      const url = profile.profileUrl || '';
      if (!/\/in\//i.test(url)) {
        return { ok: false, error: "No LinkedIn profile URL is in view for this lead, so their contact info can't be read." };
      }
      enrichContact = { leadRecordId: currentLeadRecordId, profileUrl: url, manual: true };
      // The actual read happens in Guy's BROWSER after this reply is shown, so you do NOT yet know the
      // outcome. Tell Guy you're pulling their details from LinkedIn NOW and that the panel will confirm
      // what actually landed (or that nothing was found). Do NOT say you've filed/added anything yet.
      return { ok: true, status: 'in_progress', note: "Enrichment started in Guy's browser. You do NOT yet know if anything was found — the panel posts the real result in a moment. Reply that you're pulling their contact details from LinkedIn now and the panel will confirm what got added; do NOT claim any email/phone has been filed." };
    }
    if (name === 'update_lead_email') {
      const primaryEmail = String((input && input.primaryEmail) || '').trim();
      const otherEmails = Array.isArray(input && input.otherEmails) ? input.otherEmails : [];
      if (!primaryEmail && !otherEmails.length) {
        return { ok: false, error: 'Nothing to update — pass primaryEmail and/or otherEmails.' };
      }
      const r = await updateLeadEmails(airtableBaseId, currentLeadRecordId, { setPrimary: primaryEmail, addOthers: otherEmails, ownEmails: coachOwnEmails(coach), confirmOddShape: !!(input && input.confirmOddShape) });
      // If the primary changed, the calendar invite should now go to the new address (this turn onward).
      if (r && r.ok && r.changed && r.primaryEmail) currentLeadEmail = r.primaryEmail;
      return r;
    }
    if (name === 'book_meeting') {
      if (!currentLeadEmail) return { ok: false, error: 'No lead email on file — ask Guy to add the lead\'s email before booking.' };
      // The shared guard (wingguyCalendar.bookMeetingGuarded) owns the no-accidental-double-book rule,
      // the manual-HOLD semantics (own hold = reservation, another lead's = clash), and clearing the
      // lead's holds after a successful booking.
      const result = await wingguyCalendar.bookMeetingGuarded(coach, {
        startISO: input.startISO,
        durationMins: input.durationMins,
        leadEmail: currentLeadEmail,
        leadName: profile.name || '',
        leadLinkedIn: profile.profileUrl || '',
        confirmDoubleBook: input.confirmDoubleBook,
        confirmEmail: !!input.confirmEmail,
        meetingLink: (input.meetingLink && String(input.meetingLink).trim()) || undefined,
      }, { getClashesForISO, createBookingEvent: bookMeeting, deleteOfferHolds });
      if (!result.ok) return result;
      // WHEN, on both clocks, from code for the meeting's own date (the MCP door's WHEN line, 2026-10-05,
      // brought to the panel after Sam Trattles 2026-10-09). The reply guard at the end of the turn
      // writes this line to Guy whatever the model says; "when" here lets the model say it first.
      const when = coachSlotLine(result.start || input.startISO, coachTz, leadTzForLine());
      bookedEvent = { ...result, when };
      return { ...result, when, note: 'Tell Guy the booking as WHEN reads, word for word - it was worked out in code for that date on both clocks. Never convert a time yourself, and never say the clocks match unless WHEN says so.' };
    }
    if (name === 'hold_time') {
      // A hold ON REQUEST (2026-12-05) - see holdTimeGuarded in wingguyCalendar.js. Needs no email.
      const who = String(profile.name || '').trim();
      if (!who) return { ok: false, error: 'No lead name on this thread - a hold is titled with the lead\'s name.' };
      if (input && input.action === 'release') {
        const r = await deleteOfferHolds(coach, { leadName: who });
        if (r.error) return { ok: false, error: `Nothing changed - the diary could not be read to find ${who}'s hold (${r.error}).` };
        return { ok: true, released: r.removed || 0, note: r.removed ? `Hold for ${who} removed - that time is free again. Nobody was emailed.` : `No hold for ${who} was found - nothing to release.` };
      }
      if (!input || !input.startISO) return { ok: false, error: 'startISO is required to hold a time - take it from check_time or check_availability.' };
      const holdTime = deps.holdTimeGuarded || wingguyCalendar.holdTimeGuarded;
      const r = await holdTime(coach, { startISO: input.startISO, durationMins: input.durationMins, leadName: who, confirmDoubleBook: !!input.confirmDoubleBook }, { getClashesForISO });
      if (!r.ok) return { ...r, error: `NOT held. ${r.error}` };
      const when = coachSlotLine(r.start, coachTz, leadTzForLine());
      return {
        ok: true, held: r.title, when, durationMins: r.durationMins, replacedEarlierHold: r.replaced > 0,
        ...(r.earlierLeft > 0 ? { warning: `An earlier hold for ${who} could not be removed - tell Guy so he can delete it from his diary.` } : {}),
        note: `It is a HOLD in Guy's diary, not an invite - nothing was sent to ${who} and nobody was emailed. Tell Guy the time as WHEN reads, word for word. ${currentLeadEmail ? 'There is an email on file, so the real invite can go whenever Guy says to book it.' : `There is no email for ${who} yet - when one arrives, file it with update_lead_email and book_meeting this same time.`} Booking clears the hold by itself. Any message to ${who} must NOT say an invite has been sent.`,
      };
    }
    if (name === 'propose_message') {
      const draft = unescapeModelNewlines(input && input.message).trim();
      {
        const banned = bannedWordCheck(draft, '');
        if (banned) return banned;
      }
      // NEVER PROMISE TO BOOK THROUGH THE LEAD'S LINK (Sam Trattles, 2026-10-09). He sent a TidyCal
      // link the reader could not handle yet; the panel drafted "I'll grab a slot through your link
      // now" and left Guy booking by hand on a page Wingguy cannot see. Guy never books through a
      // lead's page - his own invite is the one booking door. So while the thread holds a lead's
      // booking link, a draft that promises to use it is refused whatever the read said: readable
      // means book ONE then the invite note; unreadable means Guy's own times via propose_times.
      // Code, not prose - the prose version is what produced the draft.
      if (threadBookingLink || leadLinkState) {
        const promise = linkBookingPromise(draft);
        if (promise) {
          const url = (leadLinkState && leadLinkState.url) || threadBookingLink;
          const label = leadBookingLink.providerLabel(leadBookingLink.parseBookingLink(url).provider);
          const who = profile.name || 'the lead';
          const next = !leadLinkState
            ? 'has not been read yet - call check_availability first; it reads the page and says what it found'
            : leadLinkState.ok
              ? 'was read, so pick ONE of the times both are free, confirm it with Guy, book_meeting it, and only then draft the message that acknowledges their link: the time you saw open on it, and that the invite has been sent to their email'
              : `could not be read (${leadLinkState.reason}) - offer Guy's own times instead: call propose_times with slots from check_availability, which writes the list and its timezone line`;
          console.warn(`WINGGUY-LINK-PROMISE-GUARD refused "${promise}" for ${coach.clientId} → ${who} (${label} link)`);
          return {
            ok: false,
            error: `REJECTED - draft NOT set. It says "${promise}" - either a promise that Guy will book through ${who}'s ${label} link, or an admission to ${who} that the link could not be read. Neither goes to a lead. Guy never books through a lead's page: his own invite (book_meeting) is the only booking door. And a lead is never told their link could not be read - the times go out exactly as if no link had been sent. The ${label} link ${next}. Tell Guy in chat, in one plain line, that ${who} sent a ${label} link and what happened when Wingguy read it. If Guy himself asked for this wording, tell him Wingguy will not draft a promise to use the lead's page, and why, rather than calling propose_message again with it.`,
          };
        }
      }
      // A BOOKING MADE OFF THE LEAD'S LINK IS ACKNOWLEDGED (Guy, 2026-10-09). The read says what their
      // page offered; the message after book_meeting names that time, says the invite has been SENT
      // to their email, and gives the length when their slots run shorter than Guy's. Code checks
      // the shape (linkBookedDraftProblem) because "tell the lead it is booked" left the link unsaid.
      // Fires only when a booking landed THIS turn and the link was actually read (this turn, or an
      // earlier one in the same chat) - an unreadable link means Guy's own times went out instead.
      if (bookedEvent) {
        const read = (leadLinkState && leadLinkState.ok) ? leadLinkState : null;
        const prior = read ? null : priorLeadLinkRead(messages);
        if (read || prior) {
          const leadSlotMins = Number((read && read.leadSlotMins) || (prior && prior.leadSlotMins) || 0);
          const coachMins = prefs.meetingLengthMins || 30;
          const problem = linkBookedDraftProblem(draft, { leadSlotMins, coachMins });
          if (problem) {
            const url = (read && read.url) || (prior && prior.url) || threadBookingLink || '';
            const label = leadBookingLink.providerLabel(leadBookingLink.parseBookingLink(url).provider);
            const who = profile.name || 'the lead';
            const lengthHint = leadSlotMins && leadSlotMins < coachMins ? `, and that Guy has put ${coachMins} minutes on it but is happy to keep it to ${leadSlotMins}` : '';
            console.warn(`WINGGUY-LINK-ACK-GUARD refused a post-booking draft for ${coach.clientId} → ${who} (${label} link): ${problem}`);
            return {
              ok: false,
              error: `REJECTED - draft NOT set. The meeting was booked off ${who}'s ${label} link, and ${problem}. Redraft in Guy's voice, short: the time you saw open on their link, that the invite has been sent to ${currentLeadEmail || 'their email'} and they only need to accept it${lengthHint}. Never promise to book through their page.`,
            };
          }
        }
      }
      const wrongWay = wrongWayGreeting(draft, coach.clientName, profile.name);
      if (wrongWay) {
        console.warn(`WINGGUY-DIRECTION-GUARD refused "${wrongWay}" for ${coach.clientId} → ${profile.name || 'lead'}`);
        return { ok: false, error: wrongWayRefusal(wrongWay, coach.clientName, profile.name) };
      }
      if (ballWithLead && !replyOpenerGuardFired) {
        const replyLine = replyStyleOpener(draft, profile.name);
        if (replyLine) {
          replyOpenerGuardFired = true;
          console.warn(`WINGGUY-STALL-GUARD refused "${replyLine}" for ${coach.clientId} → ${profile.name || 'lead'}`);
          return { ok: false, error: replyOpenerRefusal(replyLine, profile.name, timesStall, withdrawn) };
        }
      }
      if (withdrawn && !withdrawnGuardFired) {
        const blame = leadBlamingLine(draft);
        if (blame) {
          withdrawnGuardFired = true;
          console.warn(`WINGGUY-WITHDRAWN-GUARD refused "${blame}" for ${coach.clientId} → ${profile.name || 'lead'}`);
          return { ok: false, error: withdrawnRefusal(blame, profile.name, withdrawn) };
        }
      }
      // Stage-1 opener guard (see STAGE1_BANNED_OPENER above): refuse, explain, let the model redraft.
      // Established connection: a "thanks for connecting" tells someone they connected with years ago
      // that the coach thinks they just met. Refused once, with the reason, so the model redrafts.
      // The coach's share link waits for a yes: never in a first message to someone from a search.
      if (fromSearch && searchPhase !== 'replied' && profile._shareLink && !shareLinkGuardFired) {
        const hit = carriesShareLink(draft, profile._shareLink);
        if (hit) {
          shareLinkGuardFired = true;
          const first = String(profile.name || 'the lead').trim().split(/\s+/)[0];
          console.warn(`WINGGUY-SHARE-LINK-GUARD refused the share link in a first message for ${coach.clientId} → ${profile.name || 'lead'}`);
          return {
            ok: false,
            error: `REJECTED - draft NOT set. It carries the coach's share link (${hit}), but ${first} has not said yes to anything yet${searchPhase === 'nudge' ? ' - the coach wrote last and is still waiting for an answer' : ''}. The link goes in the reply once ${first} says yes. Redraft without the link: end with one small ask that fits the coach's reason instead (an offer to tell them more). Then call propose_message again.`,
          };
        }
      }
      if (established && !thanksGuardFired) {
        const thanks = thanksForConnectingPhrase(draft);
        if (thanks) {
          thanksGuardFired = true;
          const first = String(profile.name || 'the lead').trim().split(/\s+/)[0];
          console.warn(`WINGGUY-ESTABLISHED-GUARD refused "${thanks}" for ${coach.clientId} → ${profile.name || 'lead'} (connected ${established.date || 'earlier - from a search'})`);
          return {
            ok: false,
            error: `REJECTED - draft NOT set. It says "${thanks}", but ${first} connected with the coach ${established.date ? `on ${established.date} - ${connectedAgo(established.days)}` : 'some time ago (from the coach\'s search of their own connections)'}. This is a first message to an EXISTING connection, not a new one. Redraft as a reconnect: greeting, one anchor that is current (a recent post first, else one specific true thing from their profile), at most a light touch that it has been a while since you connected, then one small ask. No thanks for connecting or accepting. Then call propose_message again.`,
          };
        }
      }
      if (!established && isHandshakeOnly({ conversation, coachName: coach.clientName, leadName: profile.name, group: profile.group })) {
        const hit = bannedStage1Opener(draft);
        if (hit) {
          const who = profile.name || 'the lead';
          console.warn(`WINGGUY-OPENER-GUARD refused "${hit}" for ${coach.clientId} → ${who}`);
          return {
            ok: false,
            error: `REJECTED — draft NOT set. This thread holds no message from ${who}: they accepted the connection request and have said nothing, and the coach's note never asked for a meeting. So this is the coach's FIRST real message, not a follow-up. It opened with "${hit}", which tells ${who} they owed a reply to a connection request — they did not. Redraft: greeting, then "Thanks for connecting.", then the hook, the network line and the meeting ask. No reference to the earlier note. Then call propose_message again.`,
          };
        }
      }
      // Hook guard (see cvTallyHook above): only when their posts are actually in hand - with no
      // posts the About/experience is all there is, and the tally may be the honest best.
      if (!cvGuardFired && Array.isArray(profile.recentPosts) && profile.recentPosts.length) {
        const tally = cvTallyHook(draft);
        if (tally) {
          cvGuardFired = true;
          console.warn(`WINGGUY-HOOK-GUARD refused "${tally}" for ${coach.clientId} -> ${profile.name || 'lead'} (${profile.recentPosts.length} posts in hand)`);
          return {
            ok: false,
            error: `REJECTED - draft NOT set. The hook counts years of experience ("${tally}") - a CV tally - while ${profile.name || 'the lead'}'s recent posts are sitting in the LEAD PROFILE above. A post that shows what they think beats the CV every time (the HOOK CHECK under the posts). Redraft with the hook built on the best-fitting post - one that echoes the network idea (the right people around you, trust, referring) wins outright. Do not reuse the worked example's sentence shape; write the hook fresh from the post. If you judge that NO post fits (a joke, a bare repost, a post about someone else), redraft from their About WITHOUT the years-count and say in your chat reply why no post fitted. Then call propose_message again.`,
          };
        }
      }
      currentDraft = draft;
      return { ok: true };
    }
    if (PANEL_RULE_TOOLS.has(name)) {
      // Rules-store door — shared executors (legacyToolCall returns MCP-shaped {content,isError}).
      // Scope to the CALLER's tenant (coach.clientId), NOT the module default — otherwise an
      // extension-chat "update my rules" from any client would write to Guy's rulebook.
      const r = await wingguyRules.legacyToolCall(name, input, coach.clientId);
      if (r) return { ok: !r.isError, text: (r.content && r.content[0] && r.content[0].text) || '' };
    }
    return { ok: false, error: `unknown tool ${name}` };
  };

  // Earlier turns go to the model trimmed (see HISTORY TRIM); this turn - from the coach's newest
  // message on - goes whole. Worked out once, so every round-trip shares the same cached prefix.
  let turnStart = convo.length - 1;
  while (turnStart > 0 && !isCoachTextMessage(convo[turnStart])) turnStart--;
  const historyView = trimHistoryForModel(convo.slice(0, Math.max(turnStart, 0)));

  let assistantText = '';
  for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
    const sent = [...historyView, ...convo.slice(Math.max(turnStart, 0))];
    setConvoCacheMarker(sent);
    const response = await client.messages.create({
      model: MODEL_ID,
      max_tokens: CHAT_MAX_TOKENS,
      thinking: CHAT_THINKING,
      system,
      tools: AGENT_TOOLS,
      messages: sent,
    });

    if (response.stop_reason === 'refusal') {
      return { ok: false, error: 'Claude declined the request.' };
    }

    convo.push({ role: 'assistant', content: response.content });
    assistantText = (response.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();

    const toolUses = (response.content || []).filter((b) => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !toolUses.length) break;

    const toolResults = [];
    for (const tu of toolUses) {
      let result;
      try {
        result = await runTool(tu.name, tu.input || {});
      } catch (e) {
        result = { ok: false, error: e.message };
      }
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(result) });
    }
    convo.push({ role: 'user', content: toolResults });
  }

  // The coach's own clock, from code, on the reply he reads (see coachSlotLine). A booking this turn
  // always gets its "Booked:" line; a confirm question that names one slot the tools returned gets
  // "On both clocks:" when the lead's zone differs from his; a model aside that the clocks match is
  // dropped when the real offsets for that date say otherwise.
  const clocked = coachClockReply(assistantText, {
    bookedISO: bookedEvent ? bookedEvent.start : null,
    candidates: slotCandidates(convo),
    coachTz,
    leadTz: leadTzForLine(),
    skipConfirmLine: timesListed,
  });
  if (clocked.dropped.length) {
    console.warn(`WINGGUY-CLOCK-GUARD dropped ${clocked.dropped.map((d) => `"${d}"`).join(', ')} for ${coach.clientId} → ${profile.name || 'lead'}${clocked.line ? ` (code wrote: ${clocked.line})` : ''}`);
  }

  const draftOut = voice && voice.signoff ? restoreSignoffLayout(currentDraft, voice.signoff) : currentDraft;
  return { ok: true, reply: clocked.reply, draft: draftOut, booked: bookedEvent, enrichContact, messages: convo, model: MODEL_ID };
}

module.exports = { runWingguyChatTurn, trimHistoryForModel, restoreSignoffLayout, meetingRaisedInThread, coachAskedForTimes, withInviteLine, loadFixedLines, coachSpokeLast, unansweredTimesOffer, replyStyleOpener, withdrawnAcceptance, leadBlamingLine, summariseEventsForPanel, AGENT_TOOLS, inLunch, chooseSignoff, getVoiceIdentity, whoIsWhoBlock, wrongWayGreeting, leadHasSpoken, coachHasAskedToMeet, bannedStage1Opener, isHandshakeOnly, detectLeadBookingLink, detectLeadBookingLinkResolved,linkBookingPromise, linkBookedDraftProblem, priorLeadLinkRead, coachSlotLine, scrubSameClockClaims, chosenSlotFromReply, slotCandidates, coachClockReply, buildContext, jobLocationOffer, leadClockLine, cvTallyHook, connectedDateOf, establishedConnection, establishedConnectionLine, thanksForConnectingPhrase, ESTABLISHED_CONNECTION_DAYS, searchReasonLine, carriesShareLink, searchThreadPhase };
