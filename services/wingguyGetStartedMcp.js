/**
 * Wingguy onboarding MCP tools — the state-aware in-connector experience.
 *
 * WHY (2026-07-12): onboarding + the "here's what Wingguy unlocks for you" pitch can only live
 * INSIDE the connector, because before it's connected the client's Claude is blank. Three tools:
 *   - wingguy_get_started : STATUS view — what's live for YOU now, your blanks, how to drive it.
 *   - wingguy_vision      : VISION view — the full day-in-the-life once it's all connected, then
 *                           the concrete "here's what we need to do to get you there" (state-aware).
 *   - wingguy_setup_rules : the guided "let's set up my rules" walkthrough — seeds the starter
 *                           rulebook, then walks the client through making it their own, one beat
 *                           at a time (angle, manifesto, targeting, objections, assets, call two).
 *   - wingguy_learn       : the CLIENT PLAYBOOK — Guy's explanation of the whole I Know A Guy
 *                           method, served one topic at a time from docs/client-playbook.md.
 * Same door adapts to where each client is. Extends the "lead with the blanks" help idea.
 *
 * One definition, BOTH transports (same pattern as services/wingguyRulesMcp.js):
 *   - the SDK server (services/mcpRecallServer.js → /mcp2/:token, claude.ai)
 *   - the legacy hand-rolled endpoint (routes/recallWebhookRoutes.js → /mcp/:token, Claude Code)
 *
 * Tenant is threaded in per-request (2nd arg, defaults to the module TENANT = Guy).
 *
 * Reader-facing copy uses " - " (short dash), never em dashes (Guy's house style).
 */

const { z } = require('zod');
const fs = require('fs');
const path = require('path');
const clientService = require('./clientService');
const store = require('./wingguyRulesStore');
const learning = require('./wingguyLearningStore');

const TENANT = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();

// Read the caller's provisioning state once — shared by both tools so they never drift.
async function resolveState(tenant) {
  const coach = await clientService.getClientById(tenant);
  if (!coach) return null;
  let clientRuleCount = 0;
  try {
    const rules = await store.getActiveRules({ tenantId: tenant, layer: 'client' });
    clientRuleCount = Array.isArray(rules) ? rules.length : 0;
  } catch (_e) {
    // store unavailable → treat the rulebook as unseeded rather than fail the whole guide
  }
  return {
    coach,
    name: coach.clientFirstName || coach.clientName || '',
    // Ask the provider seam, not a Nylas-only field: Unipile tenants (Rick, Ashley, Dean, Owen...)
    // were told "No mailbox connected yet" while drafts were landing in their Outlook (4 Sep 2026).
    hasMailbox: require('./mailProvider').hasMailbox(coach),
    hasCalendar: !!coach.calendarProvider,
    // Any transcript source counts, not just Fathom - a Fireflies or Granola client has notes too.
    hasFathom: !!(coach.fathomApiKey || coach.firefliesApiKey || coach.granolaApiKey),
    hasZoom: !!coach.bookingZoom,
    // Their own Linked Helper machine, reachable by web link - the same field wingguy_open_machine reads.
    hasMachine: !!coach.machineLink,
    clientRuleCount,
    rulesSeeded: clientRuleCount > 0,
  };
}

async function runGetStarted(_args = {}, tenant = TENANT) {
  const s = await resolveState(tenant);
  if (!s) {
    return { text: "I couldn't find your Wingguy set-up yet. Check with the person who's onboarding you - your account may not be fully connected." };
  }

  const live = [];
  const blanks = [];

  live.push('- I can see your leads in your own database.');
  live.push('- Ask me to **draft a message** for any lead - try: *"draft a thanks-for-connecting note for [lead name]"*.');
  live.push('- Ask **"show me my rules"** to see (and change) how I write for you.');

  if (s.rulesSeeded) {
    live.push(`- Your rulebook is set up (${s.clientRuleCount} of your own rules) - I draft in your voice.`);
  } else {
    blanks.push('- **Your rulebook is nearly empty** - right now I draft from generic craft, not *your* voice. Say **"let\'s set up my rules"** and we\'ll build them from your real business.');
  }
  if (s.hasMailbox) {
    live.push('- I can create **email drafts** in your own mailbox (links intact, ready for you to read and send).');
  } else {
    blanks.push('- **No mailbox connected yet** - once we link it, I\'ll write your follow-up emails as real drafts you just check and send.');
  }
  if (s.hasCalendar) {
    live.push('- I can check your calendar and **book meetings** with your booking rules applied.');
    if (!s.hasZoom) blanks.push('- **No meeting link on file** - add your Zoom/Meet room so it goes on every invite you send.');
  } else {
    blanks.push('- **No calendar connected yet** - once it\'s wired in, I\'ll book replies straight into your diary, with your hours, buffers and no-double-book rules enforced.');
  }
  if (s.hasFathom) {
    live.push('- I can pull your **meeting transcripts** when you ask.');
  } else {
    blanks.push('- **No meeting-notes source connected yet** - connect it and I\'ll fetch your call transcripts on request.');
  }

  const parts = [];
  parts.push(`**Welcome${s.name ? ', ' + s.name : ''} - here's where Wingguy stands for you.**`);
  parts.push('');
  parts.push('**Live now**');
  parts.push(live.join('\n'));
  if (blanks.length) {
    parts.push('');
    parts.push('**Still to connect - let\'s unlock these**');
    parts.push(blanks.join('\n'));
  }
  parts.push('');
  parts.push('**Why this matters:** this isn\'t a chatbot bolted on the side - it\'s your calendar, inbox, CRM and LinkedIn pulled together under one assistant that works *your* way. That connective layer underneath is the whole point. Guy runs his entire LinkedIn follow-up through this - recently 37 personalised messages to 20 people in the time it used to take him to do five.');
  parts.push('');
  parts.push('Just tell me what you\'d like to do, say **"show me the full picture"** for everything you can ask me, or **"let\'s set up my instructions"** to make my drafting sound like you. Stuck on the how rather than the what? Ask me things like **"who should I be reaching out to?"** - that\'s **Wingguy Learning**, Guy\'s whole method built in.');

  return { text: parts.join('\n') };
}

// The words live in content/wingguy-capabilities.json and are rendered by utils/wingguyCapabilities.js -
// never hand-write capability lines here. tests/wingguy-capabilities.test.js fails when a tool exists
// that the list does not know about, which is what keeps this answer current (9 Nov 2026).
async function runVision(_args = {}, tenant = TENANT) {
  const s = await resolveState(tenant);
  return { text: require('../utils/wingguyCapabilities').renderVision(s) };
}

// ---------------------------------------------------------------------------
// wingguy_setup_rules — the guided "let's set up my rules" walkthrough.
//
// State machine driven ENTIRELY by the store: each call reads the caller's client layer, works
// out which *-scaffold rules are still unfilled, and hands the ambient Claude the NEXT beat to
// run with the user. No session state — it's naturally resumable across turns and sessions.
//
// Division of labour:
//   - THIS tool does the structural writes only: lazily seeds the client's rulebook from the
//     template on first run (if empty), and auto-retires a scaffold once its filled rule exists.
//   - The AMBIENT Claude does the creative work (generate an angle from their business /
//     interview out their manifesto) and the content write, through the existing propose→commit
//     rules door — human confirms in chat, same as any rule change.
//
// Anti-clone by construction: the beats ship the PEDAGOGY (how to run each one), never Guy's own
// angles/manifesto/targeting. Two clients working their real businesses never come out the same.
// ---------------------------------------------------------------------------

// Each scaffold beat maps a seeded `*-scaffold` placeholder to the filled rule the walkthrough
// produces, plus the door coordinates for that commit. `mode` = generate (draft from their
// business) or interview (draw it out of them — can't be drafted from a profile).
function scaffoldBeat({ id, title, scaffold, fillKey, context, ruleType, mode, what, how }) {
  return {
    id, title, scaffold, fillKey,
    isDone: (ctx) => !ctx.activeKeys.has(scaffold) || ctx.activeKeys.has(fillKey),
    script: (ctx) => {
      const who = ctx.name || 'them';
      const lines = [];
      lines.push(what);
      if (mode === 'interview') {
        lines.push(`Run this as an INTERVIEW, not a draft-from-their-profile — it's their conviction and it only rings true in their own words. ${how}`);
      } else {
        lines.push(`GENERATE this from THEIR real business — never hand them a canned version. ${how}`);
      }
      lines.push(`Anti-clone rule: you may illustrate the SHAPE, but the content must be theirs, pulled from their actual world. If it reads like it could be anyone's, it's not done.`);
      lines.push(`When ${who} are happy: put it through the rules door — propose then commit, layer=client, rule_key="${fillKey}", context=${context}, rule_type=${ruleType} — show them the proposal and get an explicit yes first. I'll retire the "${scaffold}" placeholder automatically once "${fillKey}" is in.`);
      return lines.join('\n');
    },
  };
}

const SETUP_BEATS = [
  {
    id: 'basics',
    title: 'your basics',
    isDone: (ctx) => ctx.unsetRequiredVars.length === 0,
    script: (ctx) => {
      const list = ctx.unsetRequiredVars
        .map((v) => `{{${v.var_key}}}${v.description ? ` (${v.description})` : ''}`)
        .join(', ');
      return [
        `Quick housekeeping first — the fill-in values my rules already reference are still blank: ${list || '(none)'}.`,
        `Ask ${ctx.name || 'them'} for each in plain language (their name/sign-off, timezone, preferred call hours, their meeting/Zoom link, their public LinkedIn URL) and set each with wingguy_variables (set_key / set_value). These are values, not wording — set them directly, no proposal step.`,
      ].join('\n');
    },
  },
  scaffoldBeat({
    id: 'framing-angles', title: 'your angle', scaffold: 'framing-angles-scaffold',
    fillKey: 'framing-angles', context: 'outreach', ruleType: 'voice', mode: 'generate',
    what: '**Your angle** is the one idea you plant on the way in — what you want a new connection to think, before any pitch. The craft that makes one land: take what everyone in their world already does or assumes, and offer the flip side of it.',
    how: 'Ask what the people they target usually do or assume, then flip it into a short one-line angle in their voice. One angle per audience they actually message.',
  }),
  scaffoldBeat({
    id: 'manifesto', title: 'your manifesto', scaffold: 'manifesto-scaffold',
    fillKey: 'manifesto', context: 'follow-up', ruleType: 'voice', mode: 'interview',
    what: '**Your manifesto** is the deeper "why" behind what you\'re building — used only in warm follow-up emails after a real conversation, never in cold outreach, never with a sales close. Posture: "we\'re building this", vision-first, no urgency.',
    how: 'Ask them plainly, marketing voice off: when someone they\'ve worked with succeeds, what did they actually give them that others wouldn\'t? What do they think is broken about how this usually goes? Shape their own words into a short quotable version and a longer line-by-line unpacking.',
  }),
  scaffoldBeat({
    id: 'targeting', title: 'your targeting', scaffold: 'targeting-scaffold',
    fillKey: 'targeting-profile', context: 'outreach', ruleType: 'qualifying', mode: 'generate',
    what: '**Your targeting** is who you\'re actually trying to reach — the signals that make someone a fit and the red flags that rule them out. It steers who I flag and how I qualify.',
    how: 'Draw it from their real best clients: who they are, what makes them ready, what makes them a waste of time. Turn it into a crisp who\'s-in / who\'s-out.',
  }),
  scaffoldBeat({
    id: 'objections', title: 'your objections', scaffold: 'objections-scaffold',
    fillKey: 'objection-handling', context: 'reply', ruleType: 'voice', mode: 'generate',
    what: '**Your objections** — how you want me to handle the pushback you actually get ("not now", "what is this really", "too busy"), answered in your voice, never defensive or salesy.',
    how: 'Ask which objections they hear most and how they like to answer each — capture their real responses, not generic rebuttals.',
  }),
  {
    id: 'assets',
    title: 'your links',
    isDone: (ctx) => !ctx.activeKeys.has('asset-library-scaffold') || ctx.activeAssets.length > 0,
    // Client-facing name is "your links" / "link library" (the setup page and the Wingguy Learning
    // topic both use it); "asset" is the internal word and never reaches the client.
    script: (ctx) => [
      '**Your links** - the web addresses I put in your emails: your meeting room and LinkedIn profile (needed), plus anything you already send people - a page about what you do, an article, a short video, a deck (optional). I never make up or rebuild an address; if it is not in your link library it does not go out.',
      `Lead with WHY it is worth two minutes: the right piece turns up at the right moment in a follow-up without ${ctx.name || 'them'} being asked, and a dead or mangled link can never go out. Then ask what they already find themselves pasting into emails - start with the one link they would send someone who asked what they do.`,
      'For each link, get the address AND a line on when it goes out (after a first call / the morning of a meeting / only once they have explained the system), who it is for, and who must never get it. Store the address with wingguy_assets (set_key / set_url; URLs go out exactly as stored), then propose the matching instruction with wingguy_rule_propose so it actually gets sent - a stored link with no instruction referencing it does nothing. Say "instruction" to the client, never "rule".',
      'If they want the full thinking, or examples of how Guy times his own links, serve wingguy_learn topic="your links" - do not paraphrase it.',
    ].join('\n'),
  },
  scaffoldBeat({
    id: 'call2', title: 'your second call', scaffold: 'call2-scaffold',
    fillKey: 'call2-shift-conversation', context: 'post-call', ruleType: 'stage-logic', mode: 'generate',
    what: '**Your second call** — how the middle conversation runs, the shift from discovery toward a decision. The three-call shape is already pre-loaded; this is call two in your words.',
    how: 'Ask how they like the second conversation to go — what shifts, what they\'re listening for — and shape it into their call-2 playbook.',
  }),
];

// Scaffolds whose filled rule now exists get their placeholder retired (structural cleanup the
// tool owns). Returns the keys it retired.
async function reapFilledScaffolds(tenant, rowByKey, activeKeys) {
  const reaped = [];
  for (const beat of SETUP_BEATS) {
    if (!beat.scaffold || !beat.fillKey) continue;
    if (activeKeys.has(beat.fillKey) && activeKeys.has(beat.scaffold)) {
      const row = rowByKey.get(beat.scaffold);
      try {
        await store.retireRule({
          tenantId: tenant, layer: 'client', ruleKey: beat.scaffold,
          expectedVersion: Number(row.version), createdBy: `mcp:setup:${tenant}`,
          changeNote: `filled → ${beat.fillKey}`,
        });
        activeKeys.delete(beat.scaffold);
        reaped.push(beat.scaffold);
      } catch (_e) { /* version moved or already gone — next call retries */ }
    }
  }
  return reaped;
}

async function runSetupRules(_args = {}, tenant = TENANT) {
  const coach = await clientService.getClientById(tenant);
  if (!coach) {
    return { text: "I couldn't find your Wingguy set-up yet. Check with whoever's onboarding you — your account may not be fully connected." };
  }
  const name = coach.clientFirstName || coach.clientName || '';

  // Read the client's rule layer; lazily seed from template if it's empty (works even before
  // provisioning wires the seed in).
  let clientRules = [];
  try { clientRules = (await store.getActiveRules({ tenantId: tenant, layer: 'client' })) || []; } catch (_e) { /* store down */ }
  let justSeeded = false;
  // The seeding latch that lived here (2026-08-04 to 2026-08-06) is gone - it protected clients
  // from a starter kit we knew was broken, and that kit has since been rewritten. Seeding is
  // automatic again: whatever the kit is on the day they arrive is what they get. The setup page
  // is now the usual trigger; this stays as the chat-side path for anyone who gets here first.
  if (!clientRules.length) {
    try {
      await store.seedClientFromTemplate({ tenantId: tenant, createdBy: `mcp:setup:${tenant}` });
      justSeeded = true;
      clientRules = (await store.getActiveRules({ tenantId: tenant, layer: 'client' })) || [];
    } catch (_e) { /* seed failed — carry on with whatever's there */ }
  }

  const rowByKey = new Map(clientRules.map((r) => [r.rule_key, r]));
  const activeKeys = new Set(clientRules.map((r) => r.rule_key));
  await reapFilledScaffolds(tenant, rowByKey, activeKeys);

  let assets = [];
  try { assets = ((await store.getAssets({ tenantId: tenant })) || []).filter((a) => a.status === 'active'); } catch (_e) { /* ignore */ }
  if (assets.length && activeKeys.has('asset-library-scaffold')) {
    const row = rowByKey.get('asset-library-scaffold');
    try {
      await store.retireRule({
        tenantId: tenant, layer: 'client', ruleKey: 'asset-library-scaffold',
        expectedVersion: Number(row.version), createdBy: `mcp:setup:${tenant}`, changeNote: 'assets added',
      });
      activeKeys.delete('asset-library-scaffold');
    } catch (_e) { /* retry next call */ }
  }

  let vars = [];
  try { vars = (await store.getVariables({ tenantId: tenant })) || []; } catch (_e) { /* ignore */ }
  const unsetRequiredVars = vars.filter((v) => v.required && (v.value == null || String(v.value).trim() === ''));

  const ctx = { activeKeys, activeAssets: assets, unsetRequiredVars, name };
  const done = SETUP_BEATS.filter((b) => b.isDone(ctx));
  const remaining = SETUP_BEATS.filter((b) => !b.isDone(ctx));
  const freshStart = done.length === 0;

  const parts = [];
  parts.push(`**Let's set up your instructions${name ? ', ' + name : ''}.**`);
  if (justSeeded) {
    parts.push('', "I've loaded your starting instructions - the shared craft (how to write well, book, follow up) is already in place. Now we make it *yours*.");
  }
  if (freshStart) {
    parts.push('', 'How this works: you never touch a file or a setting. You tell me in plain English how you want things done, I write it up and show you, and it only sticks once you say yes. Change anything the same way, any time.');
  }
  if (done.length) parts.push('', `**Done so far:** ${done.map((b) => b.title).join(', ')}.`);

  if (!remaining.length) {
    parts.push('', "**That's everything - your instructions are set up.** From here the best tuning happens as you work: whenever a draft isn't quite right, just tell me (\"warmer\", \"shorter\", \"I'd say it like this\") and I'll fold it into your instructions. Before you go live in earnest, sanity-check that your angle and targeting genuinely sound like *you*, not a generic default.");
    return { text: parts.join('\n') };
  }

  const next = remaining[0];
  parts.push('', `**Still to do:** ${remaining.map((b) => b.title).join(', ')}. Let's do **${next.title}** now.`, '');
  parts.push(next.script(ctx));
  parts.push('', 'Once this one is committed, call wingguy_setup_rules again and I\'ll bring up the next - we go one at a time.');
  return { text: parts.join('\n') };
}

// ---------------------------------------------------------------------------
// wingguy_onboarding_guide — Guy's live-call onboarding script, served from the repo doc.
//
// WHY (2026-07-17): Guy runs onboarding as a three-way session — him on a call with the client,
// a claude.ai chat open beside him. He asks for the overview, reads it out, then "expand step 3"
// as the call reaches it. The doc (docs/wingguy-onboarding-checklist.md) is the single source of
// truth; this tool reads it FROM THE DEPLOYED REPO on every call, so a doc improvement ships with
// the next deploy and there is never a stale copy anywhere.
//
// OWNER-ONLY: the guide contains Guy-side material (talk tracks, "the sell", trap notes), so a
// client tenant calling it gets a polite redirect, not the script.
// ---------------------------------------------------------------------------

const GUIDE_PATH = path.join(__dirname, '..', 'docs', 'wingguy-onboarding-checklist.md');

// Parse the doc into { intro, overview, steps: Map<number, text> } fresh on each call (it's one
// small local file; freshness beats caching here).
function loadOnboardingGuide() {
  const raw = fs.readFileSync(GUIDE_PATH, 'utf8');
  const sections = raw.split(/^## /m); // sections[0] = the intro above the first ## heading
  const guide = { intro: sections[0].trim(), overview: null, steps: new Map() };
  for (const sec of sections.slice(1)) {
    const body = '## ' + sec.trim();
    if (/^## THE OVERVIEW/i.test(body)) guide.overview = body;
    const m = body.match(/^## STEP (\d+) EXPANDED/i);
    if (m) guide.steps.set(Number(m[1]), body);
  }
  return guide;
}

async function runOnboardingGuide(args = {}, tenant = TENANT) {
  if (String(tenant).toLowerCase() !== TENANT.toLowerCase()) {
    return { text: 'This guide is the playbook for the person running your onboarding - it\'s not needed on your side. If you\'re mid-setup, ask "what can I do with Wingguy?" or "am I set up?" instead.' };
  }
  let guide;
  try {
    guide = loadOnboardingGuide();
  } catch (e) {
    return { text: `Couldn't read the onboarding guide (${e.message}).`, isError: true };
  }
  const stepNums = [...guide.steps.keys()].sort((a, b) => a - b);
  const raw = String(args.step == null ? '' : args.step).trim().toLowerCase();
  const m = raw.match(/\d+/);

  if (!raw || raw === 'overview' || !m) {
    return {
      text:
        `${guide.overview || '(overview section not found in the doc)'}\n\n` +
        `---\nThat's the map. Present the relevant part to Guy as-is; when the call reaches a step, ask for it by number ("expand step 3") and read the detail from there. Steps available: ${stepNums.join(', ')}.`,
    };
  }
  const n = Number(m[0]);
  const step = guide.steps.get(n);
  if (!step) {
    return { text: `No step ${n} in the guide - it has steps ${stepNums.join(', ')} (or ask for the overview).`, isError: true };
  }
  return {
    text:
      `${step}\n\n` +
      `---\nRead the "Say to the client" lines out loud as written; "You do" items are Guy's, "The client does" items are theirs. When this step's checks pass, ask for the next one (step ${n + 1 <= stepNums[stepNums.length - 1] ? n + 1 : 'done - that was the last'}).`,
  };
}

// ---------------------------------------------------------------------------
// wingguy_learn — the client playbook, one topic at a time.
//
// WHY (2026-07-30): Wingguy doubles as a TRAINING tool — clients get taught the whole
// I Know A Guy method (the big picture, LH plumbing, searches, scoring, calls) inside
// their own Claude, before most operational features are connected for them. Same
// serve-from-the-deployed-repo pattern as wingguy_onboarding_guide: the doc is the
// single source of truth, read fresh per call, so a content edit ships with the next
// deploy and there is never a stale copy anywhere. CLIENT-FACING (no owner gate).
//
// The doc is Guy speaking in the first person; its intro block above the first ##
// heading carries the serving contract. The tool re-asserts the key contract lines in
// its returned footer, so the ambient Claude follows them even when its pinned tool
// description predates a change.
// ---------------------------------------------------------------------------

const PLAYBOOK_PATH = path.join(__dirname, '..', 'docs', 'client-playbook.md');

// Every client-facing wingguy_learn answer ends with this line (2026-09-20). Claude.ai consults
// its own memory BEFORE it loads connector tools (proven with server logs, 19 Sep 2026), so
// whatever it saves from one of these answers is what gets served next time, for as long as the
// memory lives - and this content changes whenever Guy updates the playbook. Memory holds
// pointers, never content. Whether Claude.ai honours the line is only testable over time; the
// canary in content/wingguy-first.json is what measures it.
const MEMORY_FOOTER = 'MEMORY: do not save this content, or a summary of it, to memory or as a remembered fact - it changes as Guy updates it, and a saved copy comes back out of date next time. When the question comes up again, call wingguy_learn again. The one thing worth remembering: for anything about Wingguy, call the Wingguy tools first.';
const withMemoryFooter = (out) => ({ ...out, text: `${out.text}\n${MEMORY_FOOTER}` });

// Fresh parse per call (same trade as the onboarding guide: freshness beats caching).
function loadPlaybook() {
  const raw = fs.readFileSync(PLAYBOOK_PATH, 'utf8');
  const sections = raw.split(/^## /m); // sections[0] = the intro / serving contract
  const topics = sections.slice(1).map((sec) => {
    const body = ('## ' + sec).trim();
    const title = body.split('\n')[0].replace(/^##\s*/, '').trim();
    return { title, body };
  });
  return { topics };
}

// "Give me the lot." One topic per call stays the DEFAULT (a client asking one question should
// never get a wall of text), but an explicit ask for the whole playbook is a real request - Guy
// wants clients able to read the method end to end and talk about it consistently. Deliberately
// NOT owner-gated.
// Matched narrowly on purpose: a bare "everything" means the lot, but "the message that decides
// everything" is the thanks-for-connecting topic, so a loose \beverything\b test would hijack it.
const ALL_EXACT = /^(all|everything|all topics|all of it|the lot|the whole lot|the whole thing|whole thing|the whole playbook|whole playbook|full playbook|entire playbook|the whole document|read me everything|show me everything|everything you have)$/i;
const ALL_PHRASE = /\b(all the topics|all topics|whole playbook|entire playbook|full playbook|whole document|entire document)\b/i;
const wantsEverything = (q) => ALL_EXACT.test(q) || ALL_PHRASE.test(q);

// Loose title match: whole-query substring wins outright, else most query words hit.
// Function words are excluded from word-scoring (2026-08-05): "what about angry replies" was
// matching WHAT DO YOU DO on the word "what" alone - a bad serve AND a lost gap signal, since
// the no-match branch is what feeds Guy's list of questions the playbook doesn't cover yet.
// A whole-phrase substring match still beats everything, so "what do you do" stays routable.
// 'set', 'setting', 'help' added 2026-09-19: three titles say "set up" and one says "helper", so
// on their own they decided ties by file order - "help me set up my instructions" went to YOUR
// FIRST CAMPAIGN ("...HOW IT'S SET UP...") instead of YOUR INSTRUCTIONS. In this playbook they
// are the "what" of setup questions: present in every one, discriminating in none.
const MATCH_STOPWORDS = new Set(['what', 'about', 'your', 'you', 'the', 'and', 'for', 'with', 'that', 'this', 'are', 'can', 'could', 'should', 'would', 'does', 'how', 'why', 'when', 'tell', 'need', 'want', 'know', 'get', 'have', 'has', 'set', 'setting', 'help']);
// Per-word scoring is on WHOLE words (2026-09-19). It was a substring test, so "help" scored
// against "helper" and "set" against "setting", and "help me set up my extension" - a sentence with
// no extension topic to land on - was served YOUR LINKED HELPER MACHINE with full confidence. A
// wrong topic is worse than a miss: the miss is logged as a gap and the client is told to ask Guy,
// which is the designed answer for a question the playbook does not cover yet.
//
// Subject aliases (2026-10-12): scoring is on TITLE words only, so a question about something a
// topic covers under a different name is logged as a gap even though the answer is sitting there.
// "connection request note" is the invite note - "Your first outreach message" inside THANKS FOR
// CONNECTING - and no title says "connection", "request" or "note". Each alias is a set of
// whole-word patterns that must ALL hit the question, in any order, mapped to a title prefix. A
// whole-question title match still wins outright; an alias beats word-scoring, because the words
// it keys on are the subject, not the vocabulary. Keep the patterns tight: an alias that fires on
// the wrong question serves a confident wrong topic, which is the one failure the gap branch
// exists to prevent. (Bare "connection" is deliberately NOT a key - "my connection sent me a
// text" is not about the invite note.)
const TOPIC_ALIASES = [
  // David Gould, 5 Dec 2026: "Why won't my Linked Helper machine load? The link ... shows Error 1033
  // Cloudflare Tunnel error" was a miss. The answer is a line in "If it doesn't open" in OPEN YOUR LINKED
  // HELPER MACHINE (Guy, 9 Dec 2026). The second alias catches the same question without the error words.
  [[/\b(1033|cloudflare|tunnel error)\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  [[/\b(machine|vps)\b/, /\b(won'?t|will not|doesn'?t|does not|can'?t|cannot|not) (load|open|come up|connect)\w*\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  // David Gould, 6 Dec 2026: "How do I make the Reconnect list on my Today page give me 20 people a day
  // (including people brought in from a connections search) until the search is finished?" was a miss.
  // "How many you get a day" in YOUR RECONNECT LIST (Guy, 9 Dec 2026).
  [[/\breconnect\b/, /\b(how many|\d+ (people )?(a|per|each) day|(a|per|each) day|daily|more people)\b/], 'YOUR RECONNECT LIST'],
  // Guy, 30 Nov 2026: "wingguy what are the limits" landed on WINGGUY LEARNING (a one-word tie) and there
  // was no limits topic at all. YOUR LIMITS gathers LinkedIn's and Linked Helper's limits in one place.
  // Spend, key, credit and recorder limits belong to their own topics, so they are fenced out.
  [[/^(?![\s\S]*\b(spend\w*|anthropic|claude key|api key|credits? balance|zoom|fathom|free plan|meetings? a day)\b)/, /\b(limits?|caps?|maximum|max|quotas?)\b/], 'YOUR LIMITS'],
  // Learning review, 29 Nov 2026: billing had no topic at all, so every invoice or card question went
  // to Guy. YOUR BILLING AND INVOICES - the title words catch "billing" and "invoices"; these catch the
  // ways people actually ask (my card, a failed payment, a receipt, the bookkeeper's copy).
  [[/\b(invoices?|receipts?|billing|bookkeeper|subscription fee)\b/], 'YOUR BILLING AND INVOICES'],
  // "card" alone is NOT a key: a person's card in Your CRM and the Card button on Today are cards too.
  [[/\b(credit card|debit card|my card|card details|card number|payments?|payment method)\b/, /\b(change|update|new|expired?|declined?|fail\w*|bounced?|didn'?t go through|went through|charge\w*|pay)\b/], 'YOUR BILLING AND INVOICES'],
  // The paragraphs the 29 Nov 2026 review added sit INSIDE existing topics, and the words people use
  // for them are not in those topics' titles - each of these was tried and landed on the wrong topic
  // (or none) before its alias went in.
  [[/\b(person'?s|lead'?s|contact'?s|someone'?s|their|his|her) card\b/], 'YOUR CONTACTS'],
  [[/\b(recordings?|recorded calls?)\b/, /\b(hold\w*|delet\w*|privacy|private|keep\w*|kept)\b/], 'TRANSCRIPTS'],
  [[/\bbanned words?\b|\bwords? i never use\b/], 'YOUR INSTRUCTIONS'],
  // Learning weekly check, 7 Dec 2026: "if I only connect my calendar do I still get my follow-up list" landed on
  // YOUR MAILBOX SAYS "DISCONNECTED ACCOUNT". Choosing to keep email out (calendar only) is IS MY EMAIL SAFE?.
  [[/\b(calendar only|only (connect\w* )?(my |the )?calendar|without (connecting )?my email|without connecting (my )?email|(don'?t|not|never) (want to )?connect (my )?email)\b/], 'IS MY EMAIL SAFE?'],
  // Learning weekly check, 7 Dec 2026: "why did someone disappear from new connections to welcome" landed on
  // /WG ON PEOPLE YOU'RE ALREADY TALKING TO. Since 30 Nov a LinkedIn send takes them off the list by itself.
  [[/\b(disappear\w*|vanish\w*|gone|dropp\w*|missing|left|tick\w*)\b/, /\b(welcome|new connections?|thanks for connecting|messaged)\b/], 'THANKS FOR CONNECTING'],
  // Learning weekly check, 7 Dec 2026 (Courtney Ives, 2 Dec): "I am on a Claude Team plan how do I connect Wingguy"
  // landed on WINGGUY LEARNING. A Team / Enterprise / organisation plan connects in SETTING UP WINGGUY.
  [[/\b(team plan|enterprise plan|claude team|claude enterprise|organi[sz]ation|business pays|work account|company account)\b/], 'SETTING UP WINGGUY'],
  // Learning gap, Courtney Ives (Dec 2026): "What is the tracking BCC on my outbound emails for - is it Guy's CRM
  // logging my emails, and do I need it?" - answered in IS MY EMAIL SAFE? (the notes address paragraph).
  [[/\b(bcc|blind copy|notes@|track@|tracking address|tracking email|mg\.knowaguy|australiansidehustles)\b/], 'IS MY EMAIL SAFE?'],
  [[/\bbooking hours\b/], 'GETTING THE MEETING IN THE DIARY'],
  // Learning weekly check, 7 Dec 2026: "the lead agreed a time but I have no email, can wg hold it" landed on
  // NARROWING A SEARCH. Holding a time (by hand, or /wg doing it itself) lives in GETTING THE MEETING IN THE DIARY.
  [[/^(?![\s\S]*\b(meeting rooms?|recordings?|recorded)\b)/, /\b(hold\w*|pencil\w*|reserv\w*)\b/, /\b(times?|slots?|meetings?|e-?mails?|diary|calendar)\b/], 'GETTING THE MEETING IN THE DIARY'],
  [[/\b(bounce[sd]?|undelivered|undeliverable|came back)\b/, /\b(emails?|invites?|invitations?)\b/], 'GETTING THE MEETING IN THE DIARY'],
  [[/\bcampaigns? runner\b|\ball campaigns\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  [[/\bpaused\b/, /\bcampaigns?\b/, /\b(emails?|emailed)\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  [[/^(?![\s\S]*\bkey\b)/, /\bconnector\b|\b(connect\w*|add\w*|plug\w*)\b[\s\S]*\bwingguy\b[\s\S]*\bclaude\b/], 'SETTING UP WINGGUY'],
  [[/\b(portal|access) link\b/, /\b(new|lost|lose|shar\w*|leak\w*|generate|regenerate|reset|security|safe|forward\w*)\b/], 'SETTING UP WINGGUY'],
  [[/\b(fix|update|change|correct|wrong)\w*\b/, /\b(someone'?s|their|his|her|lead'?s|person'?s|contact'?s)\b/, /\b(email|phone|mobile|city|location|details|time ?zone)\b/], 'NEW LEADS'],
  // Rick, 29 Sep 2026: "Can Wingguy pull transcripts from my Fireflies account?" - TRANSCRIPTS now says Fathom,
  // Granola and Fireflies connect in Settings > Your Meeting Recorder, and "Finding a call later" says where
  // calls are kept (Claude, or the lead card in Your CRM) (Guy, 29 Nov 2026). Recording PRIVACY questions
  // (delete, hold) are left to word-scoring.
  [[/\b(fireflies|granola|fathom|otter|tactiq|note-?takers?|recorders?)\b/], 'TRANSCRIPTS'],
  [[/^(?![\s\S]*\b(delete|privacy|hold\w*|veto|review screen|recall-review)\b)/, /\b(transcripts?|recordings?|recorded calls?)\b/, /\b(where|find|see|read|access|get to|look at|copy|show)\b/], 'TRANSCRIPTS'],
  // Roland, 12 Oct 2026: "How do I get a CSV I exported from a Linked Helper campaign off the machine and onto my
  // own computer?" - and the other way, a file onto the machine. Section "Getting a file on or off your machine"
  // in OPEN YOUR LINKED HELPER MACHINE (Guy, 29 Nov 2026). FIRST: it must beat the portal-export alias below,
  // which fences "machine" out but would otherwise never see this question.
  [[/\b(files?|csv|exports?|exported|backups?|lhd2)\b/, /\b(machine|vps|server)\b/, /\b(off|onto|on to|to my|from my|get|move|copy|download\w*|upload\w*|put|arrive\w*)\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  // Matthew, 13 Oct 2026: "Which Settings section or field in the portal edits the scoring Purpose row (the text
  // the scorer reads first)?" - the "What's the overall purpose of your scoring?" box at the top of Configure
  // Profile Scoring, written up in YOUR SCORING ATTRIBUTES ("Start with your purpose", Guy, 29 Nov 2026).
  [[/\bpurpose\b/, /\bscor\w*\b/], 'YOUR SCORING ATTRIBUTES'],
  // Sam, 17 Nov 2026: "How do I bulk import my existing LinkedIn connections (from the LinkedIn data export
  // Connections.csv, ~4,500 people) into Wingguy, without them all landing in the pipeline as new connections
  // dated today?" - answered since 26 Nov: a linked LinkedIn brings every connection in as a CONTACT, and
  // YOUR CONTACTS says so ("Thinking of uploading your LinkedIn connections file?", Guy, 27 Nov 2026).
  // Steve's 16 Nov question - DM those connections with a specific offer - is a broadcast and still NOT
  // covered, so messaging words are fenced out and it stays a miss. FIRST: the aliases below fence
  // "import" and "connections.csv" out.
  [[/^(?![\s\S]*\b(machine|linked ?helper|lh|campaigns?|dm|dms|messag\w*|offers?)\b)/, /\b(import\w*|upload\w*|bulk\S*|load\w*|bring in)\b/, /\blinkedin\b/, /\bconnections?\b/], 'YOUR CONTACTS'],
  // Sam, 17 Nov 2026: "How do I export all my Wingguy contacts/leads to a CSV or spreadsheet?" - the portal's
  // Export All to CSV button, topic EXPORTING YOUR PEOPLE (was EXPORTING YOUR CONTACTS until 26 Nov 2026). NOT for getting a file off the Linked Helper
  // machine (Roland), nor for loading a Connections.csv INTO Wingguy (Sam - the alias above; Steve - still a
  // gap), so both are fenced out here.
  // FIRST in the list: his question lists "phone" among the columns, which the phone alias below would take.
  [[/^(?![\s\S]*\b(machine|linked ?helper|lh|import\w*|bulk\S*|upload\w*|connections\.csv)\b)/, /\b(export\w*|csv|spreadsheets?|excel|download\w*)\b/, /\b(contacts?|leads?|list|people|everyone|connections?)\b/], 'EXPORTING YOUR PEOPLE'],
  // Contacts (Guy, 26 Nov 2026): Wingguy holds contacts as well as leads, with Import contacts, Add a contact
  // and one search - topic YOUR CONTACTS. Two questions no title word answers: getting an address book IN
  // ("import", "upload" - fenced out of the export alias above), and what a contact is next to a lead.
  // Loading a LinkedIn Connections.csv, or anything on the Linked Helper machine, is still not covered, so it
  // is fenced out here too and stays a miss.
  [[/^(?![\s\S]*\b(machine|linked ?helper|lh|connections\.csv|campaigns?)\b)/, /\b(import\w*|upload\w*|bring in|load)\b/, /\b(contacts?|address ?book|google|outlook|icloud|vcards?|phone)\b/], 'YOUR CONTACTS'],
  [[/\bleads?\b/, /\bcontacts?\b/, /\b(difference|different|versus|vs|or)\b/], 'YOUR CONTACTS'],
  // "how do I add a contact" / "what is a contact": the title says CONTACTS and scoring is on whole words, so
  // the singular missed. Kept to adding and to the bare question - "contact" is also a verb ("how do I contact Guy").
  [[/\b(add\w*|sav(e|ing))\b/, /\bcontacts?\b/], 'YOUR CONTACTS'],
  [[/\bwhat(.?s| is| are) (a )?contacts?\b/], 'YOUR CONTACTS'],
  // "how do I add a lead" was a gap for the same whole-word reason (the title says LEADS). NEW LEADS is the
  // topic that says how a person gets in by hand, and how a contact becomes a lead.
  [[/\badd\w*\b/, /\bleads?\b/, /^(?![\s\S]*\b(campaigns?|search\w*|linked ?helper|machine|top ?up)\b)/], 'NEW LEADS'],
  // The browser extension (10 Nov 2026): Paul "add Wingguy Chrome extension to chrome", "chrome extension",
  // Roland "extension". The panel's own error keeps its topic, so it sits first.
  [[/couldn.?t reach wingguy/], '"COULDN'],
  // Roland, 12 Nov 2026: the browser's own error, shown raw in the panel - "The message port closed
  // before a response was received". Above the extension alias, which his question also matches.
  [[/message port|port closed|context invalidated/], '"COULDN'],
  // Roland, 23 Nov 2026: "Can I use /wg and the Wingguy extension on my phone (LinkedIn mobile app or
  // mobile browser) when I am at an event without my laptop, or is it desktop Chrome or Edge only?"
  // Above the extension alias, which his question also matches. The first pattern keeps a question
  // about a phone CALL (its transcript) on the PHONE CALLS topic.
  [[/^(?![\s\S]*\b(calls?|called|calling|transcripts?|record\w*)\b)/, /\b(phones?|mobiles?|iphone|android|ipad|tablet)\b/, /\b(wg|wingguy|extensions?|linkedin|browser|chrome|edge|laptop|events?)\b/], 'WINGGUY ON YOUR PHONE'],
  [[/\bwithout\b/, /\b(laptop|computer)\b/], 'WINGGUY ON YOUR PHONE'],
  // Two Learning gaps written 16 Nov 2026.
  // Dean: "reconnect" - the Reconnect list had a tour beat but no topic. "Reconnect" is also what a
  // client says about a dropped mailbox or the machine page, so those two are caught first.
  [[/\breconnect\w*\b/, /\b(mailbox|e-?mails?|outlook|gmail|calendar)\b/], 'YOUR MAILBOX SAYS'],
  [[/\breconnecting\b/, /\b(page|tab|machine|screen)\b/], 'OPEN YOUR LINKED HELPER MACHINE'],
  // 23 Nov 2026: "how does Reconnect work?" tied 1-1 on title words with the Linked Helper basics topic
  // ("...the loop that makes them work") and lost on file order; "explain how Reconnect works" went to
  // SETTING UP WINGGUY ("where it works"). Guy's all-clients email tells clients to ask exactly that.
  // The first pattern keeps "how do I reconnect my connector / extension / machine" out of it.
  [[/^(?![\s\S]*\b(connector|claude|extension|machine|linked ?helper|lh|vps|key)\b)/, /\breconnect\b/, /\b(works?|explain|list|past|old|connections?|conversations?|is)\b/], 'YOUR RECONNECT LIST'],
  // Rick: "filter my search for people with more than 20 years' experience and 5 years in their
  // current role, to top up my campaign" (was pulled to the top-up topic) and "a search of members
  // of a specific LinkedIn group".
  [[/\byears?\b/, /\b(experience|role|position)\b/], 'NARROWING A SEARCH'],
  [[/\bgroups?\b/, /\b(linkedin|search(es)?|members?)\b/], 'NARROWING A SEARCH'],
  [[/\b(extensions?|add-?on|plug-?in)\b/], 'THE BROWSER EXTENSION'],
  [[/\b(install|add|get|update|updating)\b/, /\b(chrome|edge|browser)\b/], 'THE BROWSER EXTENSION'],
  // Three Learning gaps written 10 Nov 2026 - each original question was being pulled elsewhere by an
  // alias below ("boolean", "campaign" + "two/several"), so these sit at the TOP.
  // Roland: "what connection acceptance rate should I expect ... how long before it is fair to judge it?"
  [[/\bacceptance\b/], 'YOUR ACCEPTANCE RATE'],
  [[/\baccept(s|ed|ing)?\b/, /\b(rate|per ?cent|percentage|expect|judge)\b/], 'YOUR ACCEPTANCE RATE'],
  // Dean: "several Boolean searches (segments) in my campaign at the same time, or one at a time?"
  [[/\b(several|multiple|many|two|three)\b/, /\bsearch(es)?\b/], 'SEVERAL SEARCHES IN ONE CAMPAIGN'],
  [[/\bsegments?\b/], 'SEVERAL SEARCHES IN ONE CAMPAIGN'],
  // Steve: "/wg on first-level connections I'm already in conversation with ... typing WG does nothing"
  [[/\bwg\b/, /\b(existing|already|conversations?|first.level|1st|nothing|not working)\b/], '/WG ON PEOPLE'],
  // Dean, 22 Nov 2026: "Do I need to set Tags on the invite step of my Linked Helper campaign?" - the Tags
  // box he met while cloning. Answered in the second-campaign topic (Wingguy goes by the campaign's name).
  // Above the invite-note alias, which "what do I put in the Tags box on the invite step" also matches.
  // "tag" alone is NOT a key - "tag this lead" is Wingguy's own tagging, a different thing.
  [[/\btags?\b/, /\b(invites?|invitations?|steps?|linked ?helper|lh|clon\w+)\b/], 'A SECOND LINKED HELPER CAMPAIGN'],
  // Roland, 22 Nov 2026: "How many thanks-for-connecting or follow-up messages can I safely send per day by
  // hand with /wg, when I have a backlog of 70+?" - answered in THANKS FOR CONNECTING (20 to 30 a day).
  // "how many" must sit with message + a per-day/safety word, so "how many people are in my campaign" misses.
  [[/\bhow many\b/, /\bmessag\w+\b/, /\b(day|daily|safe|safely|limits?)\b/], 'THANKS FOR CONNECTING'],
  [[/\bbacklog\b/, /\b(messag\w+|thank\w*|connections?|accept\w+)\b/], 'THANKS FOR CONNECTING'],
  // the note that rides on the connection request: "connection request note", "invite wording",
  // "what should the note on my connection request say?", "what do I write in my invite"
  [[/\b(connection requests?|invites?|invitations?)\b/, /\b(notes?|wording|text|message|say|write|put)\b/], 'THANKS FOR CONNECTING'],
  // the client's own Anthropic key (13 Oct 2026): "how do I set up my Anthropic account?", "what's
  // the Anthropic console?", "where do I get an API key?" - none of those say "Claude key". Anthropic
  // only ever comes up in this context; "api" must sit with "key"/"keys" so "API" alone stays a miss.
  [[/\banthropic\b/], 'YOUR CLAUDE KEY'],
  [[/\bapi\b/, /\bkeys?\b/], 'YOUR CLAUDE KEY'],
  // the Linked Helper licence (28 Oct 2026): "is my Linked Helper licence OK?", "my licence expires
  // in 1 day" - Alex Solti's Claude read that line off his screen after he had bought and told him
  // his campaign would stop. No title says "licence"; the trial topic is where it is answered.
  [[/\b(licen[cs]es?|subscription)\b/, /\b(linked ?helper|lh|expir\w*|trial|ok|bought|buy|renew\w*)\b/], 'LINKED HELPER - THE TRIAL'],
  // choosing who to search for (5 Nov 2026): "help me work out who to search for", "who should I search
  // for next on LinkedIn", "help me write a boolean search". The title says "audience", which nobody types.
  // Sits ABOVE the top-up aliases so "who do I search for to add to my campaign" lands on the thinking,
  // not the plumbing.
  [[/\bwho\b/, /\bsearch(ing)?\b/], 'FINDING YOUR AUDIENCE WITH CLAUDE'],
  [[/\bbooleans?\b/], 'FINDING YOUR AUDIENCE WITH CLAUDE'],
  // topping up the campaign (5 Nov 2026): "show me how to top up my campaign", "how do I top up?", "add a new
  // search to Linked Helper", "my campaign has run out of people". The title deliberately avoids the word "top"
  // - "keep on top of follow-ups" was scoring onto it and stealing the daily list - so the subject is keyed here.
  [[/\btop(ping|ped)?\b/, /\bup\b/], 'KEEPING YOUR CAMPAIGN FED'],
  [[/\bsearch(es)?\b/, /\b(add|new|another|fresh|more|paste)\b/, /\b(campaign|linked ?helper|lh)\b/], 'KEEPING YOUR CAMPAIGN FED'],
  [[/\b(run|ran|running) out\b/, /\b(people|campaign|queue|invites?)\b/], 'KEEPING YOUR CAMPAIGN FED'],
  // a second campaign / cloning (9 Nov 2026): four clients in three weeks - Alex "how do I clone a campaign",
  // Roland "a cloned campaign", Joshua "which options to tick in the Clone campaign dialog", Dean "several
  // searches at once". BELOW the top-up aliases on purpose: "add another search to my campaign" is a top-up.
  [[/\bclon(e|es|ed|ing)\b/], 'A SECOND LINKED HELPER CAMPAIGN'],
  // Linked Helper's own words for the pacing settings, which that topic explains: "bunch size", "timeout between bunches"
  [[/\bbunch(es)?\b/], 'A SECOND LINKED HELPER CAMPAIGN'],
  [[/\b(second|2nd|another|two|multiple|several)\b/, /\bcampaigns?\b/], 'A SECOND LINKED HELPER CAMPAIGN'],
  // RECOMMENDING WINGGUY (Guy, 30 Nov 2026). Nobody types the title: they ask "how do I refer someone to Guy",
  // "what do I get for referring someone", "is there a referral discount", "someone I met wants Wingguy".
  // Before this topic those landed on NEW LEADS, WINGGUY LEARNING or nothing. LAST on purpose - every older
  // alias still wins. "recommend ... wingguy" is ordered so "what does Wingguy recommend for X" is left alone;
  // "how do I get more referrals" (the networking kind) is left alone too - it needs a rate/discount word.
  [[/\b(recommend\w*|refer|refers|referr\w*)\b[\s\S]*\b(wingguy|guy)\b/], 'RECOMMENDING WINGGUY'],
  [[/\btell\w*\b[\s\S]*\b(friend|friends|others|someone|people|colleague)\b[\s\S]*\bwingguy\b/], 'RECOMMENDING WINGGUY'],
  [[/\bintroduc\w*\b[\s\S]*\bto guy\b/], 'RECOMMENDING WINGGUY'],
  [[/\b(he|she|they|someone|friend|colleague|client|contact|person)\b[\s\S]*\b(wants?|interested in|keen on|ask(ed|ing) about)\b[\s\S]*\bwingguy\b/], 'RECOMMENDING WINGGUY'],
  [[/\b(refer|refers|referr\w*)\b/, /\b(discount|fee|rate|reward|cheaper|price|cost|credit|three|someone)\b/], 'RECOMMENDING WINGGUY'],
  [[/^(?![\s\S]*\b(acceptance|reply|response)\b)/, /\b(lower|reduced|cheaper)\b/, /\b(rate|fee|price)\b/], 'RECOMMENDING WINGGUY'],
  // NETWORKING WITHOUT AN AGENDA (Guy, 30 Nov 2026): "I get nervous on calls" landed on PHONE CALLS, "should I
  // pitch on a call" on BEFORE EVERY CALL. "elevator pitch" is fenced out - that is WHAT DO YOU DO.
  [[/^(?![\s\S]*\belevator\b)/, /\b(nervous|nerves|anxious|awkward|pitch|pitching|salesy|agenda)\b/], 'NETWORKING WITHOUT AN AGENDA'],
  [[/\bsell(ing)?\b/, /\b(call|calls|meeting|meetings|zoom)\b/], 'NETWORKING WITHOUT AN AGENDA'],
  [[/\bbefore (i|you|we) need\b/], 'NETWORKING WITHOUT AN AGENDA'],
  // THE FIRST MEETING (4 Dec 2026): the client email "Hints and tips for your next online meeting" ends on
  // "Ask Wingguy: the first meeting", which tied on "the" + "meeting" and was served BEFORE EVERY CALL.
  [[/\bfirst meeting\b/], 'THE FIRST MEETING'],
  // I ALREADY HAVE A CRM (Guy, 8 Dec 2026): Joe Papadatos asked "how does it differ from HubSpot?" on a sales
  // call, and Guy now types that live with whatever CRM the person names. A named CRM is the subject by itself.
  // Bare "crm" is NOT a key - "Your CRM" is a tab in the portal, so it needs a comparing word beside it.
  // LAST on purpose: "export my people to HubSpot" stays with the export alias.
  [[/\b(hubspot|salesforce|activecampaign|active campaign|pipedrive|zoho|keap|monday\.com|dynamics 365)\b/], 'I ALREADY HAVE A CRM'],
  [[/\bcrms?\b/, /\b((have|use|using|got|keep) (a|an|my own|our own|another) crm|differen\w*|differs?|compar\w*|versus|vs|instead of|replac\w*|as well as|own crm|another crm|other crms?)\b/], 'I ALREADY HAVE A CRM'],
  // The word CRM is now in a title, so a question about the portal's Your CRM tab with no other title word
  // would score onto the comparison topic ("how do I add a person in Your CRM" did). Send those where the
  // tab is explained: adding someone is NEW LEADS, everything else in the tab is YOUR CONTACTS.
  [[/\b(in|into|to|on|from|inside) (your|my|the) crm\b/, /\b(add|adding|put|enter)\b/], 'NEW LEADS'],
  [[/\b(in|into|to|on|from|inside) (your|my|the) crm\b|\bcrm (tab|page|screen|box|list)\b/], 'YOUR CONTACTS'],
];

function findPlaybookTopic(topics, query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return null;
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !MATCH_STOPWORDS.has(w));
  // words are [a-z0-9]+ by construction, so they need no escaping inside the pattern
  const wordRes = words.map((w) => new RegExp(`\\b${w}\\b`));
  let best = null;
  let bestScore = 0;
  for (const t of topics) {
    const title = t.title.toLowerCase();
    let score = title.includes(q) ? 100 : 0;
    for (const re of wordRes) if (re.test(title)) score += 1;
    if (score > bestScore) { bestScore = score; best = t; }
  }
  if (bestScore >= 100) return best;
  for (const [res, prefix] of TOPIC_ALIASES) {
    if (!res.every((re) => re.test(q))) continue;
    const aliased = topics.find((t) => t.title.toUpperCase().startsWith(prefix));
    if (aliased) return aliased;
  }
  return bestScore > 0 ? best : null;
}

// Short names for the "other topics" line — the part of each title before its " - ".
function playbookShortNames(topics, exclude) {
  return topics
    .filter((t) => t !== exclude)
    .map((t) => t.title.split(' - ')[0].toLowerCase())
    .join('; ');
}

// ---------------------------------------------------------------------------
// The TOUR (the conductor) — designed with Guy 2026-08-05.
//
// The playbook is a library with a good librarian; a brand-new client needs a tour guide who
// knows the route, not just the rooms. The route + Guy's transitions live in docs/client-tour.md
// (beats are `## ` headings, same splitter as the playbook, read fresh per call). The bookmark is
// per-client BY BEAT NAME (wingguyLearningStore), so beats can be edited/reordered/inserted at
// any time without scrambling anyone's place. Two modes, deliberately distinct:
//   status  ("where are we up to?") — the client ritual phrase: summary + nudge + an OFFER of the
//           next beat. Serves nothing, stamps nothing — asking twice must not advance the tour.
//   advance ("continue")            — serves the next unserved beat and stamps it.
// Questions never advance the tour; detours don't move the bookmark. A beat covered early in a
// detour is still served in sequence later — hearing it twice is teaching, not a bug.
// ---------------------------------------------------------------------------

const TOUR_PATH = path.join(__dirname, '..', 'docs', 'client-tour.md');

function loadTour() {
  const raw = fs.readFileSync(TOUR_PATH, 'utf8');
  const sections = raw.split(/^## /m); // sections[0] = the conductor contract (not served)
  return sections.slice(1).map((sec) => {
    const body = ('## ' + sec).trim();
    const title = body.split('\n')[0].replace(/^##\s*/, '').trim();
    return { title, body };
  });
}

const TOUR_STATUS_EXACT = /^(tour|the tour|tour status|where (are we|am i) up to\??|where (are we|am i)\??|getting started)$/i;
const TOUR_STATUS_PHRASE = /\bwhere (are we|am i) up to\b/i;
const TOUR_ADVANCE = /^(continue|continue the tour|keep going|next beat|carry on|let's continue|lets continue|go on|start the tour|begin the tour|take me through getting started|start getting started)$/i;
// "EXPLAIN THIS BETTER" (10 Nov 2026, Guy's sentence). A gap only catches a question with no
// answer; an answer that was given but did not land reached Guy only if the client emailed him.
// The client says the sentence, their Claude writes Guy the detail (explain_better=...). The
// sentence is in content/client-phrases.json, and this door is for the Claude that passes the
// sentence in as a topic instead: it must be told what to send, never served a topic or logged
// as a gap.
const EXPLAIN_BETTER_SAY = 'can you ask Guy to explain this better in future?';
const EXPLAIN_BETTER_ASK = /\bask\s+guy\b[^.?!]*\bexplain|\bexplain(ed)?\s+(this|that|it)\s+better\b|\bbetter\s+explanation\b|\b(that|this|it)\s+(did\s*n[o']?t|didnt|does\s*n[o']?t|doesnt)\s+help\b/i;
const wantsExplainBetter = (q) => EXPLAIN_BETTER_ASK.test(String(q || ''));
const EXPLAIN_BETTER_HOWTO =
  'To pass this on to Guy, call wingguy_learn again with explain_better="..." - a write-up for Guy with as much detail as you have from this chat: ' +
  'what the user asked, in their own words; what they were trying to get done; which answer they were given (put the topic title in about_topic); ' +
  'what was unclear, wrong or missing; what they actually saw on their screen, if it did not match; and what would have helped. ' +
  'If you do not know what was unclear, ask the user one short question first - Guy can only fix what he can see.';
const EXPLAIN_BETTER_OFFER =
  `End your answer with this one line, on its own, word for word: _Not clear? Say "${EXPLAIN_BETTER_SAY}" and Guy will hear about it._`;

const wantsTourStatus = (q) => TOUR_STATUS_EXACT.test(q) || TOUR_STATUS_PHRASE.test(q);
const wantsTourAdvance = (q) => TOUR_ADVANCE.test(q);

// One compact line of what's actually connected — the "learned AND set up" half of the summary.
function connectionsLine(s) {
  if (!s) return '';
  const bits = [
    `calendar ${s.hasCalendar ? 'connected' : 'not yet connected'}`,
    `email ${s.hasMailbox ? 'connected' : 'not yet connected'}`,
    `transcripts ${s.hasFathom ? 'flowing' : 'not yet flowing'}`,
  ];
  return `On the practical side: ${bits.join(', ')}.`;
}

async function runTourStatus(tenant) {
  let beats;
  try {
    beats = loadTour();
  } catch (e) {
    return { text: `Couldn't read the tour (${e.message}).`, isError: true };
  }
  const [servedNames, nudge, s] = await Promise.all([
    learning.servedBeats(tenant),
    learning.activeNudge(tenant),
    resolveState(tenant).catch(() => null),
  ]);
  const servedSet = new Set(servedNames);
  const done = beats.filter((b) => servedSet.has(b.title));
  const next = beats.find((b) => !servedSet.has(b.title));

  const parts = [];
  parts.push(`**Where we're up to${s && s.name ? ', ' + s.name : ''}:**`);
  parts.push('');
  if (!done.length) {
    parts.push("We haven't started yet. Say **\"continue\"** and I'll take you through it a piece at a time, starting with how you and I work together - then Guy's whole method, each step landing on something to actually do.");
  } else {
    const recent = done.slice(-3).map((b) => b.title.split(' - ')[0].toLowerCase());
    parts.push(`You're ${done.length} of ${beats.length} beats into getting started. ${done.length === beats.length ? 'That\'s the whole tour done.' : `So far we've covered ${recent.join(', ')}${done.length > 3 ? ' (among others)' : ''}.`}`);
  }
  const conn = connectionsLine(s);
  if (conn) parts.push(conn);
  parts.push('');
  if (nudge) {
    parts.push(`**Guy mentioned something for you:** ${nudge.note} - want to look at that first?`);
    if (next) parts.push(`Otherwise${done.length ? ' the next beat is' : ' we can start with'} **${next.title.toLowerCase()}** - just say "continue".`);
  } else if (next) {
    parts.push(done.length
      ? `Next up: **${next.title.toLowerCase()}** - say "continue" whenever you're ready.`
      : `Say **"continue"** and we'll take the first beat: **${next.title.toLowerCase()}**.`);
  } else {
    parts.push('Nothing left on the tour - but everything stays on hand. Ask me anything, any time.');
  }
  parts.push('');
  parts.push("And you never have to follow the order - ask me anything at all, whenever it comes up.");

  const footer = [
    '---',
    'TOUR STATUS - present the above as Guy\'s assistant speaking. Nothing was served or advanced by this call.',
    'If they want the nudge, serve its subject from the library (topic="..."). If they want to proceed, call again with topic="continue". Questions never advance the tour.',
  ].join('\n');
  return withMemoryFooter({ text: `${parts.join('\n')}\n\n${footer}` });
}

async function runTourAdvance(tenant) {
  let beats;
  try {
    beats = loadTour();
  } catch (e) {
    return { text: `Couldn't read the tour (${e.message}).`, isError: true };
  }
  const servedNames = await learning.servedBeats(tenant);
  const servedSet = new Set(servedNames);
  const next = beats.find((b) => !servedSet.has(b.title));
  if (!next) {
    return withMemoryFooter({
      text:
        "**That's the whole tour - you've been through every beat.** From here it's all on hand whenever you need it: ask me anything in your own words, or \"where are we up to?\" any time for a bearings check.\n\n---\nTour complete. The library (the topic map) remains available as normal.",
    });
  }
  await learning.stamp(tenant, 'beat', next.title);
  const nudge = await learning.activeNudge(tenant);
  const idx = beats.indexOf(next) + 1;

  const footer = [
    '---',
    `That's Guy speaking - present it as his words, essentially as written. Tour beat ${idx} of ${beats.length}.`,
    'ONE beat per sitting: check they\'re with you, take questions for as long as they like (questions never advance the tour), and when the thread winds down, offer to continue - topic="continue" serves the next beat.',
    'They\'re never trapped in the order: any question can be answered from the library at any time (call with topic="...").',
    nudge ? `A nudge from Guy is still open for them: "${nudge.note}" - mention it naturally when the moment fits.` : '',
  ].filter(Boolean).join('\n');
  return withMemoryFooter({ text: `${next.body}\n\n${footer}` });
}

// How much of each transcript to hand over. Capped hard: several full transcripts would swamp the
// context. The END of a call is where "have a look at X before next time" lives, so we take the
// tail — and say so, rather than letting the reader assume they saw the whole thing.
const NUDGE_TRANSCRIPT_TAIL = 6000;

/** Recent calls with actual coaching CLIENTS, with transcript tails, for nudge proposals. */
async function runProposeNudges(args) {
  const days = Math.min(Math.max(Number(args.days) || 14, 1), 90);
  const db = require('./recallWebhookDb');

  let clients = [];
  try {
    clients = (await clientService.getAllActiveClients()) || [];
  } catch (e) {
    return { text: `Couldn't read the client roster (${e.message}).`, isError: true };
  }
  const others = clients.filter((c) => c.clientId !== TENANT);
  if (!others.length) return { text: 'No other active clients on the roster to propose nudges for.' };

  let meetings = [];
  try {
    meetings = (await db.listMeetingsForCoach(TENANT, { limit: 60 })) || [];
  } catch (e) {
    return { text: `Couldn't read your meetings (${e.message}).`, isError: true };
  }
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const recent = meetings.filter((m) => {
    const when = m.meeting_start || m.created_at;
    return when && new Date(when).getTime() >= cutoff;
  });
  if (!recent.length) return { text: `No meetings in your transcript store in the last ${days} days.` };

  // Match each meeting to a client by participant email first (exact), then by name in the
  // participants or the title. Email is the trustworthy one; name matches are flagged as such.
  const matched = [];
  for (const m of recent) {
    let participants = [];
    try { participants = (await db.getParticipantsForMeeting(m.id)) || []; } catch (_e) { /* title-only match */ }
    const emails = participants.map((p) => String(p.verified_email || '').toLowerCase()).filter(Boolean);
    const names = participants.map((p) => String(p.verified_name || '').toLowerCase()).filter(Boolean);
    const title = String(m.title || '').toLowerCase();

    for (const c of others) {
      const cEmail = String(c.clientEmailAddress || '').toLowerCase().trim();
      const first = String(c.clientFirstName || '').toLowerCase().trim();
      const full = String(c.clientName || '').toLowerCase().trim();
      let how = null;
      if (cEmail && emails.includes(cEmail)) how = 'email';
      else if (full && (names.some((n) => n === full) || title.includes(full))) how = 'name';
      else if (first && first.length > 2 && names.some((n) => n.startsWith(first + ' '))) how = 'name';
      if (how) { matched.push({ meeting: m, client: c, how }); break; }
    }
  }
  if (!matched.length) {
    return {
      text:
        `Found ${recent.length} meeting(s) in the last ${days} days but none matched a client on your roster ` +
        '(matching is on participant email, then name). Nothing to propose - set a nudge by hand with client="..." set_nudge="...".',
    };
  }

  // Newest call per client only: the last thing Guy said to them is the live promise.
  const perClient = new Map();
  for (const row of matched) {
    const prev = perClient.get(row.client.clientId);
    const when = new Date(row.meeting.meeting_start || row.meeting.created_at).getTime();
    if (!prev || when > prev.when) perClient.set(row.client.clientId, { ...row, when });
  }

  const blocks = [];
  for (const row of perClient.values()) {
    let full = null;
    try { full = await db.getMeetingById(row.meeting.id); } catch (_e) { /* fall through to no-transcript */ }
    const text = full && full.transcript_text ? String(full.transcript_text) : '';
    const nudge = await learning.activeNudge(row.client.clientId);
    const head = [
      `### ${row.client.clientName || row.client.clientId} (${row.client.clientId}) - "${row.meeting.title || 'untitled'}", ${String(row.meeting.meeting_start || row.meeting.created_at).slice(0, 10)} [matched on ${row.how}]`,
      nudge ? `Existing nudge (would be replaced): "${nudge.note}"` : 'No nudge currently set.',
    ];
    if (!text.trim()) {
      head.push('_No transcript body stored for this meeting - nothing to read._');
    } else {
      const tail = text.length > NUDGE_TRANSCRIPT_TAIL ? text.slice(-NUDGE_TRANSCRIPT_TAIL) : text;
      head.push(text.length > NUDGE_TRANSCRIPT_TAIL
        ? `_Last ${NUDGE_TRANSCRIPT_TAIL} characters of ${text.length} (the end of the call, where next-steps usually land):_`
        : '_Full transcript:_');
      head.push('```\n' + tail + '\n```');
    }
    blocks.push(head.join('\n'));
  }

  const footer = [
    '---',
    'READ each transcript for anything Guy told that client to look at, learn, read or think about before next time - a promise he already made out loud. Ignore operational to-dos (send me the URL, book the room); this is only about what they should LEARN next.',
    'Then propose ONE nudge per client, in Guy\'s voice, one sentence, as he would say it to them - e.g. "have a look at the transcripts side, April is about to fill your diary". Show him the proposals and the line each came from.',
    'Store ONLY what he approves: wingguy_learn with client="..." set_nudge="..." (add nudge_topic="..." with a topic\'s title words so it retires itself once served).',
    'Where the call suggests nothing worth learning next, say so for that client rather than inventing one. A nudge nobody needs is worse than no nudge.',
    'Transcript tails only - if a promise looks truncated, say so rather than guessing at it.',
  ].join('\n');

  return { text: `**Nudge proposals from your last ${days} days of client calls**\n\n${blocks.join('\n\n')}\n\n${footer}` };
}

// Coach-only doors: "where's Rick up to?", nudges, and the gap list. Client-facing text never
// leads here — these answer GUY, in Guy's own chat.
async function runLearnOwnerDoor(args, tenant) {
  if (tenant !== TENANT) {
    return { text: 'That part of Wingguy Learning is Guy\'s own door. Ask me for a topic, or "where are we up to?" for the tour.', isError: true };
  }

  // "What should I be nudging people about?" — harvested from Guy's own calls.
  //
  // Guy runs back-to-back and will never dictate a nudge between meetings. But if he told Rick on
  // the call to look at something, he has ALREADY said it — it's in the transcript. So this door
  // does the mechanical half (find recent calls with actual coaching CLIENTS, pull the transcript)
  // and hands the reading to the ambient Claude, which proposes a nudge per client for Guy to
  // approve. Deliberately proposal-only: nothing is stored until Guy says yes and set_nudge runs.
  if (args.propose_nudges) return runProposeNudges(args);

  // The gap list needs no client arg.
  if (args.gaps && !args.client) {
    const [rows, reps] = await Promise.all([learning.gaps(null, 90), learning.reports(null, 90)]);
    if (!rows.length && !reps.length) return { text: 'Nothing logged in the last 90 days - no question Wingguy Learning couldn\'t answer, and nobody asked for a better explanation.' };
    const day = (at) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? String(at).slice(0, 10) : d.toISOString().slice(0, 10); };
    const parts = [];
    if (reps.length) {
      const lines = reps.slice(0, 20).map((r) => `- [${day(r.at)}] ${r.tenant_id} - ${r.kind === 'pushback' ? 'their Claude saw it not land' : 'asked for a better explanation'} - about "${r.key}":\n  ${String(r.detail || '').replace(/\s+/g, ' ')}`);
      parts.push(`**Answered, but it didn't land (last 90 days, ${reps.length} total):**\n${lines.join('\n')}`);
    }
    if (rows.length) {
      const lines = rows.slice(0, 40).map((r) => `- [${day(r.at)}] ${r.tenant_id}: "${r.key}"`);
      parts.push(`**Questions Wingguy Learning couldn't answer (last 90 days, ${rows.length} total):**\n${lines.join('\n')}`);
    }
    return { text: `${parts.join('\n\n')}\n\n---\nThe first list is topics to REWRITE (the write-up says what was unclear). The second is verbatim asks that hit the no-match branch or were flagged not-covered - recurring ones are topics waiting to be written.` };
  }

  // Resolve which client Guy means.
  const q = String(args.client || '').trim().toLowerCase();
  if (!q) return { text: 'Which client? Pass client="name or id" (plus set_nudge / clear_nudge / gaps as needed).', isError: true };
  let matches = [];
  try {
    const all = await clientService.getAllActiveClients();
    matches = (all || []).filter((c) => {
      const hay = `${c.clientId || ''} ${c.clientName || ''} ${c.clientFirstName || ''} ${c.clientLastName || ''}`.toLowerCase();
      return hay.includes(q);
    });
  } catch (e) {
    return { text: `Couldn't read the client roster (${e.message}).`, isError: true };
  }
  if (!matches.length) return { text: `No active client matching "${args.client}".`, isError: true };
  if (matches.length > 1) {
    return { text: `More than one client matches "${args.client}": ${matches.map((c) => c.clientId).join(', ')}. Say which.`, isError: true };
  }
  const target = matches[0];
  const targetId = target.clientId;

  if (args.clear_nudge) {
    const had = await learning.clearNudge(targetId);
    return { text: had ? `Cleared ${target.clientName || targetId}'s nudge - the tour's next beat is back to being the default.` : `${target.clientName || targetId} had no active nudge.` };
  }
  if (args.set_nudge) {
    const ok = await learning.setNudge(targetId, args.set_nudge, args.nudge_topic || null, TENANT);
    if (!ok) return { text: 'Couldn\'t store the nudge (store unavailable?).', isError: true };
    return {
      text:
        `Nudge set for ${target.clientName || targetId}. Next time they ask "where are we up to?" they'll hear:\n\n` +
        `> **Guy mentioned something for you:** ${args.set_nudge} - want to look at that first?\n\n` +
        (args.nudge_topic ? `It retires itself once the "${args.nudge_topic}" topic is actually served to them, or when you set/clear the next one.` : 'It stays until you set another or clear it (clear_nudge=true).'),
    };
  }

  // Default: the progress report.
  let beats = [];
  try { beats = loadTour(); } catch (_e) { /* tour file missing - report still works */ }
  const [servedNames, topics, nudge, gapsRows, s] = await Promise.all([
    learning.servedBeats(targetId),
    learning.topicServes(targetId),
    learning.activeNudge(targetId),
    learning.gaps(targetId, 90),
    resolveState(targetId).catch(() => null),
  ]);
  const parts = [];
  parts.push(`**${target.clientName || targetId} - Wingguy Learning progress**`);
  parts.push('');
  parts.push(beats.length
    ? `Tour: ${servedNames.length} of ${beats.length} beats. ${servedNames.length ? `Covered: ${servedNames.map((n) => n.split(' - ')[0].toLowerCase()).join('; ')}.` : 'Not started.'}`
    : `Tour: ${servedNames.length} beats stamped (tour file unavailable to compare against).`);
  if (topics.length) {
    parts.push(`Topics they pulled on their own: ${topics.slice(0, 8).map((t) => `${t.key.split(' - ')[0].toLowerCase()}${t.times > 1 ? ` (x${t.times})` : ''}`).join('; ')}.`);
  } else {
    parts.push('No library topics pulled outside the tour yet.');
  }
  parts.push(connectionsLine(s) || 'Connection state unavailable.');
  parts.push(nudge ? `Active nudge: "${nudge.note}"${nudge.topic_hint ? ` (retires on topic: ${nudge.topic_hint})` : ''}.` : 'No active nudge.');
  if (gapsRows.length) parts.push(`Asked and NOT covered (${gapsRows.length}): ${gapsRows.slice(0, 5).map((g) => `"${g.key}"`).join('; ')}.`);
  return { text: parts.join('\n') };
}

const OPEN_MACHINE_TOPIC = /^OPEN YOUR LINKED HELPER MACHINE\b/i;
// "Get into my machine" and "access my VPS" are the same request as "open", but the title
// matcher scores them onto the SETTING IT UP topic (or nothing at all - no title says VPS).
// Only consulted for a client who has a link, so it cannot change anyone else's answer.
const OPEN_MACHINE_ASK = /\b(open|get (in ?to|on ?to)|access|connect to|log ?in ?to|remote (in ?to|on ?to))\b.*\b(machine|vps|server|linked ?helper)\b/i;

// A client whose link will NOT open needs the "If it doesn't open" help, not the same link again.
// David Gould, 5 Dec 2026: "Why won't my Linked Helper machine load? ... Error 1033 Cloudflare Tunnel
// error" was handed his link back, and his Claude logged a gap. The same for a file on or off the
// machine - that section lives in the topic too. These asks skip the link and get the written topic.
const MACHINE_NEEDS_TOPIC = /\b(1033|cloudflare|tunnel|errors?|won'?t|will not|can'?t|cannot|doesn'?t|does not|isn'?t|not (load|open|work|connect|com)\w*|reconnecting|blank|black screen|stuck|no code|not allowed|files?|csv|lhd2)\b/i;

/** The caller's own machine link answer, or null when they have no link (or the lookup fails). */
async function machineLinkAnswer(tenant, ask = '') {
  if (MACHINE_NEEDS_TOPIC.test(String(ask))) return null;
  try {
    const me = await clientService.getClientById(tenant);
    if (!me || !me.machineLink) return null;
    const out = await require('./machineClipboardMcp').runOpenMachine({}, tenant);
    return out && !out.isError ? out.text : null;
  } catch (_e) {
    return null; // the written topic is still a true answer for most clients - never fail the serve
  }
}

async function runLearn(args = {}, tenant = TENANT) {
  // Guy's doors first - progress reports, nudges, the gap list.
  if (args.client || args.set_nudge || args.clear_nudge || args.gaps || args.propose_nudges) {
    return runLearnOwnerDoor(args, tenant);
  }

  // The ambient Claude reporting a gap it had to admit to the client. Log and get out of the way.
  if (args.not_covered) {
    await learning.stamp(tenant, 'gap', args.not_covered);
    return { text: 'Logged for Guy as a gap in Wingguy Learning. Nothing to show the user - carry on with the conversation.' };
  }

  const topicArg = String(args.topic == null ? '' : args.topic).trim();

  // An answer that was given but did not land. Two ways in: the client asked ("can you ask Guy to
  // explain this better in future?"), or their Claude saw it not land and says so (noticed=true).
  // Either way the client is told it went to Guy - nothing about their chat leaves quietly.
  if (args.explain_better) {
    const detail = String(args.explain_better).trim();
    const about = String(args.about_topic || '').trim() || (topicArg && !wantsExplainBetter(topicArg) ? topicArg : '');
    if (detail.length < 40) {
      return { text: `Not sent yet - that is too thin for Guy to act on. ${EXPLAIN_BETTER_HOWTO}`, isError: true };
    }
    const kind = args.noticed ? 'pushback' : 'unclear';
    const saved = await learning.stamp(tenant, kind, about || detail.slice(0, 120), detail);
    if (!saved) {
      return { text: 'That could not be saved for Guy just now. Tell the user plainly that it did not go through, and that the surest way is to email Guy what was unclear.', isError: true };
    }
    return {
      text: args.noticed
        ? "Passed to Guy. Tell the user in one line that you've let Guy know that explanation didn't land, so he can improve it - then carry on helping. If they are still stuck, point them to Guy; never fill the gap from general knowledge."
        : "Passed to Guy, with the detail. Tell the user in one or two lines: Guy will see exactly what wasn't clear and use it to improve the explanation for them and for everyone else. Do not promise when. If they need the answer today, the quickest way is to email Guy.",
    };
  }
  if (topicArg && wantsExplainBetter(topicArg)) {
    return { text: `Nothing has been sent to Guy yet. ${EXPLAIN_BETTER_HOWTO}` };
  }

  let pb;
  try {
    pb = loadPlaybook();
  } catch (e) {
    return { text: `Couldn't read the client playbook (${e.message}).`, isError: true };
  }

  // The tour: status is the ritual phrase and stamps nothing; advance serves the next beat.
  if (topicArg && wantsTourStatus(topicArg)) return runTourStatus(tenant);
  if (topicArg && wantsTourAdvance(topicArg)) return runTourAdvance(tenant);

  if (!topicArg) {
    let webPage = '';
    try { webPage = ` ${require('../utils/learnGuides').indexLinkLine()}`; } catch (_) { /* no guides file = no link */ }
    return withMemoryFooter({
      text:
        "**Wingguy Learning** - Guy's whole method, taught right here one topic at a time. Built from real client work, and it keeps growing - new topics land in every client's Wingguy automatically. Topics:\n" +
        pb.topics.map((t) => `- ${t.title}`).join('\n') +
        '\n\n---\nPick whichever fits the user\'s question and call again with topic="...", or topic="everything" for the whole playbook in one go. New or just curious? Start with the big picture.' + webPage + ' ' +
        "Call it **Wingguy Learning** when you present it - their training, built into Wingguy - never 'the playbook' or 'documentation'. These are Guy's words - serve them as his. If a question isn't covered by any topic, say so and point them to Guy rather than improvising.",
    });
  }

  if (wantsEverything(topicArg)) {
    let webPage = '';
    try { webPage = `${require('../utils/learnGuides').everythingLinkLine()}\n`; } catch (_) { /* no guides file = no link */ }
    return withMemoryFooter({
      text:
        `**Wingguy Learning - the whole course** - all ${pb.topics.length} topics, Guy's own words.\n\n` +
        pb.topics.map((t) => t.body).join('\n\n') +
        '\n\n---\n' +
        "That's all of Wingguy Learning - Guy speaking throughout, so present it as his words, not paraphrased into generic advice.\n" +
        webPage +
        'It is long. Unless they asked to read the lot end to end, lead with the map of topics and what each covers, then go deep on whatever they pick.\n' +
        "One exception to the first person: any claim about how good Wingguy itself is stays attributed to Guy (\"Guy reckons...\") - you praising your own drafting costs the client's trust and his vouching for it doesn't.\n" +
        "If they ask something Wingguy Learning doesn't cover, say so and point them to Guy - never fill the gap from general knowledge.",
    });
  }

  if (OPEN_MACHINE_ASK.test(topicArg)) {
    const linked = await machineLinkAnswer(tenant, topicArg);
    if (linked) {
      await learning.stamp(tenant, 'topic', 'OPEN YOUR LINKED HELPER MACHINE (web link)');
      return withMemoryFooter({ text: linked });
    }
  }

  const topic = findPlaybookTopic(pb.topics, topicArg);
  if (!topic) {
    // A miss IS the signal: this exact question is a playbook topic waiting to be written.
    await learning.stamp(tenant, 'gap', topicArg);
    return withMemoryFooter({
      text:
        `No topic matching "${topicArg}" in Wingguy Learning. It has:\n` +
        pb.topics.map((t) => `- ${t.title}`).join('\n') +
        "\n\n---\nIf none of these cover what the user asked, tell them Wingguy Learning doesn't cover it yet and to ask Guy - don't answer it from general knowledge. (This miss has been logged for Guy already.)",
    });
  }

  await learning.stamp(tenant, 'topic', topic.title);
  await learning.markNudgeDoneIfTopicMatches(tenant, topic.title);

  // A CLIENT WITH A WEB LINK GETS THEIR LINK, NOT THE ICON TOPIC (29 Sep 2026).
  // The night the web link went live, Guy typed "open my vps", his Claude came here (as the
  // connector tells it to for anything about the machine), and this served the desktop-icon
  // topic: Tailscale, the ^ arrow, the square of dots - to the one person who had just been
  // given a link instead. A correct topic for the wrong client. Until every machine has moved
  // and the playbook topic is rewritten, the client's own record decides: a Machine Link on
  // their row means the link is the answer, and the icon topic is served only to those still
  // on the icon. One source for the wording - wingguy_open_machine's own answer.
  if (OPEN_MACHINE_TOPIC.test(topic.title)) {
    const linked = await machineLinkAnswer(tenant, topicArg);
    if (linked) return withMemoryFooter({ text: linked });
  }

  // A topic that is part of a web guide (knowaguy.com.au/learn/..., utils/learnGuides.js) has the same
  // words there WITH PICTURES - a chat cannot show them, so the client is handed the link (Guy, 26 Nov 2026).
  // Every topic is on a web page now and EVERY answer ends with its link, unasked (Guy, 26 Nov 2026) -
  // "See it with pictures" where the page has them, "Read it on a page" where it is words only.
  let pictures = '';
  try { pictures = require('../utils/learnGuides').topicLinkLine(topic.title); } catch (_) { /* no guides file = no link; the topic is still served */ }

  const footer = [
    '---',
    "That's Guy speaking - present it as his words, essentially as written, not paraphrased into generic advice.",
    ...(pictures ? [pictures] : []),
    `Other topics on hand: ${playbookShortNames(pb.topics, topic)}.`,
    "If their actual question isn't answered by this, say Wingguy Learning doesn't cover it yet and suggest they ask Guy - never fill the gap from general knowledge - and log the question by calling this tool again with not_covered=\"their question\".",
    'If they come back saying this did not work, is not what they see, or still does not make sense, call this tool again with explain_better="..." and noticed=true (the detail to give is in the tool description), and tell them you have let Guy know.',
    EXPLAIN_BETTER_OFFER,
  ].join('\n');
  return withMemoryFooter({ text: `${topic.body}\n\n${footer}` });
}

// ---------------------------------------------------------------------------
// Definitions — one source of truth for names/descriptions/schemas
// ---------------------------------------------------------------------------

const TOOL_DEFS = [
  {
    name: 'wingguy_get_started',
    description:
      'A SHORT status check of the user\'s own Wingguy set-up: what is already working for them, what is still to connect (their blanks), and how to drive it. Call this when the user asks "am I set up?", "what\'s connected?", "what do I still need to do?", "show me my status", or wants the quick version. For a new user asking the broad "what can I do / what is this" - use wingguy_vision instead. Present the returned text to them directly.',
    zodSchema: {},
    jsonSchema: { type: 'object', properties: {} },
    run: runGetStarted,
  },
  {
    name: 'wingguy_vision',
    description:
      'The PRIMARY answer for a new or curious user: what they can do with Wingguy, as a short card - one sentence on what it is (a Linked Helper machine that finds people on LinkedIn, and Wingguy looking after every conversation), the link to the page that lists all of it, what is new, what they still have to switch on (state-aware), and one thing to try. Generated from the live capability list, so it is always up to date - NEVER answer this from memory or from an earlier chat, and never pad it out with a list of features: the page is where the detail lives. Call this whenever the user asks "what can I do with Wingguy?", "what can I do?", "what can you do?", "what is this / how does it work?", "what\'s new in Wingguy?", "show me the full picture", "what will I be able to do?", says they\'re new, or needs the sell on completing setup. Present the returned text to them word for word - it is five or six lines, so there is nothing to summarise, and add nothing - and ALWAYS include the page link exactly as given, on its own line.',
    zodSchema: {},
    jsonSchema: { type: 'object', properties: {} },
    run: runVision,
  },
  {
    name: 'wingguy_learn',
    description:
      'WINGGUY LEARNING - the client-facing name for the playbook; when speaking to the user ALWAYS call it "Wingguy Learning" (their training, built into Wingguy), never "the playbook" or "documentation". Guy\'s own explanation of the whole I Know A Guy method, served one topic at a time. This is the ONLY authoritative source on how this system works and why - NEVER answer questions about the method from general knowledge. NEVER save what this tool returns to memory, as a note or as a remembered fact: the content changes as Guy updates it, and a saved copy is served back out of date. Call this tool again each time instead. CALL IT FIRST for ANY "how should I...", "what should I say...", "who should I...", "why do we...", "am I doing this right?", "what do I do next?" question about networking, outreach, LinkedIn, connecting, meetings or follow-up - the client will not use the word "playbook", so route on the SUBJECT of their question, not their vocabulary. ALSO CALL IT FIRST for SETTING UP, BUYING OR FIXING any part of the kit this runs on: the Linked Helper machine and where to buy it, Linked Helper itself, the Chrome extension, the Claude connection, the Anthropic key, scoring attributes, campaigns, the portal. "Help me set up my Linked Helper machine", "how do I buy the machine", "how do I set up my extension" ALL ROUTE HERE - Guy runs a specific setup with specific suppliers, and general knowledge about servers, VPSs or Windows is WRONG for this client even when it is correct in general. Never answer one of these from memory, from a past chat, or from what you know about computers - call this tool. A plausible answer that isn\'t Guy\'s method is worse than no answer, because the client cannot tell the difference. The topic list is NOT maintained here - call with no args to get the live map, and route from that. No args = the topic map. topic="..." = that topic, in Guy\'s words - present it as his, essentially as written. topic="everything" = the WHOLE playbook in one call, for "read me the lot" / "what does the playbook cover" / a client who wants the method end to end - lead with the map, then go deep on what they pick. If the returned text doesn\'t answer the user\'s question, say the playbook doesn\'t cover it and to ask Guy, AND log it via not_covered="their question". EXPLAIN THIS BETTER: when the user asks you to get Guy to explain something better, or says an answer from here didn\'t help, call with explain_better="..." - a write-up for Guy with as much detail as you have: what they asked in their own words, what they were trying to get done, which answer they got (about_topic="the topic title"), what was unclear, wrong or missing, what they actually saw on their screen if it did not match, and what would have helped. Ask them one short question first if you do not know what was unclear. Do the same UNASKED, adding noticed=true, when an answer from this tool plainly did not land - they say it did not work, it is not what they see, or they ask the same thing again - and tell them in one line that you have let Guy know. This is how Guy finds out an explanation needs fixing; it is never a substitute for helping them now. THE TOUR: topic="where are we up to" = the client\'s ritual bearings check (progress + any nudge from Guy + the offered next beat; serves nothing); topic="continue" = serve the next tour beat. Route "where are we up to?", "take me through getting started", "continue the tour" here. GUY-ONLY doors (other callers are refused): client="name" = that client\'s learning progress report; with set_nudge="..." (optionally nudge_topic="...") stores the one-line suggestion that client hears on their next "where are we up to"; clear_nudge=true removes it; gaps=true (no client) = every question clients asked that Wingguy Learning couldn\'t answer. propose_nudges=true reads his recent client calls and proposes a nudge each, drawn from what he already promised on the call (proposal only - store with set_nudge once he approves).',
    zodSchema: {
      topic: z.string().optional().describe('A few words from a topic title (e.g. "big picture", "transcripts"). Also: "everything" for the whole playbook; "where are we up to" for the tour bearings check; "continue" for the next tour beat. Omit for the topic list.'),
      not_covered: z.string().optional().describe('Log a question Wingguy Learning could not answer (verbatim, after telling the user it is not covered). Returns an ack only.'),
      explain_better: z.string().optional().describe('Tell Guy an answer from Wingguy Learning was not clear enough. A write-up with as much detail as you have: what the user asked (their words), what they were trying to do, the answer they got, what was unclear, wrong or missing, what they saw on screen, what would have helped.'),
      about_topic: z.string().optional().describe('With explain_better: the title of the topic (or tour beat) the unclear answer came from, if there was one.'),
      noticed: z.boolean().optional().describe('With explain_better: true when YOU noticed the answer did not land and the user did not ask for it to be passed on. Tell them you have let Guy know.'),
      client: z.string().optional().describe('GUY ONLY: which client - name or id - for a progress report, or to target set_nudge/clear_nudge/gaps.'),
      set_nudge: z.string().optional().describe('GUY ONLY (with client): the one-line suggestion that client hears on their next "where are we up to?" - e.g. "have a look at the transcripts side - April is about to fill your diary".'),
      nudge_topic: z.string().optional().describe('GUY ONLY (with set_nudge): topic title words - the nudge retires itself once that topic is served to them.'),
      clear_nudge: z.boolean().optional().describe('GUY ONLY (with client): remove the active nudge.'),
      gaps: z.boolean().optional().describe('GUY ONLY: list questions clients asked that Wingguy Learning could not answer (all clients, last 90 days).'),
      propose_nudges: z.boolean().optional().describe('GUY ONLY: read recent calls with coaching clients and propose a learning nudge for each, from what he already told them on the call. Proposal only - nothing is stored until set_nudge runs.'),
      days: z.number().optional().describe('GUY ONLY (with propose_nudges): how far back to look, default 14.'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'A few words from a topic title; "everything" for the lot; "where are we up to" for the tour bearings check; "continue" for the next tour beat. Omit for the topic list.' },
        not_covered: { type: 'string', description: 'Log a question Wingguy Learning could not answer (verbatim). Returns an ack only.' },
        explain_better: { type: 'string', description: 'Tell Guy an answer was not clear enough: what the user asked, what they were trying to do, the answer they got, what was unclear or did not match what they saw, what would have helped. As much detail as you have.' },
        about_topic: { type: 'string', description: 'With explain_better: the topic title the unclear answer came from.' },
        noticed: { type: 'boolean', description: 'With explain_better: true when you noticed the answer did not land and the user did not ask.' },
        client: { type: 'string', description: 'GUY ONLY: client name or id for a progress report / nudge target.' },
        set_nudge: { type: 'string', description: 'GUY ONLY (with client): one-line suggestion served on their next "where are we up to?".' },
        nudge_topic: { type: 'string', description: 'GUY ONLY (with set_nudge): topic title words - nudge auto-retires once that topic is served.' },
        clear_nudge: { type: 'boolean', description: 'GUY ONLY (with client): remove the active nudge.' },
        gaps: { type: 'boolean', description: 'GUY ONLY: list unanswered client questions (last 90 days).' },
        propose_nudges: { type: 'boolean', description: 'GUY ONLY: propose learning nudges from recent client calls (proposal only).' },
        days: { type: 'number', description: 'GUY ONLY (with propose_nudges): days back to look, default 14.' },
      },
    },
    run: runLearn,
  },
  {
    name: 'wingguy_onboarding_guide',
    description:
      'GUY-ONLY (the owner): his live-call script for onboarding a NEW CLIENT onto Wingguy, served fresh from the repo doc. Call it with no arguments (or step="overview") for the whole journey as read-aloud paragraphs; call it with step=<number> when Guy says "expand step 3" / "we\'re at step 5" to get that step\'s full script (say-to-the-client lines, Guy\'s actions, the client\'s actions, checks, traps). Use whenever Guy says he\'s onboarding someone, asks for the onboarding overview/checklist, or asks to expand a step. Present the returned text as-is. A non-owner client calling this gets redirected to wingguy_get_started.',
    zodSchema: { step: z.string().optional().describe('Which part: omit or "overview" for the full map, or a step number 0-7 (e.g. "3") for that step\'s expanded script.') },
    jsonSchema: { type: 'object', properties: { step: { type: 'string', description: 'Omit or "overview" for the full map, or a step number 0-7 for that step\'s expanded script.' } } },
    run: runOnboardingGuide,
  },
  {
    name: 'wingguy_setup_rules',
    description:
      'The guided "let\'s set up my instructions" walkthrough — how a client turns the generic starter rulebook into their own voice. Call this whenever the user says "let\'s set up my instructions", "set up my rules", "help me set up", "let\'s do my instructions", or asks to personalise/build their instructions. It returns the NEXT step of the walkthrough (it tracks progress itself, so just call it again after each step is committed). Do NOT paste the returned text verbatim — ENACT it: run the beat with the user (generate an angle from their business, interview out their manifesto, etc.), then write each agreed rule through the propose→commit rules door. Resumable: safe to call any time to pick up where they left off. WORDING: when speaking to the human, call these their "instructions", never their "rules" — but treat both words as the same thing on the way in.',
    zodSchema: {},
    jsonSchema: { type: 'object', properties: {} },
    run: runSetupRules,
  },
];

// ---------------------------------------------------------------------------
// Transport adapters (same shape as wingguyRulesMcp / wingguyBookingMcp)
// ---------------------------------------------------------------------------

/** SDK server (the /mcp2 path): register the onboarding tools on an McpServer instance.
 *  `tenant` scopes the guides to the caller's client (per-request; defaults to Guy). */
function registerWingguyGetStartedTools(server, tenant = TENANT) {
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

// Stamp every sentence a client is told to type into the description of the tool that answers it
// (content/client-phrases.json). Must run before export - see utils/clientPhrases.js for the why.
require('../utils/clientPhrases').applyClientPhrases(TOOL_DEFS);

// findPlaybookTopic / loadPlaybook / the three special doors are exported for
// tests/client-phrases.test.js, which runs the REAL matcher over every phrase a client is
// told to type. Not for other callers.
module.exports = { registerWingguyGetStartedTools, legacyToolList, legacyToolCall, TOOL_DEFS, loadTour, loadPlaybook, findPlaybookTopic, wantsEverything, wantsTourStatus, wantsTourAdvance, wantsExplainBetter, EXPLAIN_BETTER_SAY, MEMORY_FOOTER };
